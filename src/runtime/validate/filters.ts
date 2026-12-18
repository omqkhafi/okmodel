/**
 * `app.input.<table>.filters(spec)`: the request a list endpoint takes.
 *
 * One plan is read from the allowlist and the column types. The JSON Schema writer here and
 * the check in `filter-check.ts` (which loads with the engine) both read that plan and the
 * {@link SHAPES} table, so the schema and the Standard Schema call accept the same requests.
 * A request holds the allowed fields, `sort`, and the `page()` parameters `limit` and `after`.
 */

import { OkmError, throwNamed } from "../../contracts/error.js";
import { closedKeys } from "../../contracts/option.js";
import { deny } from "../../dialects/pg/filters.js";
import type { FilterSpec } from "../../dialects/pg/table.js";
import {
  readTarget,
  root,
  SAFE,
  withNull,
  type Node,
  type Target,
  type Unchecked,
} from "./jsonschema.js";
import { kindOf, type Kind } from "./kinds.js";
import { standFilters } from "./filter-check.js";
import type { FieldFacts, TablesInput } from "./tables.js";

/** What an operator's value is: one value, a list, two bounds, text, a list of text, or free. */
export type Shape = "one" | "many" | "two" | "text" | "texts" | "contains" | "free";

/**
 * The operators `filters().parse` applies, and the shape of the value each takes.
 *
 * `inList` is the second name of `in`. `contains` is text on a text column and free elsewhere.
 */
export const SHAPES: Readonly<Record<string, Shape>> = {
  eq: "one",
  in: "many",
  inList: "many",
  notIn: "many",
  lt: "one",
  lte: "one",
  gt: "one",
  gte: "one",
  between: "two",
  startsWith: "text",
  endsWith: "text",
  contains: "contains",
  like: "text",
  ilike: "text",
  not: "one",
  containedBy: "free",
  overlaps: "free",
  hasKey: "text",
  hasAnyKey: "texts",
};

/** The JSON type a column's value has in a request. A column that is not one of these is free. */
export type Family = "string" | "integer" | "number" | "boolean";

/** One allowed field: its column type and the operators it accepts, or every operator. */
export type FieldPlan = {
  readonly kind: Kind | undefined;
  readonly ops: ReadonlySet<string> | undefined;
};

/** What a request may hold. */
export type FilterPlan = {
  readonly fields: ReadonlyMap<string, FieldPlan>;
  /** Relation name to the fields a caller may filter on the related table. */
  readonly relations: ReadonlyMap<string, ReadonlyMap<string, FieldPlan>>;
  readonly sort: readonly string[];
};

/**
 * The JSON type of a column in a request.
 *
 * A bigint, a digit-string numeric, a uuid, text, and a time are strings. An array, a json
 * column, and a type this file does not know are free.
 *
 * @param kind - The column type
 * @returns The family, or `undefined` for a free column
 */
export function familyOf(kind: Kind | undefined): Family | undefined {
  switch (kind?.k) {
    case "text":
    case "uuid":
    case "time":
      return "string";
    case "bool":
      return "boolean";
    case "int":
      return kind.as === "number" ? "integer" : "string";
    case "float":
      return "number";
    case "numeric":
      return kind.as === "number" ? "number" : "string";
    default:
      return undefined;
  }
}

/**
 * The shape of an operator's value on one column.
 *
 * @param op - A key of {@link SHAPES}
 * @param kind - The column type
 * @returns The shape, with `contains` settled
 */
export function shapeOf(op: string, kind: Kind | undefined): Shape {
  const shape = SHAPES[op] ?? "free";
  return shape === "contains" ? (kind?.k === "text" ? "text" : "free") : shape;
}

/**
 * Whether a field accepts an operator. `inList` goes with `in`, as `parse` reads it.
 *
 * A name that is not in {@link SHAPES} is never accepted, whatever the field lists.
 */
export function accepts(field: FieldPlan, op: string): boolean {
  return (
    Object.hasOwn(SHAPES, op) &&
    (field.ops === undefined || field.ops.has(op) || (op === "inList" && field.ops.has("in")))
  );
}

/** The wire type of one column's facts, or `undefined` for a field the table does not have. */
function kindOfFacts(facts: FieldFacts | undefined): Kind | undefined {
  return facts === undefined
    ? undefined
    : kindOf(facts, { state: { typeLabel: facts.as, enumLabels: facts.values } });
}

