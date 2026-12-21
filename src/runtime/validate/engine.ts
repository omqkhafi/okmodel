/**
 * Validation engine.
 *
 * A rule from `v` carries it, so an app that declares a rule has it from its
 * first import, and an app that declares none never loads it. Nothing here
 * runs for a table without a rule.
 *
 * A call reads a plan: the rules of one table, one operation, and one
 * pick/omit selection, compiled on first use and kept. The plan runs without
 * a promise. A call returns a promise only when a rule on its path does, so
 * the Standard Schema surface can answer synchronously once this module is
 * loaded. The synchronous and the asynchronous path run the same steps in the
 * same order and report the same issues.
 */

import { placedFrom } from "../place.js";
import { OkmError, throwNamed, type ValidationIssue } from "../../contracts/error.js";
import type { ColumnModel, TableModel, ValidationModel } from "../../dialects/pg/model.js";
import { isOperator } from "../../dialects/pg/operators.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import { primaryKeyReason } from "../../dialects/pg/misuse.js";
import { kindsFor, type Held, type Kind } from "./kinds.js";
import { validationGate } from "./places.js";
import { isStandard, isTransform, stepsOf, type Rule, type StandardRule } from "./steps.js";
import { convert, INTEGER_RANGE, INTEGER_TEXT, wireIssue } from "./wire.js";

const BRAND = Symbol("okmodel.validated");

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Op = "insert" | "update";

/** A value now, or a promise of it. */
type Maybe<T> = T | PromiseLike<T>;

/**
 * What a call is for.
 *
 * `write` is the check before a write: the core write path refuses a guarded
 * key. `valid` and `check` are the standalone calls: they throw OKM1120 and
 * OKM1190 for a key. `standard` is the Standard Schema call: a key, a type,
 * and a shape come back as issues and nothing throws for them.
 */
type Mode = "write" | "valid" | "check" | "standard";

/**
 * One table, one operation, and the part of it a call checks.
 *
 * `pick` and `omit` narrow the fields. `strip` drops an unknown key on the
 * Standard Schema path instead of reporting it. The object is the cache key:
 * a validator makes one and reuses it.
 */
export type Spec = {
  readonly model: TableModel;
  readonly source: AnyTable;
  /** The effective columns: what `schema()` built, not what the table declared. */
  readonly held: Held;
  /** Tenant key field names. */
  readonly tenant: readonly string[];
  readonly op: Op;
  readonly pick?: readonly string[] | undefined;
  readonly omit?: readonly string[] | undefined;
  readonly strip?: boolean | undefined;
};

/**
 * One step of a rule list, ready to run.
 *
 * Takes the value so far, the value as sent (Standard Schema calls only), and
 * the list issues go to. Returns the value the next step sees.
 */
type Check = (value: unknown, sent: unknown, issues: ValidationIssue[]) => Maybe<unknown>;

/** What a column's type alone says about a value, read once. */
type Derived = {
  readonly max?: number;
  readonly list?: readonly string[];
  readonly range?: readonly [bigint, bigint];
  readonly num?: {
    readonly float: boolean;
    readonly precision?: number;
    readonly scale?: number;
  };
  readonly uuid: boolean;
  readonly json: boolean;
};

/** One writable column of a plan. */
type Col = {
  readonly field: string;
  readonly kind: Kind | undefined;
  readonly picked: boolean;
  readonly required: boolean;
  readonly notNull: boolean;
  readonly derived: Derived | undefined;
  readonly transforms: readonly ("trim" | "lower")[];
  readonly checks: readonly Check[];
};

type Plan = {
  readonly model: TableModel;
  readonly op: Op;
  readonly tenant: readonly string[];
  readonly strip: boolean;
  readonly cols: readonly Col[];
  readonly rowChecks: readonly Check[];
  readonly byField: ReadonlyMap<string, ColumnModel>;
  /** The fields a pick/omit leaves in. `undefined` when it leaves them all. */
  readonly chosen: ReadonlySet<string> | undefined;
};

type One = {
  readonly row: Record<string, unknown>;
  readonly issues: ValidationIssue[];
};

/** Plans by spec object: the hit a validator makes on every call. */
const bySpec = new WeakMap<Spec, Plan>();
/** Plans by table and shape: shared by every validator of the same table. */
const byTable = new WeakMap<TableModel, Map<string, Plan>>();

