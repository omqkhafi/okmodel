/**
 * Which typed calls may run as named statements on Bun.sql.
 *
 * Loaded on the first call of a client opened with `prepared: "named"`. The
 * default mode never imports it. A call gets a hint only when its plan cannot
 * change with the data: a key lookup, a one-row insert or upsert, or a write
 * by key. The adapter reads the hint, checks it against the result, and falls
 * back to the unnamed client when anything differs.
 */

import {
  PARAM_TYPES,
  PROVEN_TEXT,
  RESULT_OID,
  type NamedHint,
  type StatementsReport,
} from "../adapters/pg/bunsql-shared.js";
import type { DriverPool, ExecuteOptions } from "../contracts/driver.js";
import type { QuerySchema, TableModel } from "../dialects/pg/model.js";
import { bare } from "./client.js";
import type { Outputs, Plan, ReadCall } from "./plan.js";
import type { PreparedWrite } from "./write.js";

/** A `$n::type` whose type is not one the adapter has proven. */
const OTHER_CAST = new RegExp(
  `\\$\\d+::(?!(?:${[...PARAM_TYPES].sort((a, b) => b.length - a.length).join("|")})(?![\\w\\[]))`,
);
const JSON_CAST = /\$(\d+)::(jsonb?)(?!\w)/g;

const hints = new WeakMap<Plan, NamedHint>();

/**
 * Adds the hint for a read to the call options.
 *
 * @param schema - Connected schema
 * @param call - The read
 * @param plan - Its planned statement
 * @param options - The options the call already has
 * @returns The options with `named` set
 */
export function readOptions(
  schema: QuerySchema,
  call: ReadCall,
  plan: Plan,
  options: ExecuteOptions | undefined,
): ExecuteOptions {
  let hint = hints.get(plan);
  if (hint === undefined) {
    hint = readHint(schema, call, plan);
    hints.set(plan, hint);
  }
  return { ...options, named: hint } as ExecuteOptions;
}

/**
 * Adds the hint for a write to the call options.
 *
 * @param schema - Connected schema
 * @param op - Insert, update, or delete
 * @param table - Table name
 * @param input - The caller's rows or target
 * @param options - The caller's write options
 * @param prepared - The planned write
 * @returns The options with `named` set
 */
export function writeOptions(
  schema: QuerySchema,
  op: "insert" | "update" | "delete",
  table: string,
  input: unknown,
  options: object,
  prepared: PreparedWrite,
): ExecuteOptions {
  const hint = writeHint(schema, op, table, input, options, prepared);
  return { ...prepared.options, named: hint } as ExecuteOptions;
}

/**
 * What the pool's named statements did.
 *
 * @param pool - The pool under the client
 * @returns Counters, or an idle report when the pool does not run named statements
 */
export function statements(pool: DriverPool): Promise<StatementsReport> {
  const found = (
    bare(pool) as unknown as Record<symbol, { report(): Promise<StatementsReport> } | undefined>
  )[Symbol.for("okm.statements")];
  return found === undefined
    ? Promise.resolve({
        mode: "unnamed",
        breaker: "closed",
        routed: { named: 0, unnamed: 0, fallback: 0 },
        unnamedBecause: {},
      })
    : found.report();
}

function readHint(schema: QuerySchema, call: ReadCall, plan: Plan): NamedHint {
  if (call.op !== "one") return because("not-a-key-lookup");
  if (
    call.include !== undefined ||
    call.search !== undefined ||
    call.build !== undefined ||
    call.rel !== undefined ||
    call.after !== undefined ||
    call.tail !== undefined ||
    call.orderBy !== undefined ||
    call.limit !== undefined ||
    call.offset !== undefined ||
    call.computed !== undefined ||
    call.archive !== undefined
  ) {
    return because("shape");
  }
  const model = schema.model[call.table];
  if (model === undefined) return because("shape");
  const unkeyed = keyed(schema, model, call.where);
  if (unkeyed !== undefined) return because(unkeyed);
  if (plan.outputs.includes.length > 0) return because("shape");
  const columns = resultTypes(model, plan.outputs);
  if (typeof columns === "string") return because(columns);
  if (OTHER_CAST.test(plan.text)) return because("parameter-type");
  return { text: plan.text, columns, write: false };
}

function writeHint(
  schema: QuerySchema,
  op: "insert" | "update" | "delete",
  table: string,
  input: unknown,
  options: object,
  prepared: PreparedWrite,
): NamedHint {
  const model = schema.model[table];
  const statement = prepared.statements[0];
  if (model === undefined || statement === undefined || prepared.outputs === undefined) {
    return because("shape");
  }
  if (prepared.statements.length !== 1) return because("several-statements");
  if (
    prepared.follow !== undefined ||
    (prepared.checked !== undefined && prepared.checked !== "expect")
  ) {
    return because("shape");
  }
  const conflict = (options as { onConflict?: unknown }).onConflict;
  if (op === "insert") {
    if (Array.isArray(input) && input.length !== 1) return because("several-rows");
    if (typeof conflict === "object" && conflict !== null && "return" in conflict) {
      return because("shape");
    }
  } else {
    const found = (input as { where?: unknown } | null)?.where;
    const unkeyed = keyed(schema, model, found);
    if (unkeyed !== undefined) return because(unkeyed);
  }
  const columns = resultTypes(model, prepared.outputs);
  if (typeof columns === "string") return because(columns);
  // A json string parameter is encoded twice when the server describes it as json. Describe it as text.
  const text = statement.text.replace(JSON_CAST, "$$$1::text::$2");
  if (OTHER_CAST.test(text)) return because("parameter-type");
  return { text, columns, write: true };
}

/** The reason `where` is not a key lookup, or `undefined` when it is. */
function keyed(schema: QuerySchema, model: TableModel, where: unknown): string | undefined {
  if (typeof where !== "object" || where === null || Array.isArray(where))
    return "not-a-key-lookup";
  const names = Object.keys(where);
  const have = new Set(names);
  for (const name of names) {
    const column = model.columns.find((candidate) => candidate.field === name);
    const value = (where as Record<string, unknown>)[name];
    if (column === undefined || typeof value === "object" || value === undefined) {
      return "not-a-key-lookup";
    }
    if (!PARAM_TYPES.includes(column.dataType) || column.dataType.startsWith("json")) {
      return "parameter-type";
    }
  }
  const tenancy = schema.tenancy;
  if (tenancy !== undefined) {
    for (const field of tenancy.keys !== undefined && tenancy.keys.length > 0
      ? tenancy.keys
      : [tenancy.key]) {
      const column = model.columns.find((candidate) => candidate.field === field);
      if (column === undefined) continue;
      if (!PARAM_TYPES.includes(column.dataType)) return "parameter-type";
      have.add(field);
    }
  }
  return model.uniques.some((list) => list.length > 0 && list.every((field) => have.has(field)))
    ? undefined
    : "not-unique";
}

/** The result OID of each selected column, or the reason one is not proven. */
function resultTypes(model: TableModel, outputs: Outputs): readonly number[] | string {
  const columns: number[] = [];
  for (const out of outputs.fields) {
    const column = model.columns.find((candidate) => candidate.field === out.key);
    const oid = column === undefined ? undefined : RESULT_OID[column.dataType];
    if (oid === undefined || !PROVEN_TEXT.includes(oid)) return "result-type";
    columns[out.at] = oid;
  }
  return columns;
}

function because(reason: string): NamedHint {
  return { because: reason };
}
