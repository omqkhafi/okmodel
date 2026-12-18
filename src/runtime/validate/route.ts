/**
 * Route shapes: `key`, `updateBy`, `insertIn`, and `scope`.
 *
 * A route carries some of its input in the path. `PATCH /tasks/:id` has `id` in
 * the path and the fields to set in the body, and the engine merges both into
 * one input. A shape here reads the path fields by param name, coerces them from
 * text to the column's value, and returns them under the column's name. It builds
 * when it is called, from the model and the declared table, and loads nothing for a
 * table that never calls it.
 *
 * `key` and `scope` read the path fields only. `updateBy` adds the update fields
 * and `insertIn` the insert fields. A body cannot set a column the path names.
 */

import { OkmError, throwNamed, type ValidationIssue } from "../../contracts/error.js";
import { printedIdentifier } from "../../contracts/catalog/identifier.js";
import { ColumnBuilder } from "../../dialects/pg/column.js";
import { columnHandle } from "../../dialects/pg/handles.js";
import type { Base } from "./boundary.js";
import { after, pathReader, stand, throwIssues, type PathRead } from "./engine.js";
import type { Spec } from "./engine.js";
import {
  base as kindNode,
  jsonSchemaOf,
  readTarget,
  root,
  type JsonSpec,
  type Node,
  type Target,
} from "./jsonschema.js";
import { kindsFor, type Kind } from "./kinds.js";
import { named } from "./names.js";

/** Which route shape a call builds. */
type Form = "key" | "updateBy" | "insertIn" | "scope";

/** One path field: the param the route names and the column it is read into. */
type Part = {
  readonly param: string;
  readonly column: string;
  readonly read: (text: unknown) => PathRead;
};

type Settled = { readonly value: Record<string, unknown> } | { readonly issues: ValidationIssue[] };

const INTEGER_PATTERN = "^-?\\d+$";

/**
 * Builds one route shape.
 *
 * It is a Standard Schema with `validate`, `check`, `jsonSchema`, and `path`.
 * `path` is the frozen list of `{ param, column }` the shape reads from the path,
 * in the order the call named them. A shape that takes the key by its primary key
 * names the primary-key columns.
 *
 * @param table - The table
 * @param form - `key`, `updateBy`, `insertIn`, or `scope`
 * @param args - What the call was given: nothing, column names, or one `{ param: column }` map
 * @returns The shape
 * @throws OkmError OKM1120 for a name the table does not have or a column that is not a foreign key, OKM1104 for columns that are not a unique key
 */