/**
 * Validates a write input and returns the transformed rows.
 *
 * Branded values are copied and not checked again. The copy stays mutable so
 * insert can fill a client default. It returns a promise only when a rule
 * does, and it throws for what a promise would reject with.
 *
 * @param model - Table model. `validate.source` is the table whose rules are read
 * @param op - Insert or update
 * @param input - One row, a list, or an update target
 * @param tenancy - The schema's tenancy option, or `undefined`
 * @returns The input with transforms applied, or a promise of it
 */
export function prepare(
  model: TableModel,
  op: Op,
  input: unknown,
  tenancy: unknown,
): Maybe<unknown> {
  const plan = writePlan(model, op, tenancy);
  if (op === "update") return finishUpdate(plan, input);
  return finish(plan, "write", input, false);
}

/** The plan a write reads, by table. A table belongs to one schema, so its tenancy is fixed. */
const writePlans = new WeakMap<TableModel, { insert?: Plan; update?: Plan }>();

function writePlan(model: TableModel, op: Op, tenancy: unknown): Plan {
  let held = writePlans.get(model);
  if (held === undefined) {
    held = {};
    writePlans.set(model, held);
  }
  let plan = held[op];
  if (plan === undefined) {
    const { source, held: columns } = model.validate as {
      readonly source: AnyTable;
      readonly held: Held;
    };
    plan = shared({ model, source, held: columns, tenant: tenantKeys(tenancy), op });
    held[op] = plan;
  }
  return plan;
}

/**
 * Tenant key field names of a schema.
 *
 * @param tenancy - The schema's tenancy option
 * @returns The key fields, or none without tenancy
 */
export function tenantKeys(tenancy: unknown): readonly string[] {
  const found = tenancy as { readonly key: string; readonly keys?: readonly string[] } | undefined;
  if (found === undefined) return none;
  if (found.keys !== undefined && found.keys.length > 0) return found.keys;
  return [found.key];
}

const none: readonly string[] = [];

/**
 * Standalone `validate`, `check`, or the Standard Schema call.
 *
 * `valid` returns a frozen branded value or throws OKM1200. `check` returns
 * the issues and does not throw for a failed check. `standard` returns
 * `{ value }` or `{ issues }`: an unknown key, a guarded field, and a wrong
 * type are issues there, and only a failure that is not a check throws.
 * The result is a promise only when a rule on the path returns one.
 *
 * @param spec - The table, the operation, and the selected fields
 * @param body - One row, a list (not on `standard`), or an update patch
 * @param mode - Throw, return issues, or return a Standard Schema result
 * @returns The branded value, the issues, or the result, or a promise of it
 */
export function stand(
  spec: Spec,
  body: unknown,
  mode: "valid" | "check" | "standard",
): Maybe<unknown> {
  const plan = bySpec.get(spec) ?? remember(spec);
  if (mode === "standard") return standard(plan, body);
  if (mode === "check") return issuesOf(plan, body);
  return finish(plan, mode, body, true);
}

/** What reading one path value gives: the value as the column holds it, or the issue key. */
export type PathRead = { readonly value: unknown } | { readonly issue: string };

/**
 * Builds the reader of one column's value from a route path.
 *
 * A path value is always text. Digit text becomes a number for an `integer` or
 * `smallint` column and for a `bigint` column that reads as a number, and a
 * `bigint` for one that reads as a bigint. Every other kind keeps the text. The
 * wire check and the derived checks are the ones a body field gets, so a bad
 * uuid is `uuid` and a text for a number is `type`.
 *
 * @param model - Table model
 * @param source - The table as declared
 * @param held - The effective columns
 * @param field - The column's field name
 * @returns A function from the text to the value or the issue key
 */
export function pathReader(
  model: TableModel,
  source: AnyTable,
  held: Held,
  field: string,
): (text: unknown) => PathRead {
  const column = model.columns.find((item) => item.field === field);
  const kind = kindsFor(model, held).get(field);
  const derived =
    column === undefined || kind?.k === "array"
      ? undefined
      : derive(column, validationGate(source, held));
  return (text) => {
    if (typeof text !== "string") return { issue: "type" };
    const wire: unknown =
      kind?.k === "int" && kind.as === "number" && INTEGER_TEXT.test(text) ? Number(text) : text;
    const wrong = kind === undefined ? undefined : wireIssue(kind, wire);
    if (wrong !== undefined) return { issue: wrong };
    if (derived !== undefined) {
      const found: ValidationIssue[] = [];
      derivedInto(derived, field, wire, found);
      if (found[0] !== undefined) return { issue: found[0].message };
    }
    return { value: kind === undefined ? wire : convert(kind, wire) };
  };
}

