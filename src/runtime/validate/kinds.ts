/**
 * What a column holds on the wire.
 *
 * One reading of a column's type, shared by the engine (which checks a JSON
 * value against it) and the JSON Schema writer (which describes it). A type
 * this file does not know is `any`: it is not checked and not described.
 */

import { ColumnBuilder } from "../../dialects/pg/column.js";
import type { ColumnModel, TableModel } from "../../dialects/pg/model.js";
import type { AnyTable } from "../../dialects/pg/table.js";

/** Plain decimal text: no exponent, no leading zero. The only text a numeric column takes from the wire. */
export const PLAIN_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** Integer text. */
export const INTEGER_TEXT = /^-?\d+$/;

const LIMITED = /^(?:varchar|character varying|char|character|bpchar)\((\d+)\)$/;
const NUMERIC = /^numeric(?:\((\d+)(?:,(\d+))?\))?$/;

/** Bounds of the integer types, as 64-bit-safe values. */
export const INTEGER_RANGE: Readonly<Record<string, readonly [bigint, bigint]>> = {
  smallint: [-32_768n, 32_767n],
  integer: [-2_147_483_648n, 2_147_483_647n],
  bigint: [-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n],
};

/** The parts of a column definition the kind reads. */
type Definition = {
  readonly state: {
    readonly typeLabel?: string | undefined;
    readonly enumLabels?: readonly string[] | undefined;
  };
};

/** One column's wire type. */
export type Kind =
  | { readonly k: "any" }
  | {
      readonly k: "text";
      readonly max: number | undefined;
      /** Enum labels, when the column is a Postgres enum. */
      readonly values: readonly string[] | undefined;
    }
  | { readonly k: "uuid" }
  | { readonly k: "bool" }
  | {
      readonly k: "int";
      readonly type: "smallint" | "integer" | "bigint";
      /** `number` is a JSON number. `string` and `bigint` are digit text on the wire. */
      readonly as: "number" | "string" | "bigint";
    }
  | {
      readonly k: "numeric";
      readonly precision: number | undefined;
      readonly scale: number | undefined;
      readonly as: "string" | "number";
    }
  | { readonly k: "float" }
  | {
      readonly k: "time";
      readonly mode: "iso" | "date" | "temporal";
      readonly accepts: readonly string[] | undefined;
    }
  | { readonly k: "json" }
  | { readonly k: "array"; readonly of: Kind };

/**
 * Reads the wire type of one column.
 *
 * @param column - The column's model
 * @param builder - The column definition, for modes the model does not keep
 * @returns The kind
 */
export function kindOf(column: ColumnModel, builder: Definition | undefined): Kind {
  const array = column.dataType.endsWith("[]");
  const type = column.dataType.replace(/\[\]/g, "");
  const one = scalar(column, builder, type);
  return array ? { k: "array", of: one } : one;
}

function scalar(column: ColumnModel, builder: Definition | undefined, type: string): Kind {
  const state = builder?.state;
  if (column.time !== undefined) {
    return { k: "time", mode: column.time, accepts: column.accepts };
  }
  const limited = LIMITED.exec(type);
  if (limited !== null) return { k: "text", max: Number(limited[1]), values: undefined };
  switch (type) {
    case "text":
    case "citext":
    case "varchar":
    case "character varying":
    case "char":
    case "character":
    case "bpchar":
      return { k: "text", max: undefined, values: undefined };
    case "uuid":
      return { k: "uuid" };
    case "boolean":
      return { k: "bool" };
    case "smallint":
    case "integer":
      return { k: "int", type, as: "number" };
    case "bigint": {
      const label = state?.typeLabel;
      return {
        k: "int",
        type,
        as: label === "number" ? "number" : label === "bigint" ? "bigint" : "string",
      };
    }
    case "real":
    case "double precision":
      return { k: "float" };
    case "json":
    case "jsonb":
      return { k: "json" };
    default:
      break;
  }
  const numeric = NUMERIC.exec(type);
  if (numeric !== null) {
    return {
      k: "numeric",
      precision: numeric[1] === undefined ? undefined : Number(numeric[1]),
      scale: numeric[1] === undefined ? undefined : Number(numeric[2] ?? "0"),
      as: state?.typeLabel === "number" ? "number" : "string",
    };
  }
  const labels = state?.enumLabels;
  if (labels !== undefined) return { k: "text", max: undefined, values: labels };
  return { k: "any" };
}

