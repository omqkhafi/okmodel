/**
 * `app.input.<table>.filters(spec)`: the request a list endpoint takes.
 *
 * One plan is read from the allowlist and the column types. The JSON Schema writer here and
 * the check in `filter-check.ts` (which loads with the engine) both read that plan and the
 * {@link SHAPES} table, so the schema and the Standard Schema call accept the same requests.
 * A request holds the allowed fields, `sort`, and the `page()` parameters `limit` and `after`.
 */

import { OkmError } from "../../contracts/error.js";
import { relationTable } from "../../dialects/pg/filters.js";
import type { FilterSpec } from "../../dialects/pg/table.js";
import type { Base } from "./boundary.js";
import {
  readTarget,
  root,
  SAFE,
  withNull,
  type Node,
  type Target,
  type Unchecked,
} from "./jsonschema.js";
import { kindsFor, type Kind } from "./kinds.js";
import { loadedEngine, loadEngine } from "./load.js";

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

/** The part of a table this file reads: its own `filters()`, and its relation calls. */
type TableSource = {
  readonly options?: { readonly relations?: unknown };
  filters(spec: FilterSpec): unknown;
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

/**
 * Reads the allowlist and the column types into a plan.
 *
 * The table's own `filters()` runs first, so a hidden field is OKM1123 here as it is there.
 * An operator `parse` cannot apply is OKM1120, which `parse` throws on every request.
 * A field that is also a page parameter is OKM1120, because one of them would hide the other.
 *
 * @param base - The table
 * @param spec - The `filters()` allowlist
 * @param resolve - Another table of the same schema, for a relation
 * @returns The plan
 */
export function planOf(
  base: Base,
  spec: FilterSpec,
  resolve: (table: string) => Base | undefined,
): FilterPlan {
  const source = base.source as unknown as TableSource;
  source.filters(spec);
  const sort = spec.sort ?? [];
  const own = kindsFor(base.model, base.source);
  const fields = new Map<string, FieldPlan>();
  for (const [field, ops] of Object.entries(spec.allow ?? {})) {
    if (field === "limit" || field === "after" || (field === "sort" && sort.length > 0)) {
      throw new OkmError("OKM1120", `Field ${field} is also a page parameter of filters().`, {
        kind: "invalid",
        table: base.table,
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
        fix: { summary: "Use an operator filters().parse applies." },
      });
    }
    fields.set(field, { kind: own.get(field), ops: new Set(ops) });
  }
  const relations = new Map<string, ReadonlyMap<string, FieldPlan>>();
  const calls = source.options?.relations;
  for (const [name, list] of Object.entries(spec.relations ?? {})) {
    const target = resolve(relationTable(calls, name));
    const kinds = target === undefined ? undefined : kindsFor(target.model, target.source);
    relations.set(
      name,
      new Map(list.map((field) => [field, { kind: kinds?.get(field), ops: undefined }])),
    );
  }
  return { fields, relations, sort };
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
 * Builds the validator `app.input.<table>.filters(spec)` returns.
 *
 * It is a Standard Schema. Its `jsonSchema` takes `{ target }`. The check loads with the
 * engine, so before `preloadValidation()` the call returns a promise and after it the result.
 *
 * @param base - The table
 * @param spec - The `filters()` allowlist
 * @param resolve - Another table of the same schema, for a relation
 * @returns The validator
 */
export function filterValidator(
  base: Base,
  spec: FilterSpec,
  resolve: (table: string) => Base | undefined,
): Record<string, unknown> {
  const plan = planOf(base, spec, resolve);
  const json = (options: unknown): Node => filtersSchema(plan, options);
  return {
    "~standard": {
      version: 1,
      vendor: "okmodel",
      validate: (value: unknown): unknown => {
        const ready = loadedEngine();
        return ready === undefined
          ? loadEngine().then((engine) => engine.standFilters(plan, value))
          : ready.standFilters(plan, value);
      },
      jsonSchema: { input: json, output: json },
    },
  };
}