/**
 * Reads the allowlist and the column facts into a plan.
 *
 * A hidden field is OKM1123, as `table.filters()` refuses it, and it is read from the effective
 * column, so a column a trait adds is refused too. An operator `parse` cannot apply is OKM1120,
 * which `parse` throws on every request. A field that is also a page parameter is OKM1120,
 * because one of them would hide the other.
 *
 * @param tables - `schemaTables(app)`, or the same value read back from JSON
 * @param table - Table name
 * @param spec - The `filters()` allowlist
 * @returns The plan
 */
export function planOf(tables: TablesInput, table: string, spec: FilterSpec): FilterPlan {
  const own = tables[table];
  if (own === undefined) {
    const names = Object.keys(tables);
    throwNamed(
      "OKM1120",
      table,
      names,
      `Table ${table} is not in the schema. Accepted names: ${[...names].sort().join(", ")}.`,
      "Name a table of the schema.",
    );
  }
  closedKeys("filters()", spec, ["allow", "sort", "relations"]);
  const sort = spec.sort ?? [];
  for (const field of Object.keys(spec.allow ?? {})) denyHidden(table, own.fields, field);
  for (const field of sort) denyHidden(table, own.fields, field);
  const targets = Object.entries(spec.relations ?? {}).map(([name, list]) => {
    const target = own.relations[name] ?? name;
    for (const field of list) denyHidden(target, tables[target]?.fields, field);
    return { name, list, fields: tables[target]?.fields };
  });
  const fields = new Map<string, FieldPlan>();
  for (const [field, ops] of Object.entries(spec.allow ?? {})) {
    if (field === "limit" || field === "after" || (field === "sort" && sort.length > 0)) {
      throw new OkmError("OKM1120", `Field ${field} is also a page parameter of filters().`, {
        kind: "invalid",
        table,
        fix: {
          summary:
            "Leave this field out of allow. A request key of that name is the page parameter.",
        },
      });
    }
    for (const op of ops) {
      if (Object.hasOwn(SHAPES, op)) continue;
      throw new OkmError("OKM1120", `filters() cannot apply ${op} on ${field}.`, {
        kind: "invalid",
        fix: { summary: `Use one of ${Object.keys(SHAPES).join(", ")}.` },
      });
    }
    fields.set(field, { kind: kindOfFacts(own.fields[field]), ops: new Set(ops) });
  }
  const relations = new Map<string, ReadonlyMap<string, FieldPlan>>();
  for (const { name, list, fields: related } of targets) {
    relations.set(
      name,
      new Map(
        list.map((field) => [field, { kind: kindOfFacts(related?.[field]), ops: undefined }]),
      ),
    );
  }
  return { fields, relations, sort };
}

/** OKM1123 for a field the table closes with `.hidden()`, `{ filterable }` included. */
function denyHidden(
  table: string,
  fields: Readonly<Record<string, FieldFacts | undefined>> | undefined,
  field: string,
): void {
  deny(() => (fields?.[field]?.hidden ?? false) !== false, table, field);
}

/**
 * Writes the JSON Schema of a request.
 *
 * An unknown key is refused. `limit` is an integer from 1, `after` is the text of a cursor or
 * null, and `sort` is one of the sort list. A value the column type does not pin down, such as
 * a json column's, is named under `x-okmodel.unchecked`.
 *
 * @param plan - The plan {@link planOf} read
 * @param options - `{ target }`: `draft-2020-12`, `draft-07`, or `openapi-3.0`
 * @returns A new JSON Schema object
 */
export function filtersSchema(plan: FilterPlan, options: unknown): Node {
  const target = readTarget(options);
  const unchecked: Unchecked[] = [];
  const entries: [string, Node][] = [];
  for (const [field, one] of plan.fields) {
    entries.push([field, fieldNode(one, field, target, unchecked)]);
  }
  for (const [name, fields] of plan.relations) {
    entries.push([
      name,
      closed(
        Object.fromEntries(
          [...fields].map(([field, one]) => [
            field,
            fieldNode(one, `${name}.${field}`, target, unchecked),
          ]),
        ),
      ),
    ]);
  }
  if (plan.sort.length > 0) entries.push(["sort", { type: "string", enum: [...plan.sort] }]);
  entries.push(["limit", { type: "integer", minimum: 1, maximum: SAFE }]);
  entries.push(["after", withNull({ type: "string" }, target)]);
  return root(target, Object.fromEntries(entries), [], false, unchecked);
}

