/**
 * Sequences and numbered references (`okmodel/seq`).
 *
 * `sequence()` stores options on the column. `schema()` copies them.
 * SQL, triggers, and checks load with the planner, not with this module.
 */

import { closedKeys, readTag, refuseValue } from "../../../contracts/option.js";
import { compileSeries } from "./bind.js";
import type { CatalogObject, Namespace } from "../../../contracts/catalog/types.js";
import { sequence as sequenceObject } from "../../../contracts/catalog/object.js";
import {
  type ColumnBuilder,
  type SequenceFlags,
  type SequenceWhenFlags,
  openColumn,
} from "../column.js";
import { decodeBounded, decodeBigintString, encodeBigintString, integerToken } from "../integer.js";
import { definition } from "../misuse.js";
import { type MovesMode } from "../series-counter.js";
import { sqlText } from "../sql-text.js";

export { Moves, type MovesMode } from "../series-counter.js";
import { quoteIdent, quoteLiteral } from "../quote.js";
import { rememberGrants } from "../role/grant-slot.js";
import { installSeriesCompiler, type SeriesDraft, type SeriesResetDraft } from "../series-slot.js";
import type { SqlText } from "../table.js";

// An explicit call, not a bare `import "./bind.js"`: `sideEffects: false` lets a bundler drop that.
installSeriesCompiler(compileSeries);

/** SQL type of a sequence column. The default is `bigint`. */
export type SequenceType = "smallint" | "integer" | "bigint";

/** Bounds shared by a native sequence and a counter. */
export type SequenceBounds = {
  readonly start?: number | string;
  readonly increment?: number | string;
  readonly min?: number | string;
  readonly max?: number | string;
  readonly cache?: number | string;
  readonly cycle?: boolean;
  /** Comment on the sequence. A counter stores it on the generated function. */
  readonly comment?: string;
  /** Grants on a native sequence. `usage`, `select`, and `update`. */
  readonly grants?: unknown;
};

/** How a counter starts again. A string is one calendar unit. `every` is a count of `unit`. */
export type SequenceReset =
  | "day"
  | "week"
  | "month"
  | "quarter"
  | "year"
  | {
      readonly every: number;
      readonly unit: "day" | "week" | "month" | "quarter" | "year";
      readonly origin: string;
    };

const SEQUENCE_KEYS = [
  "as",
  "reset",
  "timeZone",
  "start",
  "increment",
  "min",
  "max",
  "cache",
  "cycle",
  "comment",
  "grants",
];

const COLUMN_KEYS = ["resetBy", "scope", "when", "moves"];

/** Options for a series that is not yet attached to a column. */
export type SequenceOptions = SequenceBounds & {
  /** Column type. The default is `bigint`. */
  readonly as?: SequenceType;
  readonly reset?: SequenceReset;
  /** Time zone for a `timestamptz` reset, such as `Asia/Riyadh`. */
  readonly timeZone?: string;
};

/** How one column uses a series. */
export type SequenceColumnOptions = {
  /** Date or timestamptz column a reset reads. */
  readonly resetBy?: string;
  /** Extra scope columns. A tenant table already includes its tenant keys. */
  readonly scope?: readonly string[];
  /**
   * Assigns the number when the expression is true.
   *
   * The column stays null until then.
   */
  readonly when?: (columns: Readonly<Record<string, { readonly name: string }>>) => unknown;
  /** `Moves.refuse` rejects a change of scope or `by` after a number is assigned. */
  readonly moves?: MovesMode;
};

/** A series. `.column()` attaches it. `schema({ sequences })` declares one that no column owns. */
export type SequenceHandle = {
  readonly name: string;
  /**
   * Adds the series to a schema that lists it and no column uses it.
   *
   * @param namespace - Schema namespace
   * @param objects - Catalog objects already contributed
   */
  contribute(namespace: Namespace, objects: CatalogObject[]): void;
  /**
   * Column that draws the next value from this series.
   *
   * Insert may omit it. Update never writes it.
   *
   * @param options - Scope, reset column, and when the number is assigned
   * @returns The column
   */
  column(
    options?: SequenceColumnOptions,
  ): ColumnBuilder<number | string, SequenceFlags | SequenceWhenFlags>;
};

