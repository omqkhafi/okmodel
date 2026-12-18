/**
 * JSON Schema for the validators (Standard JSON Schema V1).
 *
 * The schema is read from the column types and the rules, never from a row.
 * It is necessary and not sufficient: whatever it cannot say (a `v.rule`
 * predicate, a Standard Schema with no JSON Schema of its own, a numeric
 * scale on a number) is named under `x-okmodel.unchecked`.
 */

import { OkmError } from "../../contracts/error.js";
import type { Base, Shape } from "./boundary.js";
import { kindsFor, PLAIN_DECIMAL, type Kind } from "./kinds.js";
import { validationGate } from "./places.js";
import { isStandard, isTransform, stepsOf, type Rule, type StandardRule } from "./steps.js";

/** Targets `jsonSchema.input` and `.output` accept. */
const TARGETS = ["draft-2020-12", "draft-07", "openapi-3.0"] as const;
export type Target = (typeof TARGETS)[number];

const DRAFT: Readonly<Record<string, string>> = {
  "draft-2020-12": "https://json-schema.org/draft/2020-12/schema",
  "draft-07": "http://json-schema.org/draft-07/schema#",
};

/** The largest integer a JSON number holds exactly. */
export const SAFE = Number.MAX_SAFE_INTEGER;

export type Node = Record<string, unknown>;
export type Unchecked = { readonly field: string; readonly key: string };

/** What a schema is for: an insert body, an update patch, or a row a read returns. */
export type JsonSpec = Base &
  Shape & {
    readonly op: "insert" | "update" | "read";
  };

/**
 * Writes the JSON Schema of one validator.
 *
 * @param spec - The table, the operation, and the selected fields
 * @param io - `input` is the body as sent. `output` is the value a pass returns
 * @param options - `{ target }`: `draft-2020-12`, `draft-07`, or `openapi-3.0`
 * @returns A new JSON Schema object
 */
export function jsonSchemaOf(spec: JsonSpec, io: "input" | "output", options: unknown): Node {
  const target = readTarget(options);
  const read = spec.op === "read";
  const gate = read ? undefined : validationGate(spec.source, spec.held);
  const kinds = kindsFor(spec.model, spec.held);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const unchecked: Unchecked[] = [];
  for (const column of spec.model.columns) {
    const field = column.field;
    if (spec.pick !== undefined && !spec.pick.includes(field)) continue;
    if (spec.omit?.includes(field) === true) continue;
    if (
      read
        ? hiddenOnRead(column)
        : !column.writable || (spec.op === "update" && column.guardUpdate && column.move !== true)
    ) {
      continue;
    }
    const kind = kinds.get(field) ?? { k: "any" };
    const note = (key: string): void => {
      if (!read) unchecked.push({ field, key });
    };
    const node = base(kind, note, target);
    const nullable = read ? column.nullable === true : gate?.notNull.includes(field) !== true;
    if (!read && gate !== undefined) {
      const list = gate.pick[field];
      if (list !== undefined) {
        node.type = "string";
        node.enum = [...list];
      }
      const libs = rules(
        node,
        kind,
        stepsOf(gate.fields[field], spec.op),
        field,
        io,
        target,
        unchecked,
      );
      properties[field] = place(node, nullable, libs, target);
    } else {
      properties[field] = place(node, nullable, [], target);
    }
    if (read || gate?.required.includes(field) === true) required.push(field);
  }
  if (gate !== undefined && spec.op !== "read") {
    for (const step of stepsOf(gate.row, spec.op)) {
      if (!isTransform(step)) unchecked.push({ field: "$row", key: stepKey(step) });
    }
  }
  return root(
    target,
    properties,
    spec.op === "update" ? [] : required,
    spec.strip === true,
    unchecked,
  );
}

/**
 * Whether a read never returns the column.
 *
 * A hidden column is left out of a default read, and a sensitive one is left
 * out of what a boundary shows. A flag that is not set leaves the column in.
 */
function hiddenOnRead(column: {
  readonly hidden?: unknown;
  readonly sensitive?: unknown;
}): boolean {
  return column.hidden === true || column.hidden === "filter" || column.sensitive === true;
}