/** An object with these properties, at least one of them, and no other key. */
function closed(properties: Record<string, unknown>): Node {
  return { type: "object", properties, additionalProperties: false, minProperties: 1 };
}

/** The value a field takes: a scalar for `eq`, or an object of the operators it accepts. */
function fieldNode(one: FieldPlan, name: string, target: Target, unchecked: Unchecked[]): Node {
  const properties: Record<string, unknown> = {};
  for (const op of Object.keys(SHAPES)) {
    if (!accepts(one, op)) continue;
    properties[op] = valueNode(op, one.kind, target);
    if (!pinned(op, one.kind)) unchecked.push({ field: name, key: op });
  }
  const operators = closed(properties);
  if (!accepts(one, "eq")) return operators;
  // An object is the operators, so a free column's scalar is anything but one.
  const scalar =
    familyOf(one.kind) === undefined
      ? { not: { type: "object" } }
      : valueNode("eq", one.kind, target);
  return { anyOf: [scalar, operators] };
}

/** Whether the column type fixes the type of the operator's value. A free one is `unchecked`. */
function pinned(op: string, kind: Kind | undefined): boolean {
  const shape = shapeOf(op, kind);
  return (
    shape === "text" || shape === "texts" || (shape !== "free" && familyOf(kind) !== undefined)
  );
}

/** The value of one operator on one column. */
function valueNode(op: string, kind: Kind | undefined, target: Target): Node {
  const family = familyOf(kind);
  const item: Node = family === undefined ? {} : { type: family };
  switch (shapeOf(op, kind)) {
    case "one":
      return op === "eq" || op === "not" ? withNull(item, target) : item;
    case "many":
      return { type: "array", items: item };
    case "two":
      return { type: "array", items: item, minItems: 2, maxItems: 2 };
    case "text":
      return { type: "string" };
    case "texts":
      return { type: "array", items: { type: "string" } };
    case "contains":
    case "free":
      return {};
  }
}

/**
 * The JSON Schema of a list request, from column facts alone.
 *
 * `validators(app).<table>.filters(spec).jsonSchema(target)` calls this, so the two are equal by
 * construction. An unknown key is refused. `limit` is an integer from 1, `after` is the text of
 * a cursor or null, and `sort` is one of the sort list. A value the column type does not pin
 * down, such as a json column's, is named under `x-okmodel.unchecked`. A hidden field is
 * OKM1123, an operator `parse` cannot apply is OKM1120, and a target that is not one of
 * `draft-2020-12`, `draft-07`, `openapi-3.0` is OKM1203.
 *
 * @param tables - `schemaTables(app)`, or `JSON.parse(JSON.stringify(schemaTables(app)))`
 * @param table - Table name
 * @param spec - The `filters()` allowlist
 * @param options - `{ target }`, default `draft-2020-12`
 * @returns A new JSON Schema object
 */
export function filtersJsonSchema(
  tables: TablesInput,
  table: string,
  spec: FilterSpec,
  options?: { readonly target?: string },
): Record<string, unknown> {
  return filtersSchema(planOf(tables, table, spec), options ?? { target: "draft-2020-12" });
}

/**
 * Builds the validator `validators(app).<table>.filters(spec)` returns.
 *
 * It is a Standard Schema. Its `jsonSchema` takes `{ target }`, and so does the
 * `jsonSchema(target)` member. The check answers without a promise.
 *
 * @param tables - The facts of the schema
 * @param table - Table name
 * @param spec - The `filters()` allowlist
 * @returns The validator
 */
export function filterValidator(
  tables: TablesInput,
  table: string,
  spec: FilterSpec,
): Record<string, unknown> {
  const plan = planOf(tables, table, spec);
  const json = (options: unknown): Node =>
    filtersJsonSchema(tables, table, spec, options as { readonly target?: string });
  return {
    jsonSchema: (target?: string) => json({ target: target ?? "draft-2020-12" }),
    "~standard": {
      version: 1,
      vendor: "okmodel",
      validate: (value: unknown): unknown => standFilters(plan, value),
      jsonSchema: { input: json, output: json },
    },
  };
}
