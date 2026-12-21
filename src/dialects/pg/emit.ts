/**
 * Writes `.okm/types.d.ts` text from a schema.
 *
 * The CLI that writes the file arrives later. This function is the text.
 * Field shapes match the inferred `~row`, `~insert`, and `~update` types.
 */

import { ColumnBuilder, type ColumnState } from "./column.js";
import { type BuiltSchema } from "./schema.js";
import type { TimeMode } from "./time.js";
import { type AnyTable, emittedTypeName } from "./table.js";
import { contributedFields, sealedFields, type Trait } from "./trait.js";

/**
 * Type arguments read from `t.json<T>()` and `t.jsonb<T>()` in schema source.
 *
 * The key is `table.field`. QA-L3 kept the wrapper for a bare `t.jsonb()`,
 * which has no argument and stays `jsonb<unknown>`. The documented call
 * `t.jsonb<{ published?: boolean }>()` is this map.
 */
type JsonColumnTypes = ReadonlyMap<string, string>;

/**
 * Emits row, insert, and update interfaces for every table.
 *
 * Names come from the table name: `tasks` becomes `Tasks`, `TasksInsert`,
 * and `TasksUpdate`.
 *
 * @param source - Schema from {@link schema}
 * @param jsonTypes - Type arguments from the schema source. Omitted, json and jsonb stay `unknown`
 * @returns Declaration text
 */
export function emitRowTypes(
  source: BuiltSchema<readonly AnyTable[]>,
  jsonTypes?: JsonColumnTypes,
): string {
  const lines: string[] = [
    "/**",
    " * Row types emitted from the schema.",
    ` * Mode: ${source.types}.`,
    " */",
    "",
  ];
  const rows: string[] = [];
  const inserts: string[] = [];
  const updates: string[] = [];
  for (const item of source.tables) {
    const name = emittedTypeName(item.name);
    const key = propertyName(item.name);
    rows.push(`  readonly ${key}: ${name};`);
    inserts.push(`  readonly ${key}: ${name}Insert;`);
    updates.push(`  readonly ${key}: ${name}Update;`);
    lines.push(`export interface ${name} {`);
    lines.push(fields(item, "row", source, jsonTypes));
    lines.push("}", "");
    lines.push(`export interface ${name}Insert {`);
    lines.push(fields(item, "insert", source, jsonTypes));
    lines.push("}", "");
    lines.push(`export interface ${name}Update {`);
    lines.push(fields(item, "update", source, jsonTypes));
    lines.push("}", "");
  }
  lines.push("export interface Rows {");
  lines.push(rows.join("\n"));
  lines.push("}", "");
  lines.push("export interface Inserts {");
  lines.push(inserts.join("\n"));
  lines.push("}", "");
  lines.push("export interface Updates {");
  lines.push(updates.join("\n"));
  lines.push("}");
  const body = `${lines.join("\n")}\n`;
  const aliases: string[] = [];
  if (body.includes("jsonb<")) aliases.push("export type jsonb<T> = T;");
  if (body.includes("json<")) aliases.push("export type json<T> = T;");
  if (aliases.length === 0) return body;
  return `${aliases.join("\n")}\n\n${body}`;
}

function propertyName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name);
}

/**
 * Reads `t.json<T>()` and `t.jsonb<T>()` type arguments from schema source.
 *
 * A bare `t.jsonb()` has no argument. The key is the table name and the field.
 *
 * @param source - Schema source, comments removed by the caller or still present
 * @returns `table.field` to the type argument text
 */
export function jsonColumnTypes(source: string): JsonColumnTypes {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  const found = new Map<string, string>();
  const pattern = /(?:\bt\s*\.\s*)?(jsonb|json)\s*</g;
  for (const match of text.matchAll(pattern)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const argument = readGeneric(text, open);
    const field = propertyBefore(text, match.index ?? 0);
    const table = tableBefore(text, match.index ?? 0);
    if (argument === undefined || field === undefined || table === undefined) continue;
    found.set(`${table}.${field}`, argument);
  }
  return found;
}

function readGeneric(source: string, open: number): string | undefined {
  if (source[open] !== "<") return undefined;
  let depth = 0;
  let quote: "'" | '"' | "`" | undefined;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === undefined) return undefined;
    if (quote !== undefined) {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "<") depth += 1;
    else if (char === ">") {
      depth -= 1;
      if (depth === 0)
        return source
          .slice(open + 1, index)
          .trim()
          .replace(/\s+/g, " ");
    }
  }
  return undefined;
}