export function route(table: Base, form: Form, args: readonly unknown[]): Record<string, unknown> {
  const map = mapping(table, form, args);
  const mapped = map.map((item) => item.column);
  if (form === "insertIn" || form === "scope") foreignOnly(table, mapped);
  else uniqueKey(table, mapped);
  const parts: readonly Part[] = map.map((item) => ({
    ...item,
    read: pathReader(table.model, table.source, table.held, item.column),
  }));
  const spec: JsonSpec | undefined =
    form === "updateBy" || form === "insertIn"
      ? {
          ...table,
          op: form === "updateBy" ? "update" : "insert",
          omit: mapped,
        }
      : undefined;
  const path = Object.freeze(
    map.map((item) => Object.freeze({ param: item.param, column: item.column })),
  );
  const run = (input: unknown): Settled | Promise<Settled> => read(parts, mapped, spec, input);
  const json = (io: "input" | "output", options: unknown): Node =>
    describe(table, parts, spec, io, options);
  const settle = (input: unknown): Promise<Settled> => {
    try {
      return Promise.resolve(run(input));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return Object.freeze({
    path,
    validate: (input: unknown) =>
      settle(input).then((done) => {
        if ("issues" in done) throwIssues(done.issues);
        return done.value;
      }),
    check: (input: unknown) => settle(input).then((done) => ("issues" in done ? done.issues : [])),
    jsonSchema: (target?: string) => json("input", { target: target ?? "draft-2020-12" }),
    "~standard": Object.freeze({
      version: 1,
      vendor: "okmodel",
      validate: (input: unknown): unknown => {
        try {
          return run(input);
        } catch (error) {
          return Promise.reject(error);
        }
      },
      jsonSchema: Object.freeze({
        input: (options: unknown) => json("input", options),
        output: (options: unknown) => json("output", options),
      }),
    }),
  });
}

// ---- reading the call ----

/** `{ param, column }` for each name or entry the call gave. */
function mapping(
  table: Base,
  form: Form,
  args: readonly unknown[],
): readonly { readonly param: string; readonly column: string }[] {
  const call = `${table.table}.${form}()`;
  const first = args[0];
  if (args.length === 0) {
    const keys = withoutTenant(table, table.model.primary);
    if ((form === "key" || form === "updateBy") && keys.length > 0) {
      return keys.map((column) => ({ param: column, column }));
    }
    refuse(
      call,
      form === "key" || form === "updateBy"
        ? `${table.table} has no primary key. Name the columns of a unique key.`
        : `${call} needs a { param: column } map of foreign keys.`,
    );
  }
  if (typeof first === "string") {
    if (!args.every((item) => typeof item === "string")) {
      refuse(call, "Pass column names, or one { param: column } map, not both.");
    }
    const columns = named(table, args as readonly string[]);
    ensureDistinct(call, columns);
    return columns.map((column) => ({ param: column, column }));
  }
  if (args.length !== 1 || typeof first !== "object" || first === null || Array.isArray(first)) {
    refuse(call, "Pass column names, or one { param: column } map.");
  }
  const entries = Object.entries(first as Record<string, unknown>);
  if (entries.length === 0) refuse(call, "The { param: column } map is empty.");
  const columns: string[] = [];
  for (const [param, column] of entries) {
    if (typeof column !== "string") refuse(call, `Param ${param} must name a column of a string.`);
    columns.push(column);
  }
  named(table, columns);
  ensureDistinct(call, columns);
  for (const [param, column] of entries) {
    if (param !== column && table.model.columns.some((item) => item.field === param)) {
      refuse(
        call,
        `Param ${param} is also a column of ${table.table}. Name the param differently, or map it to ${param}.`,
      );
    }
  }
  return entries.map(([param, column]) => ({
    param,
    column: column as string,
  }));
}

function ensureDistinct(call: string, columns: readonly string[]): void {
  const seen = new Set<string>();
  for (const column of columns) {
    if (seen.has(column)) refuse(call, `Column ${column} is named twice.`);
    seen.add(column);
  }
}

function refuse(call: string, message: string): never {
  throw new OkmError("OKM1120", `${call}: ${message}`, {
    kind: "invalid",
    fix: { summary: message },
  });
}

// ---- what a mapped column must be ----

function withoutTenant(table: Base, fields: readonly string[]): readonly string[] {
  return fields.filter((field) => !table.tenant.includes(field));
}

/**
 * The foreign-key fields of a table.
 *
 * A column `references()` and every column a `foreignKeys` entry names. Read from
 * the declared table, since the model keeps relations and not keys.
 */
function foreignFields(table: Base): ReadonlySet<string> {
  const found = new Set<string>();
  for (const [field, builder] of Object.entries(table.source.columns)) {
    if (builder instanceof ColumnBuilder && builder.state.references !== undefined) {
      found.add(field);
    }
  }
  const build = (table.source.options as { readonly foreignKeys?: unknown } | undefined)
    ?.foreignKeys;
  if (typeof build === "function") {
    const specs = (
      build as (handles: unknown) => Record<string, { readonly columns: readonly string[] }>
    )(handles(table));
    for (const spec of Object.values(specs)) {
      for (const name of spec.columns) found.add(fieldOf(table, name));
    }
  }
  return found;
}

/** Column handles by field, the way `schema()` gave them to `indexes` and `foreignKeys`. */
function handles(table: Base): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const column of table.model.columns) {
    out[column.field] = columnHandle(column.sql, { dataType: column.dataType });
  }
  return out;
}

function fieldOf(table: Base, name: string): string {
  const column = table.model.columns.find((item) => item.field === name || item.sql === name);
  return column === undefined ? name : column.field;
}

