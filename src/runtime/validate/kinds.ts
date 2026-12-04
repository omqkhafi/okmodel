/**
 * What a column holds on the wire.
 *
 * One reading of a column's type, shared by the engine (which checks a JSON
 * value against it, in `wire.ts`) and the JSON Schema writer (which describes it). A type
 * this file does not know is `any`: it is not checked and not described.
 */

import { ColumnBuilder } from "../../dialects/pg/column.js";
import type { ColumnModel, TableModel } from "../../dialects/pg/model.js";
import type { AnyTable } from "../../dialects/pg/table.js";

/** Plain decimal text: no exponent, no leading zero. The only text a numeric column takes from the wire. */
export const PLAIN_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

const LIMITED = /^(?:varchar|character varying|char|character|bpchar)\((\d+)\)$/;
const NUMERIC = /^numeric(?:\((\d+)(?:,(\d+))?\))?$/;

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