function propertyBefore(source: string, index: number): string | undefined {
  let cursor = index;
  while (cursor > 0 && /\s/.test(source[cursor - 1] ?? "")) cursor -= 1;
  if (source[cursor - 1] !== ":") return undefined;
  cursor -= 1;
  while (cursor > 0 && /\s/.test(source[cursor - 1] ?? "")) cursor -= 1;
  const end = cursor;
  while (cursor > 0 && /[\w$]/.test(source[cursor - 1] ?? "")) cursor -= 1;
  const name = source.slice(cursor, end);
  return /^[$A-Za-z_][\w$]*$/.test(name) ? name : undefined;
}

function tableBefore(source: string, index: number): string | undefined {
  const head = source.slice(0, index);
  const tables = [...head.matchAll(/table\(\s*["']([^"']+)["']/g)];
  return tables.at(-1)?.[1];
}

function fields(
  item: AnyTable,
  kind: "row" | "insert" | "update",
  source: BuiltSchema<readonly AnyTable[]>,
  jsonTypes: JsonColumnTypes | undefined,
): string {
  const printed: string[] = [];
  const options = item.options as
    | {
        readonly traits?: readonly Trait[];
        readonly omitDefaults?: { readonly reason: string };
        readonly tenancy?: { readonly kind?: unknown };
      }
    | undefined;
  const entries = Object.entries(item.columns);
  const sealed = kind === "row" ? undefined : sealedFields(source.traits, options);
  for (const pair of contributedFields(source.traits, options)) {
    if (!Object.hasOwn(item.columns, pair[0])) entries.push([pair[0], pair[1]]);
  }
  if (
    source.tenancy !== undefined &&
    options?.tenancy?.kind !== "global" &&
    !Object.hasOwn(item.columns, source.tenancy.key)
  ) {
    entries.push([source.tenancy.key, source.tenancy.column()]);
  }
  for (const [field, builder] of entries) {
    if (!(builder instanceof ColumnBuilder)) {
      continue;
    }
    const state = builder.state;
    if (kind === "row") {
      if (!state.hidden) {
        printed.push(
          `  readonly ${field}: ${valueType(state, jsonTypes?.get(`${item.name}.${field}`), source.codecs.timestamps)};`,
        );
      }
      continue;
    }
    const written = kind === "update" ? updateMode(state) : insertMode(state);
    if (written === "omit" || sealed?.has(field) === true) {
      continue;
    }
    const mode = kind === "update" ? "optional" : written;
    const label = valueType(
      state,
      jsonTypes?.get(`${item.name}.${field}`),
      source.codecs.timestamps,
    );
    printed.push(
      mode === "optional" ? `  readonly ${field}?: ${label};` : `  readonly ${field}: ${label};`,
    );
  }
  return printed.join("\n");
}

/**
 * Mirrors `InsertKind` in the column builder.
 *
 * @param state - Column definition
 * @returns Whether insert omits the field, makes it undefined, or requires it
 */
function insertMode(state: ColumnState<unknown>): "omit" | "optional" | "required" {
  if (state.omitWrite || state.generated !== undefined || state.guarded) {
    return "omit";
  }
  if (state.hasDefault || state.nullable) {
    return "optional";
  }
  return "required";
}

function updateMode(state: ColumnState<unknown>): "omit" | "optional" {
  if (state.omitUpdate || insertMode(state) === "omit") return "omit";
  return "optional";
}

function valueType(
  state: ColumnState<unknown>,
  jsonArg: string | undefined,
  time: TimeMode,
): string {
  let label = scalarLabel(state, jsonArg, time);
  if (state.dims > 0) {
    for (let rank = 0; rank < state.dims; rank += 1) {
      label = `readonly (${label})[]`;
    }
  }
  if (state.nullable) {
    label += " | null";
  }
  return label;
}

function scalarLabel(
  state: ColumnState<unknown>,
  jsonArg: string | undefined,
  time: TimeMode,
): string {
  if (state.picklist !== undefined) {
    return state.picklist.values.map((value) => JSON.stringify(value)).join(" | ");
  }
  if (state.typeLabel !== undefined) {
    return state.typeLabel;
  }
  return (
    pgScalarType(baseName(state.baseType), jsonArg, {
      timestamps: state.time?.mode ?? time,
    }) ?? "unknown"
  );
}

/**
 * TypeScript type of a date or time type in one mode.
 *
 * @param base - Postgres base name
 * @param mode - Column mode
 * @returns The type expression
 */
function timeLabel(base: string, mode: TimeMode): string {
  if (mode === "date") {
    return base === "timestamptz" || base === "timestamp" || base === "date" ? "Date" : "string";
  }
  if (mode === "iso") return "string";
  switch (base) {
    case "timestamptz":
      return "Temporal.Instant";
    case "timestamp":
      return "Temporal.PlainDateTime";
    case "date":
      return "Temporal.PlainDate";
    case "time":
      return "Temporal.PlainTime";
    case "timetz":
      return "{ readonly time: Temporal.PlainTime; readonly offset: string }";
    default:
      return "Temporal.Duration";
  }
}

/** Codec choices that change the TypeScript type of `bigint`, `numeric`, and time types. */
export type PgTypescriptCodecs = {
  readonly bigint?: "string" | "number" | "bigint";
  readonly numeric?: "string" | "number";
  /** `defaults.time`. Omitted is `iso`. */
  readonly timestamps?: TimeMode;
};

/**
 * TypeScript type for one Postgres type name.
 *
 * The scalar cases are {@link pgScalarType}, the same switch table columns
 * use. An enum is a union of its labels. Each `[]` becomes `T[]`. A type
 * with no codec is `string`, the text the driver returns.
 *
 * @param pgType - Dialect type name, such as `integer` or `mood[]`
 * @param options - Enum labels and schema codecs
 * @returns A TypeScript type expression
 */
export function typescriptForPgType(
  pgType: string,
  options?: {
    readonly enumLabels?: readonly string[];
    readonly codecs?: PgTypescriptCodecs;
  },
): string {
  let rest = pgType.trim();
  let ranks = 0;
  while (rest.endsWith("[]")) {
    ranks += 1;
    rest = rest.slice(0, -2).trim();
  }
  const labels = options?.enumLabels;
  let label =
    labels !== undefined
      ? labels.length === 0
        ? "never"
        : labels.map((item) => JSON.stringify(item)).join(" | ")
      : (pgScalarType(baseName(rest), "unknown", options?.codecs) ?? "string");
  if (ranks > 0 && label.includes(" | ")) label = `(${label})`;
  for (let rank = 0; rank < ranks; rank += 1) label = `${label}[]`;
  return label;
}

/**
 * Scalar TypeScript type for a Postgres base name.
 *
 * `undefined` means the dialect has no codec for that name.
 *
 * @param base - Name from {@link baseName}
 * @param jsonArg - Type argument for `json` and `jsonb`
 * @param codecs - Schema codecs. Omitted, `bigint` and `numeric` are `string`
 * @returns The type expression, or `undefined` when there is no codec
 */
function pgScalarType(
  base: string,
  jsonArg: string | undefined,
  codecs?: PgTypescriptCodecs,
): string | undefined {
  switch (base) {
    case "smallint":
    case "integer":
    case "real":
    case "double precision":
      return "number";
    case "bigint":
      return codecs?.bigint ?? "string";
    case "numeric":
      return codecs?.numeric ?? "string";
    case "text":
    case "varchar":
    case "char":
    case "citext":
    case "uuid":
    case "inet":
    case "cidr":
    case "macaddr":
    case "macaddr8":
    case "tsvector":
    case "ltree":
      return "string";
    case "boolean":
      return "boolean";
    case "bytea":
      return "Uint8Array";
    case "json":
      return `json<${jsonArg ?? "unknown"}>`;
    case "jsonb":
      return `jsonb<${jsonArg ?? "unknown"}>`;
    case "timestamptz":
    case "timestamp":
    case "date":
    case "time":
    case "timetz":
    case "interval":
      return timeLabel(base, codecs?.timestamps ?? "iso");
    case "tstzrange":
      return rangeLabel("Temporal.Instant");
    case "daterange":
      return rangeLabel("Temporal.PlainDate");
    case "int4range":
      return rangeLabel("number");
    case "int8range":
    case "numrange":
      return rangeLabel("string");
    case "point":
      return "{ readonly x: number; readonly y: number }";
    case "line":
      return "{ readonly a: number; readonly b: number; readonly c: number }";
    default:
      return undefined;
  }
}

function rangeLabel(bound: string): string {
  return `{ readonly empty: true } | { readonly empty: false; readonly lower: ${bound} | null; readonly upper: ${bound} | null; readonly lowerInclusive: boolean; readonly upperInclusive: boolean }`;
}

function baseName(dataType: string): string {
  if (dataType.startsWith("double precision")) {
    return "double precision";
  }
  const space = dataType.indexOf(" ");
  const head = space === -1 ? dataType : dataType.slice(0, space);
  const paren = head.indexOf("(");
  return paren === -1 ? head : head.slice(0, paren);
}