/**
 * A series people see, or the options of a column-owned series.
 *
 * `sequence("doc_no", options).column({ resetBy, scope, when, moves })` shares one series.
 * `sequence(options).column()` owns the series.
 *
 * @param name - Series name, or the options when the column owns the series
 * @param options - Bounds, reset, and zone
 * @returns A handle
 */
export function sequence(): SequenceHandle;
export function sequence(name: string, options?: SequenceOptions): SequenceHandle;
export function sequence(options?: SequenceOptions): SequenceHandle;
export function sequence(
  nameOrOptions?: string | SequenceOptions,
  options?: SequenceOptions,
): SequenceHandle {
  const named = typeof nameOrOptions === "string";
  const spec = named ? (options ?? {}) : (nameOrOptions ?? {});
  closedKeys("sequence()", spec, SEQUENCE_KEYS, undefined, { at: "timeZone" });
  const reset = readReset(spec.reset);
  const name = named ? nameOrOptions : "";
  if (name.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    definition(`sequence name ${name} must be an identifier.`);
  }
  const dataType = spec.as ?? "bigint";
  if (dataType !== "smallint" && dataType !== "integer" && dataType !== "bigint") {
    refuseValue(
      "sequence()",
      "the option `as`",
      dataType,
      'Pass "smallint", "integer", or "bigint", or leave as out.',
    );
  }
  if (spec.cycle !== undefined && typeof spec.cycle !== "boolean") {
    refuseValue("sequence()", "the option `cycle`", spec.cycle, "Pass true or false.");
  }
  const bounds = boundFields(spec);
  return {
    name,
    contribute(namespace, objects) {
      if (name.length === 0) return;
      if (objects.some((object) => object.kind === "sequence" && object.identity.name === name)) {
        return;
      }
      const schemaName = namespace.form === "static" ? namespace.name : "public";
      objects.push(
        sequenceObject({
          namespace,
          name,
          dataType,
          provenance: { origin: "file", name },
          ...(spec.comment !== undefined ? { comment: spec.comment } : {}),
          ...bounds,
        }),
      );
      if (spec.grants !== undefined) rememberGrants("sequence", schemaName, name, spec.grants);
    },
    column(use) {
      return sequenceColumn(name, dataType, spec, bounds, reset, use) as ColumnBuilder<
        number | string,
        SequenceFlags | SequenceWhenFlags
      >;
    },
  };
}

/**
 * A stored reference such as `INV-000042`.
 *
 * `lpad` alone truncates and can repeat a value. The width is at least `pad`
 * and grows with the number. The column is stored so it can be unique.
 *
 * @param column - Number column, in SQL spelling
 * @param options - Prefix and minimum width
 * @returns Text for `.generated()`
 */
export function numbered(
  column: string,
  options: { readonly prefix: string; readonly pad: number },
): SqlText {
  if (!Number.isInteger(options.pad) || options.pad < 1) {
    definition("numbered pad must be an integer of at least 1.");
  }
  const name = quoteIdent(column);
  const prefix = quoteLiteral(options.prefix);
  const pad = String(options.pad);
  return sqlText(`${prefix} || lpad(${name}::text, greatest(${pad}, length(${name}::text)), '0')`);
}

function movesWord(value: MovesMode): "refuse" | "renumber" {
  const found = readTag(value, "~moves", ["refuse", "renumber"] as const);
  if (found !== undefined) return found;
  return refuseValue(
    "sequence().column()",
    "moves",
    value,
    'Pass Moves.refuse or Moves.renumber from "okmodel/seq".',
  );
}