function remember(spec: Spec): Plan {
  const plan = shared(spec);
  bySpec.set(spec, plan);
  return plan;
}

function shared(spec: Spec): Plan {
  let plans = byTable.get(spec.model);
  if (plans === undefined) {
    plans = new Map();
    byTable.set(spec.model, plans);
  }
  const key = `${spec.op}|${spec.strip === true ? 1 : 0}|${spec.tenant.join(",")}|${spec.pick?.join(",") ?? "*"}|${spec.omit?.join(",") ?? "-"}`;
  let plan = plans.get(key);
  if (plan === undefined) {
    plan = compile(spec);
    plans.set(key, plan);
  }
  return plan;
}

export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

/** Applies `next` to a value or to the promise of one. */
export function after<T, U>(value: Maybe<T>, next: (value: T) => U): Maybe<U> {
  return isThenable(value) ? (value as PromiseLike<T>).then(next) : next(value as T);
}

/** Runs `visit` for each index, going on in a promise only when a visit returns one. */
function sweep(count: number, visit: (index: number) => Maybe<void>, from = 0): Maybe<void> {
  for (let index = from; index < count; index += 1) {
    const out = visit(index);
    if (isThenable(out)) {
      const next = index + 1;
      return out.then(() => sweep(count, visit, next));
    }
  }
  return undefined;
}

/** Runs the checks of one list from `from`, in order. */
function runChecks(
  checks: readonly Check[],
  from: number,
  value: unknown,
  sent: unknown,
  issues: ValidationIssue[],
): Maybe<unknown> {
  let current = value;
  for (let index = from; index < checks.length; index += 1) {
    const out = (checks[index] as Check)(current, sent, issues);
    if (isThenable(out)) {
      const next = index + 1;
      return out.then((settled) => runChecks(checks, next, settled, sent, issues));
    }
    current = out;
  }
  return current;
}

// ---- plan ----

function compile(spec: Spec): Plan {
  const { model, source, op } = spec;
  const stored = validationGate(source, spec.held);
  const kinds = kindsFor(model, spec.held);
  const chosen =
    spec.pick === undefined && spec.omit === undefined
      ? undefined
      : new Set(
          model.columns
            .map((column) => column.field)
            .filter((field) => selected(field, spec.pick, spec.omit)),
        );
  const cols: Col[] = [];
  for (const column of model.columns) {
    if (!column.writable || (op === "update" && column.guardUpdate && column.move !== true)) {
      continue;
    }
    const field = column.field;
    const picked = chosen === undefined || chosen.has(field);
    const steps = stepsOf(stored.fields[field], op);
    cols.push({
      field,
      kind: kinds.get(field),
      picked,
      required: op === "insert" && picked && stored.required.includes(field),
      notNull: stored.notNull.includes(field),
      derived: derive(column, stored),
      transforms: steps.flatMap((step) =>
        isTransform(step) ? [step.k === "trim" ? ("trim" as const) : ("lower" as const)] : [],
      ),
      checks: steps.flatMap((step) => (isTransform(step) ? [] : checkOf(step, field))),
    });
  }
  return {
    model,
    op,
    tenant: spec.tenant,
    strip: spec.strip === true,
    cols,
    rowChecks: stepsOf(stored.row, op).flatMap((step) =>
      isTransform(step) ? [] : checkOf(step, undefined),
    ),
    byField: new Map(model.columns.map((column) => [column.field, column])),
    chosen,
  };
}

/** One rule as a check. A rule the engine does not read yields none. */
function checkOf(step: Rule | StandardRule, field: string | undefined): Check[] {
  if (isStandard(step)) {
    const standardSchema = step["~standard"];
    return [
      (value, _sent, issues) => {
        const result = standardSchema.validate(value);
        return isThenable(result)
          ? result.then((found) => absorb(found, value, field, issues))
          : absorb(result, value, field, issues);
      },
    ];
  }
  if (step.k === "email" && typeof step.key === "string") {
    const key = step.key;
    return [
      (value, sent, issues) => {
        const mail = sent === undefined ? value : sent;
        if (typeof mail !== "string" || !EMAIL.test(mail)) issues.push(fieldIssue(field, key));
        return value;
      },
    ];
  }
  if (step.k === "min" && typeof step.n === "number" && typeof step.key === "string") {
    const { n, key } = { n: step.n, key: step.key };
    return [
      (value, _sent, issues) => {
        const ok =
          typeof value === "string"
            ? textLength(value) >= n
            : typeof value === "number" && value >= n;
        if (!ok) issues.push(fieldIssue(field, key));
        return value;
      },
    ];
  }
  if (
    step.k === "rule" &&
    typeof step.fn === "function" &&
    typeof step.path === "string" &&
    typeof step.key === "string"
  ) {
    const { fn, path, key } = { fn: step.fn, path: step.path, key: step.key };
    return [
      (value, _sent, issues) => {
        if (!fn(value)) issues.push({ path: [path], message: key });
        return value;
      },
    ];
  }
  return [];
}

