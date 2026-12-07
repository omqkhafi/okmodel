/**
 * Column builders for a type text the catalog stores.
 *
 * A table column, a view column, and a routine type share this mapping, so a
 * range, a multirange, a varchar, an interval, and an array keep their type.
 */

import { isRange } from "../../contracts/catalog/range.js";
import type { Catalog } from "../../contracts/catalog/types.js";

/** A range type the catalog holds, by its name and by its multirange name. */
export type RangeDef = {
  readonly name: string;
  readonly subtype: string;
  readonly subtypeDiff?: string;
  readonly multirange: string;
};

/**
 * Range types in the catalog.
 *
 * @param source - Introspected catalog
 * @returns The definition under the range name and under the multirange name
 */
export function rangeDefs(source: Catalog): Map<string, RangeDef> {
  const types = new Map<string, RangeDef>();
  for (const object of source.objects) {
    if (object.kind !== "type" || !isRange(object.definition)) continue;
    const definition = object.definition;
    types.set(object.identity.name, {
      name: object.identity.name,
      subtype: definition.subtype,
      multirange: definition.multirange,
      ...(definition.subtypeDiff !== undefined ? { subtypeDiff: definition.subtypeDiff } : {}),
    });
    types.set(definition.multirange, {
      name: object.identity.name,
      subtype: definition.subtype,
      multirange: definition.multirange,
      ...(definition.subtypeDiff !== undefined ? { subtypeDiff: definition.subtypeDiff } : {}),
    });
  }
  return types;
}

/**
 * `rangeType(...)` for a column whose type is a catalog range, its multirange, or an array of the range.
 *
 * @param dataType - Type text from the catalog
 * @param ranges - {@link rangeDefs}
 * @returns Builder source, or `undefined` when the type is not one of those
 */
export function rangeExpr(
  dataType: string,
  ranges: ReadonlyMap<string, RangeDef>,
): string | undefined {
  const range = ranges.get(dataType.replace(/(?:\[\])+$/, ""));
  if (
    range === undefined ||
    !(dataType === range.name || dataType === range.multirange || dataType === `${range.name}[]`)
  ) {
    return undefined;
  }
  const diff =
    range.subtypeDiff === undefined ? "" : `, subtypeDiff: ${JSON.stringify(range.subtypeDiff)}`;
  const multi =
    range.multirange === `${range.name}_multirange`
      ? ""
      : `, multirangeName: ${JSON.stringify(range.multirange)}`;
  let call = `rangeType(${JSON.stringify(range.name)}, { subtype: ${builderCall(range.subtype, 0) ?? "t.text()"}${diff}${multi} })`;
  if (dataType === range.multirange) call += ".multi()";
  if (dataType.endsWith("[]")) call += ".array()";
  return call;
}

