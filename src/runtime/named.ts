/**
 * Which typed calls may run as named statements on Bun.sql.
 *
 * The value `named()` carries these functions, so the core never imports this
 * module. The default mode never loads it. A call gets a hint only when its plan cannot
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
import { OkmError } from "../contracts/error.js";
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
export function statements(pool: unknown): Promise<StatementsReport> {
  return (
    bare(pool as DriverPool) as unknown as Record<symbol, { report(): Promise<StatementsReport> }>
  )[Symbol.for("okm.statements")]!.report();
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

const TYPES_BY_LENGTH = [...PARAM_TYPES].sort((a, b) => b.length - a.length);
const ACCEPTED_TYPES = PARAM_TYPES.join(", ");

/**
 * The named hint for `countOnly`, or OKM1120 before a statement is sent.
 *
 * The list is the declaration. A cast on `$n` has to be that type, a missing
 * cast takes it, and `json` or `jsonb` is sent as `$n::text::<type>` so a
 * string is stored once. A list whose length is not the fragment's parameter
 * count, or a type outside {@link PARAM_TYPES}, is OKM1120. Extra bound
 * parameters, such as a tenant predicate, stay unnamed (`shape`). No
 * parameters stay unnamed (`no-parameters`).
 *
 * `decision:a-raw-fragment-can-opt-into-named-statements`
 *
 * @param text - The statement the pool will send
 * @param types - Declared parameter types, in `$1` order
 * @param declared - How many parameters the fragment bound
 * @param bound - How many parameters the call will send, including a tenant predicate
 * @param write - The statement changes data
 * @returns The hint the adapter routes
 */
export function countHint(
  text: string,
  types: unknown,
  declared: number,
  bound: number,
  write: boolean,
): NamedHint {
  if (!Array.isArray(types)) {
    refuseCount(
      "countOnly takes a list of parameter types.",
      `Pass countOnly(["uuid", "bigint"]). Accepted types: ${ACCEPTED_TYPES}.`,
    );
  }
  if (types.length !== declared) {
    refuseCount(
      `countOnly lists ${String(types.length)} types and the fragment has ${String(declared)} parameters.`,
      `Pass ${String(declared)} types, one per parameter, in order. Accepted types: ${ACCEPTED_TYPES}.`,
    );
  }
  for (let index = 0; index < types.length; index += 1) {
    const type: unknown = types[index];
    const place = `$${String(index + 1)}`;
    if (typeof type !== "string" || !PARAM_TYPES.includes(type)) {
      refuseCount(
        `countOnly does not accept ${shownType(type)} as a parameter type.`,
        `Use one of: ${ACCEPTED_TYPES}.`,
      );
    }
    for (const cast of castsOf(text, index + 1)) {
      if (cast === type) continue;
      if (!PARAM_TYPES.includes(cast)) {
        refuseCount(
          `Parameter ${place} is cast to ${cast}, which is not a parameter type.`,
          `Cast ${place} as ${type}. Accepted types: ${ACCEPTED_TYPES}.`,
        );
      }
      refuseCount(
        `Parameter ${place} is declared ${type} and the statement casts it to ${cast}.`,
        `Cast ${place} as ${type}, or declare ${cast}. Accepted types: ${ACCEPTED_TYPES}.`,
      );
    }
  }
  if (bound !== declared) return because("shape");
  if (declared === 0) return because("no-parameters");
  return { text: namedText(text, types as readonly string[]), count: true, write };
}

/** Casts written on `$n`, in order. A parameter with none takes its declared type. */
function castsOf(text: string, index: number): readonly string[] {
  const pattern = new RegExp(`\\$${String(index)}(?!\\d)\\s*::\\s*`, "g");
  const found: string[] = [];
  for (const match of text.matchAll(pattern)) {
    found.push(typeAt(text, (match.index ?? 0) + match[0].length));
  }
  return found;
}

/** The accepted type at `at`, or the token that was written when it is not one. */
function typeAt(text: string, at: number): string {
  const rest = text.slice(at);
  for (const type of TYPES_BY_LENGTH) {
    if (rest.startsWith(type) && boundary(rest, type.length)) return type;
  }
  return /^[A-Za-z_][\w]*(?:\s+[A-Za-z_][\w]*)?(?:\[\])?/.exec(rest)?.[0] ?? "unknown";
}

/** Whether the character at `at` ends a type name. `[` keeps `uuid[]` one token. */
function boundary(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  if (Number.isNaN(code)) return true;
  if (code === 91) return false;
  return !(
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

/**
 * The text the named client sends.
 *
 * A parameter with no cast gains its declared type. `json` and `jsonb` are
 * `$n::text::<type>`, including a cast the fragment already wrote.
 *
 * @param text - The statement
 * @param types - Declared types that already matched the casts
 * @returns The statement with those casts
 */
function namedText(text: string, types: readonly string[]): string {
  let out = text;
  for (let index = types.length; index >= 1; index -= 1) {
    const type = types[index - 1];
    if (type === undefined) continue;
    const place = `$${String(index)}`;
    const bare = new RegExp(`\\$${String(index)}(?!\\d)`, "g");
    if (type === "json" || type === "jsonb") {
      if (castsOf(out, index).length === 0) {
        out = out.replaceAll(bare, `${place}::text::${type}`);
      } else {
        out = out.replaceAll(
          new RegExp(`\\$${String(index)}(?!\\d)\\s*::\\s*${escapeType(type)}(?![\\w[])`, "g"),
          `${place}::text::${type}`,
        );
      }
      continue;
    }
    if (castsOf(out, index).length === 0) out = out.replaceAll(bare, `${place}::${type}`);
  }
  return out;
}

function escapeType(type: string): string {
  return type.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function shownType(type: unknown): string {
  return typeof type === "string" ? JSON.stringify(type) : "that value";
}

function refuseCount(message: string, fix: string): never {
  throw new OkmError("OKM1120", `${message} Accepted types: ${ACCEPTED_TYPES}.`, {
    fix: { summary: fix },
  });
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