/** Takes what a Standard Schema returned: its value, or its issues. */
function absorb(
  result: Awaited<ReturnType<StandardRule["~standard"]["validate"]>>,
  value: unknown,
  field: string | undefined,
  issues: ValidationIssue[],
): unknown {
  if (result.issues === undefined) return result.value;
  for (const issue of result.issues) {
    issues.push({ path: issuePath(field, issue.path), message: issue.message });
  }
  return value;
}

function derive(column: ColumnModel, gate: ValidationModel): Derived | undefined {
  const type = column.dataType.replace(/\[\]/g, "");
  const length = /^(?:varchar|character varying|char|character)\((\d+)\)$/.exec(type);
  const list = gate.pick[column.field];
  const range = INTEGER_RANGE[type];
  const numeric = /^numeric\((\d+)(?:,(\d+))?\)$/.exec(type);
  const isFloat = type === "real" || type === "double precision";
  const isNumeric = type === "numeric" || type.startsWith("numeric(");
  const uuid = type === "uuid";
  const json = type === "json" || type === "jsonb";
  if (
    length === null &&
    list === undefined &&
    range === undefined &&
    !isFloat &&
    !isNumeric &&
    !uuid &&
    !json
  ) {
    return undefined;
  }
  return {
    ...(length === null ? {} : { max: Number(length[1]) }),
    ...(list === undefined ? {} : { list }),
    ...(range === undefined ? {} : { range }),
    ...(isFloat || isNumeric
      ? {
          num: {
            float: isFloat,
            ...(numeric === null
              ? {}
              : {
                  precision: Number(numeric[1]),
                  scale: numeric[2] === undefined ? 0 : Number(numeric[2]),
                }),
          },
        }
      : {}),
    uuid,
    json,
  };
}

function derivedInto(
  derived: Derived,
  field: string,
  value: unknown,
  issues: ValidationIssue[],
): void {
  if (derived.max !== undefined && typeof value === "string" && textLength(value) > derived.max) {
    issues.push({ path: [field], message: "too_long" });
  }
  if (derived.list !== undefined && (typeof value !== "string" || !derived.list.includes(value))) {
    issues.push({ path: [field], message: "picklist" });
  }
  if (derived.range !== undefined && !integerInRange(value, derived.range[0], derived.range[1])) {
    issues.push({ path: [field], message: "integer_range" });
  }
  if (derived.num !== undefined && !precisionOk(derived.num, value)) {
    issues.push({ path: [field], message: "precision" });
  }
  if (derived.uuid && (typeof value !== "string" || !UUID.test(value))) {
    issues.push({ path: [field], message: "uuid" });
  }
  if (derived.json && !jsonOk(value)) issues.push({ path: [field], message: "json" });
}

// ---- running a plan ----

function standard(plan: Plan, body: unknown): Maybe<unknown> {
  if (!isRecord(body)) return { issues: [{ path: [], message: "type" }] };
  return after(oneValue(plan, "standard", body, true), (one) =>
    one.issues.length > 0 ? { issues: one.issues } : { value: one.row },
  );
}

function finishUpdate(plan: Plan, input: unknown): Maybe<unknown> {
  if (Array.isArray(input)) {
    const items: unknown[] = [];
    const issues: ValidationIssue[] = [];
    const list = input as readonly unknown[];
    return after(
      sweep(list.length, (index) => {
        const item = list[index];
        if (!isRecord(item)) failShape("update expects { where, set } or a list of rows.");
        return after(oneValue(plan, "write", item.set, false), (set) => {
          pushIndexed(issues, index, set.issues);
          items.push({ ...item, set: set.row });
        });
      }),
      () => {
        if (issues.length > 0) throwIssues(issues);
        return items;
      },
    );
  }
  if (!isRecord(input) || !isRecord(input.set)) return input;
  return after(oneValue(plan, "write", input.set, false), (set) => {
    if (set.issues.length > 0) throwIssues(set.issues);
    return { ...input, set: set.row };
  });
}

