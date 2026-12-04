/**
 * The Standard Schema call of `app.input.<table>.filters(spec)`.
 *
 * Loads with the engine. It reads the plan and {@link SHAPES} the JSON Schema writer reads, so a
 * request passes here exactly when it passes that schema. It never throws for a request: it
 * returns `{ value }` or `{ issues }`, with the issue keys the other validators use. `type` is
 * a value of the wrong JSON type, `unknown_key` is a key or an operator the allowlist does not
 * have, `integer_range` is a `limit` that is not an integer from 1, and `picklist` is a `sort`
 * that is not in the sort list.
 */

import type { ValidationIssue } from "../../contracts/error.js";
import { SAFE } from "./jsonschema.js";
import {
  accepts,
  familyOf,
  shapeOf,
  type FieldPlan,
  type Family,
  type FilterPlan,
} from "./filters.js";

type Path = readonly (string | number)[];

/**
 * Checks one request.
 *
 * @param plan - The plan the validator read from the allowlist
 * @param body - The request as it came off the wire
 * @returns `{ value }` with the request unchanged, or `{ issues }`
 */
export function standFilters(
  plan: FilterPlan,
  body: unknown,
): { readonly value: unknown } | { readonly issues: readonly ValidationIssue[] } {
  if (!isObject(body)) return { issues: [{ path: [], message: "type" }] };
  const issues: ValidationIssue[] = [];
  for (const key of Object.keys(body)) {
    const value = body[key];
    if (value === undefined) continue;
    const field = plan.fields.get(key);
    const related = plan.relations.get(key);
    if (field !== undefined) {
      checkField(field, [key], value, issues);
    } else if (related !== undefined) {
      checkRelation(related, key, value, issues);
    } else if (key === "sort" && plan.sort.length > 0) {
      if (typeof value !== "string") fail(issues, [key], "type");
      else if (!plan.sort.includes(value)) fail(issues, [key], "picklist");
    } else if (key === "limit") {
      if (typeof value !== "number") fail(issues, [key], "type");
      else if (!Number.isInteger(value) || value < 1 || value > SAFE) {
        fail(issues, [key], "integer_range");
      }
    } else if (key === "after") {
      if (value !== null && typeof value !== "string") fail(issues, [key], "type");
    } else {
      fail(issues, [key], "unknown_key");
    }
  }
  return issues.length > 0 ? { issues } : { value: body };
}

function checkRelation(
  fields: ReadonlyMap<string, FieldPlan>,
  name: string,
  value: unknown,
  issues: ValidationIssue[],
): void {
  if (!isObject(value) || Object.keys(value).length === 0) return fail(issues, [name], "type");
  for (const key of Object.keys(value)) {
    const field = fields.get(key);
    if (field === undefined) fail(issues, [name, key], "unknown_key");
    else if (value[key] !== undefined) checkField(field, [name, key], value[key], issues);
  }
}

/** A scalar is an `eq`. An object names the operators, at least one. */
function checkField(field: FieldPlan, path: Path, value: unknown, issues: ValidationIssue[]): void {
  if (!isObject(value)) {
    if (!accepts(field, "eq") || !valueOk("eq", field, value)) fail(issues, path, "type");
    return;
  }
  const ops = Object.keys(value);
  if (ops.length === 0) fail(issues, path, "type");
  for (const op of ops) {
    if (!accepts(field, op)) {
      fail(issues, [...path, op], "unknown_key");
    } else if (!valueOk(op, field, value[op])) {
      fail(issues, [...path, op], "type");
    }
  }
}

function valueOk(op: string, field: FieldPlan, value: unknown): boolean {
  const family = familyOf(field.kind);
  switch (shapeOf(op, field.kind)) {
    case "one":
      return (value === null && (op === "eq" || op === "not")) || typed(family, value);
    case "many":
      return Array.isArray(value) && value.every((item) => typed(family, item));
    case "two":
      return (
        Array.isArray(value) && value.length === 2 && value.every((item) => typed(family, item))
      );
    case "text":
      return typeof value === "string";
    case "texts":
      return Array.isArray(value) && value.every((item) => typeof item === "string");
    case "contains":
    case "free":
      return true;
  }
}

/** One value against a family. A free column takes any value but undefined. */
function typed(family: Family | undefined, value: unknown): boolean {
  switch (family) {
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case undefined:
      return value !== undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(issues: ValidationIssue[], path: Path, message: string): void {
  issues.push({ path, message });
}