/** A unique index that holds only where a predicate is true, so it proves nothing about one row. */
type PartialKey = {
  readonly fields: readonly string[];
  readonly predicate: string;
};

/**
 * Every unique key of the table as field lists, without the tenant key.
 *
 * A key counts when it is the primary key, a unique constraint, a unique index
 * with no predicate, or a partial unique index whose predicate is the table's
 * archive filter. Reads, updates, and deletes add that filter, so such a key
 * still proves one live row. Any other partial unique index is returned apart,
 * so the error can name it.
 *
 * The model lists the primary key, unique constraints, and every partial
 * unique index by field. A unique index with no predicate is read from the
 * declared table.
 */
function uniqueKeys(table: Base): {
  readonly keys: readonly (readonly string[])[];
  readonly refused: readonly PartialKey[];
} {
  const lists = [table.model.primary, ...table.model.uniques];
  const refused: PartialKey[] = [];
  const archive = table.model.archive;
  const filter = archive === undefined ? undefined : `(${printedIdentifier(archive.at)} IS NULL)`;
  const build = (table.source.options as { readonly indexes?: unknown } | undefined)?.indexes;
  if (typeof build === "function") {
    const calls = (build as (handles: unknown) => unknown)(handles(table));
    if (Array.isArray(calls)) {
      for (const call of calls as readonly {
        readonly isUnique?: boolean;
        readonly columns?: readonly string[];
        readonly expression?: string;
        readonly predicate?: string;
      }[]) {
        if (call.isUnique !== true || call.expression !== undefined) continue;
        if (call.columns === undefined || call.columns.length === 0) continue;
        const fields = call.columns.map((name) => fieldOf(table, name));
        if (call.predicate === undefined) {
          lists.push(fields);
        } else if (call.predicate !== filter) {
          refused.push({ fields, predicate: call.predicate });
          // The model listed this partial index too. Drop one entry for it.
          const at = lists.findIndex((list) => same(list, fields));
          if (at >= 0) lists.splice(at, 1);
        }
      }
    }
  }
  return {
    keys: lists.map((list) => withoutTenant(table, list)).filter((list) => list.length > 0),
    refused: refused.map((item) => ({
      ...item,
      fields: withoutTenant(table, item.fields),
    })),
  };
}

function same(one: readonly string[], other: readonly string[]): boolean {
  return one.length === other.length && one.every((field, at) => field === other[at]);
}

/** The predicate as a person wrote it, without the pair of parentheses the catalog adds. */
function shownPredicate(text: string): string {
  if (!text.startsWith("(") || !text.endsWith(")")) return text;
  const inner = text.slice(1, -1);
  let depth = 0;
  for (const char of inner) {
    depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    if (depth < 0) return text;
  }
  return depth === 0 ? inner : text;
}

/**
 * `key` and `updateBy`: the columns hold one whole unique key, and any other
 * column is a foreign key.
 */
function uniqueKey(table: Base, mapped: readonly string[]): void {
  const { keys: all, refused } = uniqueKeys(table);
  const keys = all.filter((list) => list.every((field) => mapped.includes(field)));
  if (keys.length === 0) {
    const shown = [...new Set(all.map((list) => `(${list.join(", ")})`))];
    const column = mapped.find((field) => !all.some((list) => list.includes(field)));
    const partial = refused.find((item) => item.fields.every((field) => mapped.includes(field)));
    const why =
      partial === undefined
        ? `${mapped.join(", ")} is not the primary key or a unique index of ${table.table}.`
        : `The unique index on ${partial.fields.join(", ")} holds only where ${shownPredicate(partial.predicate)}.`;
    throwNamed(
      "OKM1104",
      column ?? mapped.join(", "),
      table.model.columns.map((item) => item.field),
      `${why} Accepted: ${shown.join(", ")}.`,
      `Name every column of the primary key or of a unique index of ${table.table}.`,
    );
  }
  const foreign = foreignFields(table);
  const loose = (list: readonly string[]): readonly string[] =>
    mapped.filter((field) => !list.includes(field) && !foreign.has(field));
  const best = keys.reduce((one, other) => (loose(other).length < loose(one).length ? other : one));
  const stray = loose(best);
  if (stray.length > 0) notForeign(table, stray, foreign);
}