function finish(plan: Plan, mode: Mode, input: unknown, seal: boolean): Maybe<unknown> {
  if (Array.isArray(input)) {
    const rows: Record<string, unknown>[] = [];
    const issues: ValidationIssue[] = [];
    const list = input as readonly unknown[];
    return after(
      sweep(list.length, (index) =>
        after(oneValue(plan, mode, list[index], seal), (one) => {
          pushIndexed(issues, index, one.issues);
          rows.push(one.row);
        }),
      ),
      () => {
        if (issues.length > 0) throwIssues(issues);
        return seal ? Object.freeze(rows) : rows;
      },
    );
  }
  return after(oneValue(plan, mode, input, seal), (one) => {
    if (one.issues.length > 0) throwIssues(one.issues);
    return one.row;
  });
}

function issuesOf(plan: Plan, input: unknown): Maybe<readonly ValidationIssue[]> {
  if (Array.isArray(input)) {
    const issues: ValidationIssue[] = [];
    const list = input as readonly unknown[];
    return after(
      sweep(list.length, (index) =>
        after(oneValue(plan, "check", list[index], false), (one) => {
          pushIndexed(issues, index, one.issues);
        }),
      ),
      () => issues,
    );
  }
  return after(oneValue(plan, "check", input, false), (one) => one.issues);
}

function pushIndexed(
  issues: ValidationIssue[],
  index: number,
  found: readonly ValidationIssue[],
): void {
  for (const issue of found) issues.push({ path: [index, ...issue.path], message: issue.message });
}

function oneValue(plan: Plan, mode: Mode, input: unknown, seal: boolean): Maybe<One> {
  const { model, chosen } = plan;
  if (!isRecord(input)) failShape("insert expects an object or a list of objects.");
  if (isBranded(input, model)) {
    const row = copyRow(input);
    keep(row, chosen);
    return { row: seal ? sealRow(row, model) : row, issues: [] };
  }
  const issues: ValidationIssue[] = [];
  const row = acceptKeys(plan, mode, input, issues);
  keep(row, chosen);
  return columns(plan, 0, row, issues, mode === "standard", seal);
}

function columns(
  plan: Plan,
  from: number,
  row: Record<string, unknown>,
  issues: ValidationIssue[],
  wire: boolean,
  seal: boolean,
): Maybe<One> {
  const cols = plan.cols;
  for (let index = from; index < cols.length; index += 1) {
    const out = visit(cols[index] as Col, row, issues, wire);
    if (isThenable(out)) {
      const next = index + 1;
      return out.then(() => columns(plan, next, row, issues, wire, seal));
    }
  }
  const sealed = (): One =>
    seal && issues.length === 0 ? { row: sealRow(row, plan.model), issues } : { row, issues };
  if (plan.rowChecks.length === 0) return sealed();
  const out = runChecks(plan.rowChecks, 0, row, undefined, issues);
  return isThenable(out) ? out.then(sealed) : sealed();
}

function visit(
  col: Col,
  row: Record<string, unknown>,
  issues: ValidationIssue[],
  wire: boolean,
): Maybe<void> {
  const field = col.field;
  if (!Object.hasOwn(row, field)) {
    if (col.required) issues.push({ path: [field], message: "required" });
    return undefined;
  }
  if (!col.picked) return undefined;
  let value = row[field];
  if (isOperator(value)) return undefined;
  if (value === null) {
    if (col.notNull) issues.push({ path: [field], message: "required" });
    return undefined;
  }
  const kind = col.kind;
  if (wire && kind !== undefined) {
    const wrong = wireIssue(kind, value);
    if (wrong !== undefined) {
      issues.push({ path: [field], message: wrong });
      return undefined;
    }
  }
  // The schema states these checks about the body as sent, so on the Standard
  // Schema path they run before a transform can change the value.
  const sent = value;
  const before = issues.length;
  const derived = col.derived;
  if (wire && derived !== undefined && kind?.k !== "array")
    derivedInto(derived, field, sent, issues);
  for (const transform of col.transforms) value = transformValue(transform, value);
  if (!wire && derived !== undefined) derivedInto(derived, field, value, issues);
  if (col.checks.length === 0) return land(col, row, value, wire, issues, before);
  const out = runChecks(col.checks, 0, value, wire ? sent : undefined, issues);
  if (isThenable(out)) return out.then((settled) => land(col, row, settled, wire, issues, before));
  return land(col, row, out, wire, issues, before);
}