function sequenceColumn(
  name: string,
  dataType: SequenceType,
  spec: SequenceOptions,
  bounds: ReturnType<typeof boundFields>,
  reset: SeriesResetDraft | undefined,
  use: SequenceColumnOptions | undefined,
) {
  if (use !== undefined) {
    closedKeys("sequence().column()", use, COLUMN_KEYS, undefined, { by: "resetBy" });
  }
  const when = use?.when;
  const draft: SeriesDraft = {
    name,
    as: dataType,
    ...bounds,
    ...(reset !== undefined ? { reset } : {}),
    ...(spec.timeZone !== undefined ? { at: spec.timeZone } : {}),
    ...(spec.comment !== undefined ? { comment: spec.comment } : {}),
    ...(spec.grants !== undefined ? { grants: spec.grants } : {}),
    ...(use?.resetBy !== undefined ? { by: use.resetBy } : {}),
    ...(use?.scope !== undefined ? { scope: use.scope } : {}),
    ...(when !== undefined ? { when } : {}),
    ...(use?.moves !== undefined ? { moves: movesWord(use.moves) } : {}),
  };
  const nullable = when !== undefined;
  const shared = {
    nullable,
    hasDefault: true,
    generated: false,
    guarded: false,
    hidden: false,
    omitWrite: false,
    omitUpdate: true,
    sqlForm: "raw" as const,
    seriesDraft: draft,
  };
  if (dataType === "smallint") {
    return openColumn({
      ...shared,
      baseType: "smallint",
      encode: (value: number) => integerToken(value, -32_768, 32_767, "smallint"),
      decode: (wire: string) => decodeBounded(wire, -32_768, 32_767, "smallint"),
    });
  }
  if (dataType === "integer") {
    return openColumn({
      ...shared,
      baseType: "integer",
      encode: (value: number) => integerToken(value, -2_147_483_648, 2_147_483_647, "integer"),
      decode: (wire: string) => decodeBounded(wire, -2_147_483_648, 2_147_483_647, "integer"),
    });
  }
  return openColumn({
    ...shared,
    baseType: "bigint",
    encode: encodeBigintString,
    decode: decodeBigintString,
  });
}

function boundFields(spec: SequenceBounds): {
  readonly start?: string;
  readonly increment?: string;
  readonly min?: string;
  readonly max?: string;
  readonly cache?: string;
  readonly cycle?: boolean;
} {
  const start = decimal(spec.start, "sequence start");
  const increment = decimal(spec.increment, "sequence increment");
  const min = decimal(spec.min, "sequence min");
  const max = decimal(spec.max, "sequence max");
  const cache = decimal(spec.cache, "sequence cache");
  return {
    ...(start !== undefined ? { start } : {}),
    ...(increment !== undefined ? { increment } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(cache !== undefined ? { cache } : {}),
    ...(spec.cycle === true ? { cycle: true } : {}),
  };
}

/** Maps the public reset (`origin`) onto the catalog draft (`from`). `every` stays a count. */
function readReset(reset: SequenceReset | undefined): SeriesResetDraft | undefined {
  if (reset === undefined) return reset;
  if (typeof reset !== "string") {
    closedKeys("sequence({ reset })", reset, ["every", "unit", "origin"], undefined, {
      from: "origin",
    });
  }
  const unit = typeof reset === "string" ? reset : reset.unit;
  if (!["day", "week", "month", "quarter", "year"].includes(unit)) {
    refuseValue(
      "sequence()",
      "the option `reset`",
      unit,
      'Pass "day", "week", "month", "quarter", or "year", or { every, unit, origin }.',
    );
  }
  return typeof reset === "string"
    ? reset
    : { every: reset.every, unit: reset.unit, from: reset.origin };
}

function decimal(value: number | string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  if (!/^-?(?:0|[1-9]\d*)$/.test(text)) definition(`${label} ${text} must be an integer.`);
  return text;
}