/** The calls pulled source writes that need an import, and the import each needs. */
const TYPE_IMPORTS: readonly (readonly [RegExp, string])[] = [
  [/(?:^|[^\w.])composite\(/, 'import { composite } from "okmodel/pg/composite";'],
  [/(?:^|[^\w.])rangeType\(/, 'import { rangeType } from "okmodel/pg/range";'],
];

/**
 * The import lines a pulled file needs for the composite and range types it declares.
 *
 * Both are values the app imports, not builders on `t`, so a file that writes one has to import it.
 *
 * @param lines - Source lines of the pulled file, without its imports
 * @returns One import line for each call the lines make, in a fixed order
 */
export function typeImports(lines: readonly string[]): string[] {
  const text = lines.join("\n");
  return TYPE_IMPORTS.filter(([call]) => call.test(text)).map(([, line]) => line);
}

/**
 * The builder for a type with no catalog definition behind it, or `undefined`.
 *
 * @param dataType - Type text, array dimensions included
 * @returns Builder source
 */
export function builderFor(dataType: string): string | undefined {
  const dims = arrayDims(dataType);
  const scalar = dims === 0 ? dataType : dataType.slice(0, dataType.length - 2 * dims);
  const call = builderCall(scalar, dims);
  return call;
}

/**
 * The builder for one scalar type and its array dimensions.
 *
 * @param scalar - Type text without array suffixes
 * @param dims - Array dimensions
 * @returns Builder source, or `undefined` when no builder covers the type
 */
export function builderCall(scalar: string, dims: number): string | undefined {
  const simple: Readonly<Record<string, string>> = {
    integer: "t.integer()",
    bigint: "t.bigint()",
    smallint: "t.smallint()",
    text: "t.text()",
    boolean: "t.boolean()",
    bytea: "t.bytea()",
    uuid: "t.uuid()",
    jsonb: "t.jsonb()",
    json: "t.json()",
    real: "t.real()",
    "double precision": "t.double()",
    numeric: "t.numeric()",
    date: "t.date()",
    inet: "t.inet()",
    cidr: "t.cidr()",
    macaddr: "t.macaddr()",
    macaddr8: "t.macaddr8()",
    point: "t.point()",
    line: "t.line()",
    tsvector: "t.tsvector()",
    ltree: "t.ltree()",
    citext: "t.citext()",
    tstzrange: "t.tstzrange()",
    daterange: "t.daterange()",
    int4range: "t.int4range()",
    int8range: "t.int8range()",
    numrange: "t.numrange()",
    tstzmultirange: "t.tstzmultirange()",
    datemultirange: "t.datemultirange()",
    int4multirange: "t.int4multirange()",
    int8multirange: "t.int8multirange()",
    nummultirange: "t.nummultirange()",
    interval: "t.interval()",
  };
  let call = simple[scalar];
  if (call === undefined) call = typedCall(scalar);
  if (call === undefined) return undefined;
  if (dims === 0) return call;
  if (dims === 1) return `${call}.array()`;
  return `${call}.array({ dims: ${String(dims)} })`;
}

function typedCall(scalar: string): string | undefined {
  const varying = /^(?:character varying|varchar)\((\d+)\)$/.exec(scalar);
  if (varying !== null) return `t.varchar(${varying[1] ?? ""})`;
  const fixed = /^(?:character|char)\((\d+)\)$/.exec(scalar);
  if (fixed !== null) return `t.char(${fixed[1] ?? ""})`;
  const numeric = /^numeric\((\d+)(?:,(\d+))?\)$/.exec(scalar);
  if (numeric !== null) {
    const scale = numeric[2];
    return scale === undefined
      ? `t.numeric(${numeric[1] ?? ""})`
      : `t.numeric(${numeric[1] ?? ""}, ${scale})`;
  }
  const zone = /^(timestamp|time)(?:\((\d+)\))? (with|without) time zone$/.exec(scalar);
  if (zone !== null) {
    const precision = zone[2];
    const arg = precision === undefined ? "" : precision;
    const name = zone[1];
    const withZone = zone[3] === "with";
    if (name === "timestamp" && withZone)
      return arg.length === 0 ? "t.timestamptz()" : `t.timestamptz(${arg})`;
    if (name === "timestamp") return arg.length === 0 ? "t.timestamp()" : `t.timestamp(${arg})`;
    if (withZone) return arg.length === 0 ? "t.timetz()" : `t.timetz(${arg})`;
    return arg.length === 0 ? "t.time()" : `t.time(${arg})`;
  }
  const interval = /^interval (.+)$/.exec(scalar);
  if (interval !== null) {
    const fields = interval[1] ?? "";
    if (!INTERVAL_FIELDS.has(fields)) return undefined;
    return `t.interval(${JSON.stringify(fields)})`;
  }
  return undefined;
}

const INTERVAL_FIELDS = new Set([
  "year",
  "month",
  "day",
  "hour",
  "minute",
  "second",
  "year to month",
  "day to hour",
  "day to minute",
  "day to second",
  "hour to minute",
  "hour to second",
  "minute to second",
]);

export function arrayDims(dataType: string): number {
  let dims = 0;
  let end = dataType.length;
  while (end >= 2 && dataType.endsWith("[]", end)) {
    dims += 1;
    end -= 2;
  }
  return dims;
}