/**
 * The object schema at the top of every validator: the draft marker, the properties,
 * `required`, whether an unknown key is refused, and the keys the schema cannot state.
 *
 * @param target - The JSON Schema dialect
 * @param properties - One schema per field
 * @param required - Fields that must be present
 * @param open - Leave the object open to unknown keys
 * @param unchecked - Keys the schema cannot state, under `x-okmodel`
 * @returns A new schema object
 */
export function root(
  target: Target,
  properties: Record<string, unknown>,
  required: readonly string[],
  open: boolean,
  unchecked: readonly Unchecked[],
): Node {
  const node: Node = {};
  if (target !== "openapi-3.0") node.$schema = DRAFT[target];
  node.type = "object";
  node.properties = properties;
  if (required.length > 0) node.required = [...required];
  if (!open) node.additionalProperties = false;
  if (unchecked.length > 0) node["x-okmodel"] = { validation: "partial", unchecked };
  return node;
}

/**
 * Reads `{ target }` from the options a converter takes.
 *
 * @param options - The options the caller passed
 * @returns The target
 * @throws OkmError OKM1203 for any other target
 */
export function readTarget(options: unknown): Target {
  const target = (options as { readonly target?: unknown } | null | undefined)?.target;
  if (typeof target === "string" && (TARGETS as readonly string[]).includes(target)) {
    return target as Target;
  }
  throw new OkmError(
    "OKM1203",
    `JSON Schema target ${typeof target === "string" ? target : String(target)} is not supported. Accepted targets: ${TARGETS.join(", ")}.`,
    {
      kind: "invalid",
      fix: { summary: `Pass { target } as one of ${TARGETS.join(", ")}.` },
    },
  );
}

/** What the type alone says about a value. A fresh object each call. */
export function base(kind: Kind, note: (key: string) => void, target: Target): Node {
  switch (kind.k) {
    case "any":
    case "json":
      return {};
    case "text": {
      const node: Node = { type: "string" };
      if (kind.max !== undefined) node.maxLength = kind.max;
      if (kind.values !== undefined) node.enum = [...kind.values];
      return node;
    }
    case "uuid":
      return { type: "string", format: "uuid" };
    case "bool":
      return { type: "boolean" };
    case "int":
      if (kind.as !== "number") {
        note("integer_range");
        return { type: "string", pattern: "^-?\\d+$" };
      }
      return kind.type === "bigint"
        ? { type: "integer", minimum: -SAFE, maximum: SAFE }
        : intRange(kind.type);
    case "float":
      return { type: "number" };
    case "numeric":
      if (kind.as === "string") return { type: "string", pattern: decimalPattern(kind) };
      return numberRange(kind, note);
    case "time":
      return { type: "string" };
    case "array":
      return { type: "array", items: element(kind.of, target) };
  }
}

function intRange(type: "smallint" | "integer"): Node {
  const bits = type === "smallint" ? 15 : 31;
  return { type: "integer", minimum: -(2 ** bits), maximum: 2 ** bits - 1 };
}

/** The decimal text a `numeric(p, s)` column takes: plain digits, bounded by precision and scale. */
function decimalPattern(kind: Kind & { readonly k: "numeric" }): string {
  if (kind.precision === undefined || kind.scale === undefined) return PLAIN_DECIMAL.source;
  const whole = kind.precision - kind.scale;
  const head = whole === 0 ? "0" : `(?:0|[1-9]\\d{0,${String(whole - 1)}})`;
  const tail = kind.scale === 0 ? "" : `(?:\\.\\d{1,${String(kind.scale)}})?`;
  return `^-?${head}${tail}$`;
}

/** A numeric column read as a JSON number: the range is expressible, the scale is not. */
function numberRange(kind: Kind & { readonly k: "numeric" }, note: (key: string) => void): Node {
  const node: Node = { type: "number" };
  if (kind.precision !== undefined && kind.scale !== undefined) {
    const bound = Number(
      `${"9".repeat(kind.precision - kind.scale) || "0"}${kind.scale > 0 ? `.${"9".repeat(kind.scale)}` : ""}`,
    );
    node.minimum = -bound;
    node.maximum = bound;
    note("precision");
  }
  return node;
}