/** Stores a column's final value. A Standard Schema call that found no issue also reads the wire form. */
function land(
  col: Col,
  row: Record<string, unknown>,
  value: unknown,
  wire: boolean,
  issues: readonly ValidationIssue[],
  before: number,
): undefined {
  row[col.field] =
    wire && col.kind !== undefined && issues.length === before ? convert(col.kind, value) : value;
  return undefined;
}

/**
 * Copies the keys of a body this call may set.
 *
 * `write` keeps a guarded key for the core write path to refuse. `valid` and
 * `check` throw for an unknown or guarded key. `standard` records an issue
 * for each, or drops an unknown key when the schema strips.
 */
function acceptKeys(
  plan: Plan,
  mode: Mode,
  input: Record<string, unknown>,
  issues: ValidationIssue[],
): Record<string, unknown> {
  const { model, op } = plan;
  const row: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    const column = plan.byField.get(key);
    if (column === undefined || (mode === "standard" && plan.chosen?.has(key) === false)) {
      if (mode === "standard") {
        if (!plan.strip) issues.push({ path: [key], message: "unknown_key" });
        continue;
      }
      refuseUnknown(model, key, plan.tenant);
    }
    const blocked =
      (op === "update" && column.guardUpdate && column.move !== true) || !column.writable;
    if (blocked) {
      if (mode === "standard") {
        issues.push({ path: [key], message: blockedKey(plan, column) });
        continue;
      }
      if (mode !== "write") refuse(model.name, key, blockedReason(op, model, column));
      if (input[key] !== undefined) row[key] = input[key];
      continue;
    }
    if (input[key] !== undefined) row[key] = input[key];
  }
  return row;
}

function blockedReason(op: Op, model: TableModel, column: ColumnModel): string {
  if (op === "update" && column.guardUpdate) return primaryKeyReason(model, column);
  return column.guarded ? "is guarded" : "cannot be written";
}

/**
 * The issue key for a field this call cannot set.
 *
 * `tenant_key` is the tenant column, which the scope sets. `primary_key` is a
 * key an update cannot change. `guarded` is a guarded column. `not_writable`
 * is a generated column or one the table leaves out of writes.
 */
function blockedKey(plan: Plan, column: ColumnModel): string {
  if (plan.tenant.includes(column.field)) return "tenant_key";
  if (plan.op === "update" && column.guardUpdate) return "primary_key";
  return column.guarded ? "guarded" : "not_writable";
}

/**
 * Same OKM1120 as the core write path (B-39 / D291). Validation does not
 * pass unknown keys through; the check lives here when validation runs.
 *
 * @param model - Table being written
 * @param key - Caller key
 */
function refuseUnknown(model: TableModel, key: string, keys: readonly string[]): never {
  const names: string[] = [];
  const shown: string[] = [];
  for (const column of model.columns) {
    names.push(column.field);
    if (!keys.includes(column.field)) shown.push(column.field);
  }
  // Same order as the core write path (`table.names` is sorted).
  names.sort();
  shown.sort();
  const accepted = shown.length === 0 ? "(none)" : shown.join(", ");
  throwNamed(
    "OKM1120",
    key,
    names,
    `Field ${key} is not on ${model.name}. Accepted names: ${accepted}.`,
    `Name a field of ${model.name}.`,
  );
}

function refuse(table: string, field: string, reason: string): never {
  throw new OkmError("OKM1190", `Field ${table}.${field} ${reason}. Input cannot set it.`, {
    kind: "invalid",
    fix: { summary: "Remove the guarded field. Input cannot set it." },
  });
}

function keep(row: Record<string, unknown>, chosen: ReadonlySet<string> | undefined): void {
  if (chosen === undefined) return;
  for (const key of Object.keys(row)) {
    if (!chosen.has(key)) delete row[key];
  }
}

function selected(
  field: string,
  pick: readonly string[] | undefined,
  omit: readonly string[] | undefined,
): boolean {
  if (pick !== undefined && !pick.includes(field)) return false;
  if (omit !== undefined && omit.includes(field)) return false;
  return true;
}

