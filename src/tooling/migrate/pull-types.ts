/**
 * Column builders for a type text the catalog stores.
 *
 * A table column, a view column, and a routine type share this mapping, so a
 * range, a multirange, a varchar, an interval, and an array keep their type. A
 * type that holds another writes it inside, at any depth.
 */

import { isComposite } from "../../contracts/catalog/composite.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { isRange } from "../../contracts/catalog/range.js";
import type { Catalog, TypeObject } from "../../contracts/catalog/types.js";
import { sqlTemplate } from "./sql-template.js";

/** The types a catalog declares, by name. A range is also under its multirange name. */
export type PulledTypes = ReadonlyMap<string, TypeObject>;

/**
 * The types a catalog declares.
 *
 * @param source - Introspected catalog
 * @returns Each type under its name, and each range under its multirange name too
 */
export function pulledTypes(source: Catalog): PulledTypes {
  const types = new Map<string, TypeObject>();
  for (const object of source.objects) {
    if (object.kind !== "type") continue;
    types.set(object.identity.name, object);
    if (isRange(object.definition)) types.set(object.definition.multirange, object);
  }
  return types;
}

/**
 * The builder for a type text, with every type it holds written inside it.
 *
 * @param dataType - Type text from the catalog, array dimensions included
 * @param types - {@link pulledTypes}
 * @returns Builder source, or `undefined` when no builder covers the type or one it holds
 */
export function typeCall(dataType: string, types: PulledTypes): string | undefined {
  const dims = arrayDims(dataType);
  const scalar = dataType.slice(0, dataType.length - 2 * dims);
  const object = types.get(scalar);
  if (object === undefined) return builderCall(scalar, dims);
  // A declared type is an array of one dimension at most.
  if (dims > 1) return undefined;
  const call = declaredCall(object, scalar, types);
  return call === undefined || dims === 0 ? call : `${call}.array()`;
}

/**
 * {@link typeCall} for a catalog range, its multirange, or an array of either.
 *
 * @param dataType - Type text from the catalog
 * @param types - {@link pulledTypes}
 * @returns Builder source, or `undefined` when the type is not one of those
 */
export function rangeExpr(dataType: string, types: PulledTypes): string | undefined {
  const object = types.get(dataType.replace(/(?:\[\])+$/, ""));
  if (object === undefined || !isRange(object.definition)) return undefined;
  return typeCall(dataType, types);
}

/** `name` is the object's own, or the multirange of a range. */
function declaredCall(object: TypeObject, name: string, types: PulledTypes): string | undefined {
  const definition = object.definition;
  const own = JSON.stringify(object.identity.name);
  if (isRange(definition)) {
    const diff =
      definition.subtypeDiff === undefined
        ? ""
        : `, subtypeDiff: ${JSON.stringify(definition.subtypeDiff)}`;
    const multi =
      definition.multirange === `${object.identity.name}_multirange`
        ? ""
        : `, multirangeName: ${JSON.stringify(definition.multirange)}`;
    const subtype = typeCall(definition.subtype, types) ?? "t.text()";
    const call = `rangeType(${own}, { subtype: ${subtype}${diff}${multi} })`;
    return name === object.identity.name ? call : `${call}.multi()`;
  }
  const comment = object.comment === undefined ? "" : JSON.stringify(object.comment);
  const trailing = comment === "" ? "" : `, ${comment}`;
  if (isComposite(definition)) {
    const parts: string[] = [];
    for (const field of definition.fields) {
      let call = typeCall(field.dataType, types);
      if (call === undefined) return undefined;
      if (field.nullable) call += ".nullable()";
      if (field.comment !== undefined) call += `.comment(${JSON.stringify(field.comment)})`;
      parts.push(`${jsKey(field.name)}: ${call}`);
    }
    const options = comment === "" ? "" : `, { comment: ${comment} }`;
    return `composite(${own}, { ${parts.join(", ")} }${options})`;
  }
  if (isDomain(definition)) {
    const base = typeCall(definition.base, types);
    return base === undefined
      ? undefined
      : `t.domain(${own}, ${base}, ${sqlTemplate(definition.check)}${trailing})`;
  }
  const labels = definition.labels.map((label) => JSON.stringify(label)).join(", ");
  return `t.enum(${own}, [${labels}]${trailing})`;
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
    const digits = zone[2] ?? "";
    const name = zone[1];
    const withZone = zone[3] === "with";
    const precision = digits.length === 0 ? "" : `{ precision: ${digits} }`;
    if (name === "timestamp" && withZone) return `t.timestamptz(${precision})`;
    if (name === "timestamp") return `t.timestamp(${precision})`;
    if (withZone) return `t.timetz(${precision})`;
    return `t.time(${precision})`;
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

/** Words a pulled identifier or object key may not be. */
export const RESERVED = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

/**
 * A name as an object key in pulled source.
 *
 * @param name - The key
 * @returns The bare name, or the name quoted
 */
export function jsKey(name: string): string {
  if (name === "__proto__") return '["__proto__"]';
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !RESERVED.has(name)) return name;
  return JSON.stringify(name);
}