/** `insertIn` and `scope`: every column is a foreign key. */
function foreignOnly(table: Base, mapped: readonly string[]): void {
  const foreign = foreignFields(table);
  const stray = mapped.filter((field) => !foreign.has(field));
  if (stray.length > 0) notForeign(table, stray, foreign);
}

function notForeign(table: Base, stray: readonly string[], found: ReadonlySet<string>): never {
  const foreign = [...found];
  throwNamed(
    "OKM1120",
    stray[0] ?? "",
    foreign,
    `Column ${stray.join(", ")} is not a foreign key of ${table.table}. Accepted: ${foreign.length === 0 ? "(none)" : foreign.join(", ")}.`,
    `Map a column that references another table.`,
  );
}

// ---- running a shape ----

function read(
  parts: readonly Part[],
  mapped: readonly string[],
  spec: JsonSpec | undefined,
  input: unknown,
): Settled | Promise<Settled> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { issues: [{ path: [], message: "type" }] };
  }
  const given = input as Record<string, unknown>;
  const issues: ValidationIssue[] = [];
  const out: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(given)) {
    if (!parts.some((part) => part.param === key)) rest[key] = given[key];
  }
  for (const part of parts) {
    const text = given[part.param];
    if (text === undefined) {
      issues.push({ path: [part.param], message: "required" });
      continue;
    }
    const got = part.read(text);
    if ("issue" in got) issues.push({ path: [part.param], message: got.issue });
    else out[part.column] = got.value;
  }
  const done = (): Settled => (issues.length > 0 ? { issues } : { value: Object.freeze(out) });
  if (spec === undefined) {
    for (const key of Object.keys(rest)) issues.push({ path: [key], message: "unknown_key" });
    return done();
  }
  for (const key of mapped) {
    if (Object.hasOwn(rest, key)) {
      issues.push({ path: [key], message: "path_key" });
      delete rest[key];
    }
  }
  const body = stand(spec as Spec, rest, "standard") as
    | {
        readonly value?: Record<string, unknown>;
        readonly issues?: readonly ValidationIssue[];
      }
    | PromiseLike<{
        readonly value?: Record<string, unknown>;
        readonly issues?: readonly ValidationIssue[];
      }>;
  return after(body, (result): Settled => {
    if (result.issues !== undefined) issues.push(...result.issues);
    else Object.assign(out, result.value);
    return done();
  }) as Settled | Promise<Settled>;
}

// ---- JSON Schema ----

/**
 * The JSON Schema of a route shape.
 *
 * `input` is what the engine sends: the path fields by param name, as text. `output`
 * is what a pass returns: the same fields by column name, as the column holds them.
 * Each path field carries `x-okmodel: { in: "path", param, column }`.
 */
function describe(
  table: Base,
  parts: readonly Part[],
  spec: JsonSpec | undefined,
  io: "input" | "output",
  options: unknown,
): Node {
  const target = readTarget(options);
  const kinds = kindsFor(table.model, table.held);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const part of parts) {
    const kind = kinds.get(part.column) ?? { k: "any" };
    const node = io === "input" ? textNode(kind, target) : kindNode(kind, () => undefined, target);
    const name = io === "input" ? part.param : part.column;
    properties[name] = {
      ...node,
      "x-okmodel": { in: "path", param: part.param, column: part.column },
    };
    required.push(name);
  }
  if (spec === undefined) return root(target, properties, required, false, []);
  const inner = jsonSchemaOf(spec, io, options);
  return {
    ...inner,
    properties: {
      ...properties,
      ...(inner.properties as Record<string, unknown>),
    },
    required: [...required, ...((inner.required as string[] | undefined) ?? [])],
  };
}

/** A path value as sent: text. Digit text for a number column, the column's own text type otherwise. */
function textNode(kind: Kind, target: Target): Node {
  if (kind.k === "int" && kind.as === "number") return { type: "string", pattern: INTEGER_PATTERN };
  const node = kindNode(kind, () => undefined, target);
  return node.type === "string" ? node : { type: "string" };
}