/** An element of an array column: the type the wire check enforces. A null element passes. */
function element(kind: Kind, target: Target): Node {
  let node: Node;
  switch (kind.k) {
    case "text":
      node = { type: "string", ...(kind.values === undefined ? {} : { enum: [...kind.values] }) };
      break;
    case "uuid":
    case "time":
      node = { type: "string" };
      break;
    case "bool":
      node = { type: "boolean" };
      break;
    case "int":
      node = { type: kind.as === "number" ? "number" : "string" };
      break;
    case "float":
      node = { type: "number" };
      break;
    case "numeric":
      node = { type: kind.as === "number" ? "number" : "string" };
      break;
    default:
      return {};
  }
  return withNull(node, target);
}

/**
 * Reads the rules of one field into the node.
 *
 * `trim` and `lowercase` change nothing here. Returns the JSON Schemas of
 * Standard Schemas that expose one.
 */
function rules(
  node: Node,
  kind: Kind,
  steps: readonly (Rule | StandardRule)[],
  field: string,
  io: "input" | "output",
  target: Target,
  unchecked: Unchecked[],
): Node[] {
  const libs: Node[] = [];
  const transformed = steps.some(isTransform);
  for (const step of steps) {
    if (isTransform(step)) continue;
    if (isStandard(step)) {
      const merged = transformed ? undefined : library(step, io, target);
      if (merged === undefined) unchecked.push({ field, key: stepKey(step) });
      else libs.push(merged);
      continue;
    }
    if (step.k === "email") {
      if (stringy(kind) && node.format === undefined) node.format = "email";
      else unchecked.push({ field, key: stepKey(step) });
    } else if (step.k === "min" && typeof step.n === "number") {
      if (stringy(kind)) node.minLength = Math.max(Number(node.minLength ?? 0), step.n);
      else if (numbery(kind)) node.minimum = Math.max(Number(node.minimum ?? -Infinity), step.n);
      else unchecked.push({ field, key: stepKey(step) });
    } else if (step.k === "min" || step.k === "rule") {
      unchecked.push({ field, key: stepKey(step) });
    }
  }
  return libs;
}

function stepKey(step: Rule | StandardRule): string {
  if (isStandard(step)) return `standard:${step["~standard"].vendor ?? "unknown"}`;
  return step.key ?? step.k;
}

function stringy(kind: Kind): boolean {
  return (
    kind.k === "text" ||
    kind.k === "uuid" ||
    kind.k === "time" ||
    (kind.k === "int" && kind.as !== "number") ||
    (kind.k === "numeric" && kind.as === "string")
  );
}

function numbery(kind: Kind): boolean {
  return (
    kind.k === "float" ||
    (kind.k === "int" && kind.as === "number") ||
    (kind.k === "numeric" && kind.as === "number")
  );
}

/**
 * The JSON Schema a Standard Schema rule exposes, ready to sit in `allOf`.
 *
 * `undefined` when it has none, when it throws for this target, or when it
 * points into itself with `$ref`.
 */
function library(step: StandardRule, io: "input" | "output", target: Target): Node | undefined {
  const converter = step["~standard"].jsonSchema;
  if (converter === undefined) return undefined;
  try {
    const found = converter[io]({ target });
    if (typeof found !== "object" || found === null || JSON.stringify(found).includes('"$ref"')) {
      return undefined;
    }
    const { $schema: _drop, ...rest } = found as Node;
    return rest;
  } catch {
    return undefined;
  }
}

/** Adds null, and the Standard Schemas that apply when the value is not null. */
function place(node: Node, nullable: boolean, libs: readonly Node[], target: Target): Node {
  if (libs.length === 0) return nullable ? withNull(node, target) : node;
  const merged: Node = { allOf: [node, ...libs] };
  if (!nullable) return merged;
  const none: Node = target === "openapi-3.0" ? { nullable: true, enum: [null] } : { type: "null" };
  return { anyOf: [none, merged] };
}

/**
 * Lets a node take null, in the way the target writes it.
 *
 * @param node - A schema node
 * @param target - The JSON Schema dialect
 * @returns The node, or a copy that also accepts null
 */
export function withNull(node: Node, target: Target): Node {
  if (node.type === undefined) return node;
  const list = Array.isArray(node.enum) ? [...(node.enum as unknown[]), null] : undefined;
  if (target === "openapi-3.0") {
    return { ...node, nullable: true, ...(list === undefined ? {} : { enum: list }) };
  }
  return { ...node, type: [node.type, "null"], ...(list === undefined ? {} : { enum: list }) };
}