function fieldIssue(field: string | undefined, message: string): ValidationIssue {
  return { path: field === undefined ? [] : [field], message };
}

function textLength(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length;) {
    const code = value.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

function integerInRange(value: unknown, low: bigint, high: bigint): boolean {
  const parsed = integerValue(value);
  if (parsed === undefined) return false;
  return parsed >= low && parsed <= high;
}

function integerValue(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && INTEGER_TEXT.test(value)) {
    try {
      return BigInt(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function precisionOk(num: NonNullable<Derived["num"]>, value: unknown): boolean {
  if (num.float) return typeof value === "number" && Number.isFinite(value);
  const text =
    typeof value === "number"
      ? Number.isFinite(value)
        ? String(value)
        : ""
      : typeof value === "string"
        ? value
        : "";
  const plain = plainDecimal(text);
  if (plain === undefined) return false;
  if (num.precision === undefined || num.scale === undefined) return true;
  const { precision, scale } = num;
  const [whole, fraction = ""] = plain.replace(/^-/, "").split(".");
  const digits = `${whole === "0" ? "" : whole}${fraction}`.replace(/^0+/, "");
  return (
    fraction.length <= scale &&
    (whole ?? "").replace(/^0+/, "").length <= precision - scale &&
    digits.length <= precision
  );
}

function plainDecimal(text: string): string | undefined {
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return undefined;
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return undefined;
  const whole = match[2] ?? "0";
  const fraction = match[3] ?? "";
  const exp = match[4] === undefined ? 0 : Number(match[4]);
  if (!Number.isSafeInteger(exp)) return undefined;
  const digits = `${whole}${fraction}`;
  const point = whole.length + exp;
  let plain: string;
  if (point >= digits.length) plain = digits + "0".repeat(point - digits.length);
  else if (point > 0) plain = `${digits.slice(0, point)}.${digits.slice(point)}`;
  else plain = `0.${"0".repeat(-point)}${digits}`;
  return `${match[1] ?? ""}${plain}`;
}

function jsonOk(value: unknown): boolean {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}

function transformValue(rule: "trim" | "lower", value: unknown): unknown {
  if (typeof value !== "string") return value;
  return rule === "trim" ? value.trim() : value.toLowerCase();
}

function issuePath(
  field: string | undefined,
  path: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined,
): readonly (string | number)[] {
  const segments: (string | number)[] = [];
  if (field !== undefined) segments.push(field);
  if (path === undefined) return segments;
  for (const part of path) {
    const key = typeof part === "object" && part !== null && "key" in part ? part.key : part;
    if (typeof key === "string" || typeof key === "number") segments.push(key);
  }
  return segments;
}

function copyRow(value: object): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const key of Object.keys(value)) row[key] = (value as Record<string, unknown>)[key];
  return row;
}

function sealRow(row: Record<string, unknown>, model: TableModel): Record<string, unknown> {
  Object.defineProperty(row, BRAND, { value: model });
  return Object.freeze(row);
}

function isBranded(value: object, model: TableModel): boolean {
  if (!Object.hasOwn(value, BRAND)) return false;
  const brand = (value as Record<symbol, unknown>)[BRAND];
  return brand === model || brand === placedFrom.get(model);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failShape(message: string): never {
  throw new OkmError("OKM1121", message, { kind: "invalid" });
}

/**
 * OKM1200 text: the first issue's field and reason key (QA-L12).
 *
 * `issues` carries every failure. The message names only the first, so a log
 * line says what failed without reading the array.
 *
 * @param first - First issue, when there is one
 * @returns `Validation failed: <path> <key>`, or the bare phrase with no issue
 */
function failedMessage(first: ValidationIssue | undefined): string {
  if (first === undefined) return "Validation failed.";
  const field = first.path.length === 0 ? "$row" : first.path.join(".");
  return `Validation failed: ${field} ${first.message}`;
}

export function throwIssues(issues: readonly ValidationIssue[]): never {
  const columns: string[] = [];
  for (const issue of issues) {
    const field = [...issue.path].reverse().find((part) => typeof part === "string");
    if (typeof field === "string" && !columns.includes(field)) columns.push(field);
  }
  throw new OkmError("OKM1200", failedMessage(issues[0]), {
    kind: "invalid",
    ...(columns.length > 0 ? { columns } : {}),
    issues,
    fix: {
      summary: "Fix the fields named in issues. Each issue message is a key.",
    },
  });
}