/**
 * Reads every column of a table once.
 *
 * @param source - The table
 * @param columns - Its model columns
 * @returns Kinds by field name
 */
export function kindsOf(
  source: AnyTable,
  columns: readonly ColumnModel[],
): ReadonlyMap<string, Kind> {
  const kinds = new Map<string, Kind>();
  for (const column of columns) {
    const builder = source.columns[column.field];
    kinds.set(column.field, kindOf(column, builder instanceof ColumnBuilder ? builder : undefined));
  }
  return kinds;
}

const kindCache = new WeakMap<TableModel, ReadonlyMap<string, Kind>>();

/**
 * The kinds of a table's columns, read once per table model.
 *
 * @param model - The table model
 * @param source - The table definition
 * @returns Kinds by field name
 */
export function kindsFor(model: TableModel, source: AnyTable): ReadonlyMap<string, Kind> {
  let kinds = kindCache.get(model);
  if (kinds === undefined) {
    kinds = kindsOf(source, model.columns);
    kindCache.set(model, kinds);
  }
  return kinds;
}

/**
 * Checks a value's JavaScript type against a column kind.
 *
 * Runs on the Standard Schema path only, where the value came off the wire.
 * The value is neither null nor an operator. A range, a length, or a
 * precision is the derived rule's, not this one's.
 *
 * @param kind - The column kind
 * @param value - The value
 * @returns The issue key, or `undefined` when the type is right
 */
export function wireIssue(kind: Kind, value: unknown): string | undefined {
  switch (kind.k) {
    case "any":
    case "json":
      return undefined;
    case "text":
      if (typeof value !== "string") return "type";
      return kind.values !== undefined && !kind.values.includes(value) ? "picklist" : undefined;
    case "uuid":
      return typeof value === "string" ? undefined : "type";
    case "bool":
      return typeof value === "boolean" ? undefined : "type";
    case "int":
      if (kind.as === "number") return typeof value === "number" ? undefined : "type";
      if (kind.as === "bigint" && typeof value === "bigint") return undefined;
      return typeof value === "string" ? undefined : "type";
    case "float":
      return typeof value === "number" ? undefined : "type";
    case "numeric":
      if (kind.as === "number") return typeof value === "number" ? undefined : "type";
      if (typeof value !== "string") return "type";
      return PLAIN_DECIMAL.test(value) ? undefined : "precision";
    case "time":
      return timeOk(kind, value) ? undefined : "type";
    case "array":
      if (!Array.isArray(value)) return "type";
      for (const item of value) {
        if (item !== null && wireIssue(kind.of, item) !== undefined) return "type";
      }
      return undefined;
  }
}

function timeOk(kind: Kind & { readonly k: "time" }, value: unknown): boolean {
  if (typeof value === "string") return kind.mode !== "date" || isoDate(value) !== undefined;
  if (kind.mode === "date") return value instanceof Date && !Number.isNaN(value.getTime());
  if (kind.mode === "temporal") {
    return (
      typeof value === "object" &&
      value !== null &&
      kind.accepts?.includes(Object.prototype.toString.call(value).slice(8, -1)) === true
    );
  }
  return false;
}

function isoDate(text: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return undefined;
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/**
 * Turns a checked wire value into the value the column's codec takes.
 *
 * Digit text becomes a `bigint` for a `bigint` column, and an ISO string
 * becomes a `Date` for a `date`-mode time column. Every other value is
 * returned as it is. Temporal text stays text.
 *
 * @param kind - The column kind
 * @param value - A value {@link wireIssue} accepted
 * @returns The value to store
 */
export function convert(kind: Kind, value: unknown): unknown {
  if (kind.k === "int" && kind.as === "bigint" && typeof value === "string") {
    return INTEGER_TEXT.test(value) ? BigInt(value) : value;
  }
  if (kind.k === "time" && kind.mode === "date" && typeof value === "string") {
    return isoDate(value) ?? value;
  }
  return value;
}
