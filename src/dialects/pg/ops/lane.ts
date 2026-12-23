/**
 * Typed raw SQL and `explain()` (P103, P104, D268, F7-3).
 *
 * Exported from `okmodel/pg`. An app that does not import them drops this
 * module. The table handle carries the session under `Symbol.for("okm.lane")`.
 * The class form names the statement class explicitly. Its parameters come
 * from the fragment, and the tenant predicate, when it applies, is written
 * outside the fragment. A class-raw write is executed by that same runtime
 * chunk, so a lost reply on one statement outside `tx()` is OKM1402.
 * `countOnly` takes the class's place and returns the row count. The same
 * chunk checks the declared types and, outside `tx()`, hands the adapter a
 * count hint (`decision:a-raw-fragment-can-opt-into-named-statements`). The
 * `raw(db, sql, params)` form runs a statement `okm raw sync` locked. It hands
 * the session to the runtime chunk that binds, runs, and decodes it, so this
 * module holds no codec and no file reader.
 */

import type { CallGuard } from "../../../contracts/calls.js";
import type { DriverPool, ExecuteOptions } from "../../../contracts/driver.js";
import { OkmError, throwNamed } from "../../../contracts/error.js";
import type { ColumnModel, QuerySchema, TableModel } from "../model.js";
import { quoteIdent } from "../quote.js";
import { isFragmentParts, type FragmentPart } from "./fragment.js";
import { isOperator, operatorName, operatorValue } from "../operators.js";
import type { TenantCall, TenancyText } from "../tenancy.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let callScopeModule: Promise<typeof import("../../../contracts/call-scope.js")> | undefined;

/**
 * What `explain()` returns.
 *
 * `plan` is null in production, and `params` is empty there. Outside
 * production, a hidden or sensitive parameter is `[redacted]` in `params`
 * and in `plan`. The statement text keeps `$1`.
 */
export type ExplainResult = {
  /** The statement `explain` describes. */
  readonly text: string;
  /** Bound parameters. Empty in production. Concealed values are `[redacted]`. */
  readonly params: readonly (string | null)[];
  /** `EXPLAIN` lines, or null when the statement was not sent. */
  readonly plan: readonly string[] | null;
};

type PlannedText = {
  readonly text: string;
  readonly params: readonly (string | null)[];
};

type LaneSession = {
  readonly schema: QuerySchema;
  readonly scope?: TenantCall;
  readonly connected: Promise<void>;
  readonly pool: Pick<DriverPool, "execute">;
  readonly timeouts?: { readonly statement?: number };
  /** Set on a pool opened with `named()`. */
  readonly n?: object;
  /** Set inside `tx()`. */
  readonly tx?: object;
  /** Set by `guarded()`. A raw call asks it first. */
  readonly guard?: CallGuard;
  /** Set on a read-only client, which runs no raw text: it could set the role back. */
  readonly readOnly?: { refused(operation: string): OkmError };
  /** From `hatches.trusted`. Throws OKM1703 for a caller that may not use `trusted()`. */
  readonly vetTrusted?: (settings: LaneSession["settings"]) => void;
  /** `db.with()` values as setting name and wire text. Absent on the root client. */
  readonly settings?: readonly (readonly [string, string])[];
  readonly logger?: {
    error?(event: { readonly code: string; readonly summary: string }): void;
  };
};

type Mapped = {
  readonly code: string;
  readonly summary: string;
};

type Lane = {
  readonly session: LaneSession;
  readonly table: string;
  fail(session: LaneSession, error: unknown): Promise<Mapped>;
};

/** What the runtime chunk returns for one class-raw write. The lane decodes `rows`. */
type ClassWriteResult = {
  readonly rows: readonly (readonly (string | null)[])[];
};

/**
 * The runtime chunk behind the lane door.
 *
 * Class raw cannot import it: dialects do not import runtime, and a static
 * import from this module would pull the write runner into the featureless
 * startup graph. The client already stores the door on the lane.
 */
type ClassWriter = {
  runClassWrite(
    session: object,
    table: string,
    text: string,
    params: readonly (string | null)[],
    trust?: string,
  ): Promise<ClassWriteResult>;
  runCount(
    session: object,
    table: string,
    kind: "read" | "write",
    text: string,
    params: readonly (string | null)[],
    types: unknown,
    declared: number,
    trust?: string,
  ): Promise<CountRows>;
  vetRaw(session: object, trust: string): void;
};

/** What the runtime chunk exposes to a typed `raw()` call. */
type RawRunner = {
  readonly runTypedRaw: (
    session: object,
    sql: string,
    params: unknown,
    trust: unknown,
  ) => Promise<readonly unknown[]>;
};

/**
 * Typed raw statements, keyed by the exact SQL literal.
 *
 * Empty here. `okm raw sync` writes `.okm/raw.d.ts`, which adds one entry per
 * `raw(db, "...", [...])` literal with its `params`, `row`, and `kind`. A
 * literal with no entry does not type-check.
 */
// oxlint-disable-next-line typescript/no-empty-object-type, no-unused-vars
export interface RawStatements {}

/** The message a literal with no `RawStatements` entry shows. */
type NeedsRawSync =
  "No typed entry for this SQL. Run `okm raw sync` and commit .okm/raw.lock.json and .okm/raw.d.ts. The SQL must be one string literal.";

const LANE = Symbol.for("okm.lane");
const TRUSTED = Symbol.for("okm.trusted");
const COUNT = Symbol.for("okm.countOnly");
const READ = "read";
const WRITE = "write";
const BLOCKED = new Set(["__proto__", "constructor", "toString", "hasOwnProperty"]);

/**
 * Parameter types `countOnly` accepts.
 *
 * A string outside this union does not compile. The runtime repeats the check
 * and refuses a cast or a length that the types cannot see. The words are the
 * parameter types the named-statement proof already allows.
 */
type CountParam =
  | "text"
  | "uuid"
  | "bigint"
  | "smallint"
  | "json"
  | "jsonb"
  | "date"
  | "timestamptz"
  | "timestamp"
  | "integer"
  | "boolean"
  | "numeric"
  | "real"
  | "double precision"
  | "bytea";

/**
 * The parameter list `countOnly` returns.
 *
 * Pass it to `raw` where a result class would go. A class beside it does not
 * compile, and at run time it is OKM1120.
 */
export type CountOnly = { readonly [COUNT]: unknown };

/**
 * The row count from a `countOnly` call.
 *
 * `length` is how many rows came back. No cell is read, so there is nothing
 * to index.
 */
export type CountRows = {
  /** How many rows the statement returned. */
  readonly length: number;
};

/**
 * Declares the parameter types of one raw fragment.
 *
 * The list replaces the result class. `raw` returns the row count and does
 * not read a cell. Each type is a parameter, in order: `text`, `uuid`,
 * `bigint`, `smallint`, `json`, `jsonb`, `date`, `timestamptz`, `timestamp`,
 * `integer`, `boolean`, `numeric`, `real`, `double precision`, or `bytea`.
 * A cast on that parameter has to be the same type. A parameter with no cast
 * takes the type named here.
 *
 * @param types - One type per fragment parameter, in `$1` order
 * @returns The value `raw` accepts in place of a result class
 */
export function countOnly<const T extends readonly CountParam[]>(types: T): CountOnly {
  return { [COUNT]: [...types] };
}

/**
 * Runs one locked raw statement.
 *
 * `sql` is a string literal that `okm raw sync` described. Its entry in
 * `.okm/raw.d.ts` types `params` and each row. Parameters are encoded and
 * columns are decoded with the codecs the typed API uses for that Postgres
 * type, and a type with no codec stays the driver's text. A `"write"`
 * statement runs on the primary. A `"read"` follows the routing rules, and
 * inside `tx()` both use the transaction's connection.
 *
 * The lock is read from `.okm/raw.lock.json` on the first call, or comes from
 * `registerRawLock`. A statement that is not in it is OKM1601.
 *
 * A raw statement has no archive filter and no hidden-column guard. On a
 * schema with tenancy it is refused (OKM1702) unless the client went through
 * `trusted(client, reason)`.
 *
 * @typeParam S - The SQL literal
 * @param db - The connected client, including one from `tx()`, or a table handle
 * @param sql - Static SQL with `$n` placeholders
 * @param params - One value per placeholder, in order
 * @returns One object per row, keyed by column name
 */
export function raw<S extends string>(
  db: object,
  sql: S extends keyof RawStatements ? S : NeedsRawSync,
  params: S extends keyof RawStatements ? RawStatements[S]["params"] : never,
): Promise<readonly (S extends keyof RawStatements ? RawStatements[S]["row"] : never)[]>;
/**
 * Runs one raw statement and returns how many rows came back.
 *
 * `count` is the value from `countOnly`. No cell is read. A `"write"` outside
 * `tx()` is one autocommit statement, and a reply that never arrives is
 * OKM1402. Inside `tx()` the statement stays unnamed. A class beside
 * `countOnly` is OKM1120. On a schema with tenancy it needs `trusted(client,
 * reason)` or `unscoped(reason)` (OKM1702), as typed raw does. The guard sees
 * the session's tenant or unscoped reason and `scope.trusted`.
 *
 * @param handle - Table handle (`db.notes`, including one from `for()`)
 * @param count - Parameter types from `countOnly`
 * @param statement - `"read"` or `"write"`
 * @param source - A `fragment` template. Identifiers are `ident(name)`
 * @returns The row count. `length` is the only field
 */
export function raw(
  handle: object,
  count: CountOnly,
  statement: "read" | "write",
  source: unknown,
): Promise<CountRows>;
/**
 * Runs one raw statement on a table handle, with the class naming the row.
 *
 * `cls` is constructed once per row. Own enumerable keys of that instance, in
 * order, are the result columns. A key that is a field of the table uses that
 * field's decode. Any other key uses the initializer: a number, a boolean, or
 * driver text. `null` stays `null`.
 *
 * On a schema with tenancy this form needs `trusted(client, reason)` (or
 * `trusted(handle, reason)`) or `unscoped(reason)`, as typed raw does
 * (OKM1702). A subquery or join in the fragment reads every tenant, so the
 * outer tenant predicate on a read does not make it safe. The guard sees the
 * session's tenant or unscoped reason and `scope.trusted`. A write on a tenant
 * table is still refused.
 *
 * A `"write"` outside `tx()` is one autocommit statement. A reply that never
 * arrives is OKM1402 (`outcome_unknown`, and not retried). A `"read"`, a write
 * inside `tx()`, and a connect that never opened stay `unavailable`.
 *
 * @typeParam C - Result class. Each row is an instance
 * @param handle - Table handle (`db.notes`, including one from `for()`)
 * @param cls - Class with an initializer on every result column
 * @param statement - `"read"` or `"write"`
 * @param source - A `fragment` template. Identifiers are `ident(name)`
 * @returns One instance per row
 */
export function raw<C extends new () => object>(
  handle: object,
  cls: C,
  statement: "read" | "write",
  source: unknown,
): Promise<InstanceType<C>[]>;
export function raw(
  handle: object,
  second: unknown,
  third: unknown,
  fourth?: unknown,
): Promise<readonly unknown[] | CountRows> {
  const readOnly = peekSession(handle)?.readOnly;
  if (readOnly !== undefined) return Promise.reject(readOnly.refused("raw"));
  if (isCount(second)) {
    if (typeof third === "function" || isCount(third)) bothForms();
    return rawCount(handle, second, third, fourth);
  }
  if (typeof second === "string") return rawTyped(handle, second, third);
  if (isCount(third) || isCount(fourth)) bothForms();
  return rawClass(handle, second as new () => object, third as "read" | "write", fourth);
}

/**
 * Lets raw SQL run on a tenant client.
 *
 * A raw statement has no tenant predicate of its own, so on a schema with
 * tenancy every raw form refuses it (OKM1702): typed `raw(db, sql, params)`,
 * class `raw(handle, Class, ...)`, and `countOnly`. This returns the same
 * client, or table handle, for raw to accept. The reason is required. It
 * reaches the safety hatches as `trusted`, the write observer as the event
 * `tag`, and a call guard as `scope.trusted`, on every raw form. A table
 * method is unchanged. The statement still has no archive filter, and the
 * class form still wraps the handle's own rows in the tenant predicate.
 *
 * When the session sets `hatches.trusted`, a caller whose kind is not listed,
 * a client with no kind, and the root client get OKM1703 here.
 *
 * @typeParam C - Client or table handle type
 * @param client - The connected client, or a table handle
 * @param reason - Why this statement may run without a tenant predicate
 * @returns A client or handle that raw accepts. Other methods are unchanged
 * @throws OkmError OKM1703 when `hatches.trusted` does not list this caller's kind
 */
export function trusted<C extends object>(client: C, reason: string): C {
  if (typeof reason !== "string" || reason.trim().length === 0) {
    unverifiable("trusted() needs a reason.", 'Pass trusted(client, "why this SQL is safe").');
  }
  const why = reason.trim();
  const vet: unknown = Reflect.get(client, Symbol.for("okm.vetTrusted"));
  if (typeof vet === "function") (vet as () => void)();
  else {
    const held = peekSession(client);
    held?.vetTrusted?.(held.settings);
  }
  const marked = Object.create(client, { [TRUSTED]: { value: why } }) as C;
  // A table read from the marked client carries the reason too.
  for (const name of Object.keys(client)) {
    const own = Object.getOwnPropertyDescriptor(client, name);
    if (own === undefined || typeof own.value === "function") continue;
    let handle: unknown;
    Object.defineProperty(marked, name, {
      get() {
        if (handle !== undefined) return handle;
        const value: unknown = Reflect.get(client, name);
        handle =
          typeof value === "object" && value !== null && Array.isArray(Reflect.get(value, LANE))
            ? Object.create(value, { [TRUSTED]: { value: why } })
            : value;
        return handle;
      },
      enumerable: own.enumerable === true,
      configurable: true,
    });
  }
  return marked;
}

/** The session behind a client or a table handle, or undefined when it has none. */
function peekSession(target: object): LaneSession | undefined {
  let lane: unknown = Reflect.get(target, LANE);
  if (!Array.isArray(lane)) {
    for (const key in target) {
      const item: unknown = Reflect.get(target, key);
      if (typeof item !== "object" || item === null) continue;
      lane = Reflect.get(item, LANE);
      if (Array.isArray(lane)) break;
    }
  }
  const session: unknown = Array.isArray(lane) ? lane[0] : undefined;
  return isSession(session) ? session : undefined;
}

async function rawTyped(handle: object, sql: string, params: unknown): Promise<readonly unknown[]> {
  const value = findLane(handle);
  const session: unknown = value[0];
  const door: unknown = value[3];
  if (!isSession(session) || typeof door !== "function") {
    bad("Pass the connected client.", "raw(db, sql, params) takes the client from connect().");
  }
  const runner = await (door as () => Promise<RawRunner>)();
  return runner.runTypedRaw(session, sql, params, Reflect.get(handle, TRUSTED));
}

function findLane(handle: object): readonly unknown[] {
  const own: unknown = Reflect.get(handle, LANE);
  if (Array.isArray(own)) return own;
  for (const key in handle) {
    const item: unknown = Reflect.get(handle, key);
    if (typeof item !== "object" || item === null) continue;
    const lane: unknown = Reflect.get(item, LANE);
    if (Array.isArray(lane)) return lane;
  }
  if (typeof Reflect.get(handle, "for") === "function") {
    unverifiable(
      "The root client of a tenant schema has no tenant for typed raw SQL.",
      'Call for({ ... }) and pass trusted(client, "reason"), or call unscoped(reason).',
    );
  }
  return bad("Pass the connected client.", "raw(db, sql, params) takes the client from connect().");
}

type CompiledCall = {
  readonly lane: Lane;
  readonly kind: typeof READ | typeof WRITE;
  readonly indexed: OpenTable;
  readonly text: string;
  readonly params: readonly string[];
  /** Parameters the fragment bound, before a tenant predicate is appended. */
  readonly declared: number;
  /** The reason `trusted()` stored, when the handle came through it. */
  readonly trust: string | undefined;
};

async function compileCall(
  handle: object,
  statement: unknown,
  source: unknown,
): Promise<CompiledCall> {
  const lane = readLane(handle);
  const stored: unknown = Reflect.get(handle, TRUSTED);
  const trust = typeof stored === "string" ? stored : undefined;
  const callGuard = lane.session.guard;
  if (callGuard !== undefined) {
    // Loaded here, not by the lane module. The lane shares a chunk with schema(),
    // so a static import would put this file on the featureless graph.
    const { withScope } = await (callScopeModule ??= import("../../../contracts/call-scope.js"));
    callGuard(withScope({ kind: "raw", method: "raw", table: lane.table }, lane.session, trust));
  }
  const kind = readClass(statement);
  const indexed = openTable(lane);
  const parts = readParts(source);
  const compiled = compile(indexed, parts);
  const word = verb(compiled.text);
  if (kind === READ && word !== "select") {
    bad(
      "A raw read starts with select.",
      'Pass "read" and a single select. A leading with is a write.',
    );
  }
  if (kind === WRITE && word !== "insert" && word !== "update" && word !== "delete") {
    bad(
      "A raw write starts with insert, update, or delete.",
      'Pass "write" and one insert, update, or delete.',
    );
  }
  const tenancy = predicateOf(lane.session, indexed);
  if (kind === WRITE && tenancy !== undefined) {
    unverifiable(
      "A raw write on a tenant table cannot keep the tenant predicate.",
      "Use update or delete, or select the primary key with ident(name).",
    );
  }
  if (lane.session.schema.tenancy !== undefined && trust === undefined) {
    const scope = lane.session.scope;
    if (scope === undefined || !("unscoped" in scope)) {
      unverifiable(
        "Raw SQL has no tenant predicate for a subquery or join, so a tenant client refuses it.",
        'Pass trusted(client, "reason") to run it on purpose, or use the table API, which adds the tenant predicate.',
      );
    }
  }
  if (trust !== undefined) (await doorOf(handle)()).vetRaw(lane.session, trust);
  const guard = kind === READ ? guardOf(indexed, tenancy, compiled.params.length) : undefined;
  if (guard !== undefined) requireKey(indexed, lane.session.schema.tenancy?.key, parts);
  const text =
    guard === undefined
      ? compiled.text
      : wrap(indexed, lane.session.schema.tenancy?.key, compiled.text, guard.text);
  const params = guard === undefined ? compiled.params : [...compiled.params, ...guard.params];
  return { lane, kind, indexed, text, params, declared: compiled.params.length, trust };
}

async function rawClass<C extends new () => object>(
  handle: object,
  cls: C,
  statement: "read" | "write",
  source: unknown,
): Promise<InstanceType<C>[]> {
  const call = await compileCall(handle, statement, source);
  await call.lane.session.connected;
  try {
    const result =
      call.kind === WRITE
        ? await sentWrite(handle, call.lane, call.text, call.params, call.trust)
        : await call.lane.session.pool.execute(call.text, call.params, readOptions(call));
    return decodeRows(cls, result.rows, call.indexed) as InstanceType<C>[];
  } catch (error) {
    return raise(call.lane, error);
  }
}

/**
 * Options of a class-raw read. On a pool opened with `named()`, outside `tx()`, the adapter may
 * name the statement (`decision:raw-statements-run-named-under-named-on-bun`).
 */
function readOptions(call: CompiledCall): ExecuteOptions | undefined {
  const { n, tx, timeouts } = call.lane.session;
  const timeout = timeouts?.statement;
  const named =
    n !== undefined && tx === undefined ? { text: call.text, rows: true, write: false } : undefined;
  if (timeout === undefined && named === undefined) return undefined;
  return {
    ...(timeout === undefined ? {} : { timeout }),
    ...(named === undefined ? {} : { named }),
  } as ExecuteOptions;
}

async function rawCount(
  handle: object,
  count: CountOnly,
  statement: unknown,
  source: unknown,
): Promise<CountRows> {
  const call = await compileCall(handle, statement, source);
  await call.lane.session.connected;
  try {
    const runner = await doorOf(handle)();
    return await runner.runCount(
      call.lane.session,
      call.lane.table,
      call.kind,
      call.text,
      call.params,
      Reflect.get(count, COUNT),
      call.declared,
      call.trust,
    );
  } catch (error) {
    return raise(call.lane, error);
  }
}

function isCount(value: unknown): value is CountOnly {
  return typeof value === "object" && value !== null && COUNT in value;
}

function bothForms(): never {
  throw new OkmError("OKM1120", "countOnly takes the place of the result class.", {
    fix: { summary: "Pass countOnly(types) or a class, not both." },
  });
}

/**
 * Runs one class-raw write through the runtime chunk that marks a sent write.
 *
 * The door is the same loader typed `raw()` uses. A read stays on `pool.execute`.
 *
 * @param handle - Table handle that carries the lane
 * @param lane - Session, table, and error mapper
 * @param text - One insert, update, or delete
 * @param params - Bound parameters
 * @returns The driver result
 */
async function sentWrite(
  handle: object,
  lane: Lane,
  text: string,
  params: readonly (string | null)[],
  trust: string | undefined,
): Promise<ClassWriteResult> {
  const door = doorOf(handle);
  const runner = await door();
  return runner.runClassWrite(lane.session, lane.table, text, params, trust);
}

/**
 * The loader stored on the lane tuple.
 *
 * @param handle - Table handle
 * @returns A function that loads the runtime chunk
 */
function doorOf(handle: object): () => Promise<ClassWriter> {
  const value: unknown = Reflect.get(handle, LANE);
  const door: unknown = Array.isArray(value) ? value[3] : undefined;
  if (typeof door !== "function") {
    bad(
      "Pass the table handle.",
      "raw and explain take the table, such as db.notes, including a table from for().",
    );
  }
  return door as () => Promise<ClassWriter>;
}

/** Placeholder shared with read and write `inspect()`. */
const REDACTED = "[redacted]";

/**
 * Describes a query.
 *
 * Outside production this sends `EXPLAIN` with the real parameters and returns
 * the lines. A hidden or sensitive value is `[redacted]` in `params` and in
 * those lines. The plan Postgres chose is unchanged: the text is edited after
 * `EXPLAIN` returns, which works on Postgres 15 and later. In production
 * (`NODE_ENV` is `"production"`) it does not send the statement. `plan` is
 * null and `params` is empty.
 *
 * @param handle - Table handle that owns the query's session
 * @param query - A query from that table. `sql()` is the statement
 * @returns The statement and, outside production, the plan lines
 */
export async function explain(handle: object, query: object): Promise<ExplainResult> {
  const lane = readLane(handle);
  const got = readPlanned(await readSql(query));
  if (production()) return { text: got.text, params: [], plan: null };
  const shown =
    lane.session.schema.model[lane.table]?.conceal === true
      ? await concealedParams(query, got.params)
      : got.params;
  await lane.session.connected;
  let rows: readonly (readonly (string | null)[])[];
  try {
    const result = await lane.session.pool.execute(`explain ${got.text}`, got.params);
    rows = result.rows;
  } catch (error) {
    return raise(lane, error);
  }
  const plan: string[] = [];
  for (const row of rows) {
    const line = row[0];
    if (typeof line === "string") plan.push(line);
  }
  const secrets = concealedValues(got.params, shown);
  return {
    text: got.text,
    params: shown,
    plan: secrets.length === 0 ? plan : scrubPlan(plan, secrets),
  };
}

/**
 * Parameters `inspect()` would show.
 *
 * A table with nothing concealed skips this. The read helper has already
 * replaced hidden and sensitive values.
 *
 * @param query - Query passed to `explain`
 * @param params - Parameters `sql()` bound
 * @returns Redacted parameters, or `params` when `inspect()` has another shape
 */
async function concealedParams(
  query: object,
  params: readonly (string | null)[],
): Promise<readonly (string | null)[]> {
  const inspect = Reflect.get(query, "inspect");
  if (typeof inspect !== "function") return params;
  const view: unknown = await (inspect as () => unknown).call(query);
  if (typeof view !== "object" || view === null) return params;
  const sql: unknown = Reflect.get(view, "sql");
  if (typeof sql !== "object" || sql === null) return params;
  const next: unknown = Reflect.get(sql, "params");
  if (!Array.isArray(next) || next.length !== params.length) return params;
  const shown: (string | null)[] = [];
  for (const item of next) {
    if (typeof item !== "string" && item !== null) return params;
    shown.push(item);
  }
  return shown;
}

function concealedValues(
  params: readonly (string | null)[],
  shown: readonly (string | null)[],
): string[] {
  const found: string[] = [];
  for (let index = 0; index < params.length; index += 1) {
    const value = params[index];
    if (
      typeof value === "string" &&
      value.length > 0 &&
      value !== REDACTED &&
      shown[index] === REDACTED
    ) {
      found.push(value);
    }
  }
  return found;
}

/**
 * Removes concealed values from `EXPLAIN` text.
 *
 * Quoted literals are replaced wherever they spell a concealed parameter,
 * including a value Postgres pretty-prints. A bare number or boolean is
 * replaced only on lines without `cost=`, so a row estimate stays.
 *
 * @param lines - `EXPLAIN` lines Postgres returned
 * @param secrets - Parameter values `inspect()` redacted
 * @returns Lines safe to print
 */
function scrubPlan(lines: readonly string[], secrets: readonly string[]): string[] {
  const unique = [...new Set(secrets)];
  const quoted = replaceLiterals(lines.join("\n"), unique).split("\n");
  return quoted.map((line) => (line.includes("cost=") ? line : replaceBare(line, unique)));
}

function replaceLiterals(text: string, secrets: readonly string[]): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const quote = text.indexOf("'", index);
    if (quote < 0) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, quote);
    const end = scanLiteral(text, quote);
    if (end < 0) {
      out += text.slice(quote);
      break;
    }
    const body = unescapeLiteral(text.slice(quote + 1, end - 1));
    out += holds(body, secrets) ? `'${REDACTED}'` : text.slice(quote, end);
    index = end;
  }
  return out;
}

function scanLiteral(text: string, open: number): number {
  let index = open + 1;
  while (index < text.length) {
    if (text.charCodeAt(index) !== 39) {
      index += 1;
      continue;
    }
    if (text.charCodeAt(index + 1) === 39) {
      index += 2;
      continue;
    }
    return index + 1;
  }
  return -1;
}

function unescapeLiteral(body: string): string {
  let out = "";
  for (let index = 0; index < body.length; index += 1) {
    if (body.charCodeAt(index) === 39 && body.charCodeAt(index + 1) === 39) {
      out += "'";
      index += 1;
      continue;
    }
    out += body[index];
  }
  return out;
}

function holds(literal: string, secrets: readonly string[]): boolean {
  for (const secret of secrets) {
    if (literal === secret) return true;
    if (secret.length >= 4 && literal.includes(secret)) return true;
    if (arraySpelling(literal, secret)) return true;
    if (sameJson(literal, secret)) return true;
  }
  return false;
}

function arraySpelling(literal: string, secret: string): boolean {
  if (!literal.startsWith("{") || literal.includes(":")) return false;
  if (!secret.startsWith("{") || !secret.endsWith("}") || !secret.includes('"')) return false;
  const bare = secret.replaceAll('"', "");
  return literal === bare || (bare.length >= 4 && literal.includes(bare));
}

function sameJson(literal: string, secret: string): boolean {
  if (!jsonText(literal) || !jsonText(secret)) return false;
  try {
    return stableJson(JSON.parse(literal)) === stableJson(JSON.parse(secret));
  } catch {
    return false;
  }
}

function jsonText(value: string): boolean {
  const lead = value.trimStart().charCodeAt(0);
  return lead === 123 || lead === 91 || lead === 34;
}

function stableJson(value: unknown): string {
  return JSON.stringify(orderJson(value));
}

function orderJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderJson);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) out[key] = orderJson(record[key]);
  return out;
}

function replaceBare(line: string, secrets: readonly string[]): string {
  let next = line;
  for (const secret of secrets) {
    if (!bareConst(secret)) continue;
    const pattern = new RegExp(`(?<![\\w.])${escapeRegExp(secret)}(?![\\w.])`, "g");
    next = next.replace(pattern, REDACTED);
  }
  return next;
}

function bareConst(secret: string): boolean {
  return (
    secret === "true" ||
    secret === "false" ||
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(secret)
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

async function raise(lane: Lane, error: unknown): Promise<never> {
  // B-33: stamp the handle's table when the driver omitted it on the error.
  if (typeof error === "object" && error !== null) Reflect.set(error, "okmTable", lane.table);
  const mapped = await lane.fail(lane.session, error);
  lane.session.logger?.error?.({ code: mapped.code, summary: mapped.summary });
  throw mapped;
}

function production(): boolean {
  const proc: unknown = Reflect.get(globalThis, "process");
  if (typeof proc !== "object" || proc === null) return false;
  const env: unknown = Reflect.get(proc, "env");
  if (typeof env !== "object" || env === null) return false;
  return Reflect.get(env, "NODE_ENV") === "production";
}

function readLane(handle: object): Lane {
  const value: unknown = Reflect.get(handle, LANE);
  if (!Array.isArray(value)) {
    bad(
      "Pass the table handle.",
      "raw and explain take the table, such as db.notes, including a table from for().",
    );
  }
  const session: unknown = value[0];
  const table: unknown = value[1];
  const fail: unknown = value[2];
  if (typeof table !== "string" || typeof fail !== "function" || !isSession(session)) {
    bad(
      "Pass the table handle.",
      "raw and explain take the table, such as db.notes, including a table from for().",
    );
  }
  return { session, table, fail: fail as Lane["fail"] };
}

function isSession(value: unknown): value is LaneSession {
  if (typeof value !== "object" || value === null) return false;
  const schema: unknown = Reflect.get(value, "schema");
  const connected: unknown = Reflect.get(value, "connected");
  const pool: unknown = Reflect.get(value, "pool");
  if (typeof schema !== "object" || schema === null) return false;
  if (typeof Reflect.get(schema, "model") !== "object") return false;
  if (
    typeof connected !== "object" ||
    connected === null ||
    typeof Reflect.get(connected, "then") !== "function"
  ) {
    return false;
  }
  return (
    typeof pool === "object" && pool !== null && typeof Reflect.get(pool, "execute") === "function"
  );
}

function readSql(query: object): unknown {
  const sql = Reflect.get(query, "sql");
  if (typeof sql !== "function") {
    bad(
      "Pass a query.",
      "explain takes the table and a query from that table, such as notes.find({ limit: 1 }).",
    );
  }
  return (sql as (this: object) => unknown).call(query);
}

function readPlanned(value: unknown): PlannedText {
  if (typeof value !== "object" || value === null) {
    bad("The statement has no text.", "Call explain on a query.");
  }
  const text = Reflect.get(value, "text");
  const params = Reflect.get(value, "params");
  if (typeof text !== "string" || !Array.isArray(params)) {
    bad("The statement has no text.", "Call explain on a query.");
  }
  const bound: (string | null)[] = [];
  for (const param of params) {
    bound.push(wireText(param));
  }
  return { text, params: bound };
}

/**
 * A statement parameter as the text the driver writes.
 *
 * A filter on a `bigint()` column accepts a JS number or bigint and `sql()` hands it
 * on as it was given, so `find` binds it through the driver. `explain` sends the same
 * decimal text the driver does, so the two run one statement. Any other value is not a
 * parameter the planner binds.
 *
 * @param param - One value from `sql().params`
 * @returns Wire text, or `null`
 */
function wireText(param: unknown): string | null {
  if (typeof param === "string" || param === null) return param;
  if (typeof param === "number" || typeof param === "bigint") return String(param);
  return bad("A statement parameter was not text.", "Parameters are bound text.");
}

type OpenTable = {
  readonly model: TableModel;
  readonly columns: ReadonlyMap<string, ColumnModel>;
  readonly names: readonly string[];
};

function openTable(lane: Lane): OpenTable {
  const model = lane.session.schema.model[lane.table];
  if (model === undefined) {
    bad(`Table ${lane.table} is not in the schema.`, "Call raw on a table this schema declares.");
  }
  const columns = new Map<string, ColumnModel>();
  const names: string[] = [];
  for (const column of model.columns) {
    columns.set(column.field, column);
    names.push(column.field);
  }
  names.sort();
  return { model, columns, names };
}

function compile(
  table: OpenTable,
  parts: readonly FragmentPart[],
): { readonly text: string; readonly params: readonly string[] } {
  const params: string[] = [];
  const chunks: string[] = [];
  let count = 0;
  const sink: TenancyText = {
    text(value) {
      chunks.push(value);
    },
    param(encoded) {
      params.push(encoded);
      count += 1;
      chunks.push(`$${String(count)}`);
    },
    mark() {},
  };
  for (const part of parts) writePart(part, sink, table);
  return { text: chunks.join(""), params };
}

function writePart(part: FragmentPart, sink: TenancyText, table: OpenTable): void {
  if (part.k === "t") {
    sink.text(part.s);
    return;
  }
  if (part.k === "p") {
    sink.param(part.v);
    return;
  }
  if (part.k === "z") {
    sink.param(part.v);
    sink.text("::timestamptz");
    return;
  }
  if (part.k === "n") {
    sink.text("null");
    return;
  }
  if (part.k === "i") {
    writeIdent(part.n, sink, table);
    return;
  }
  if (part.k === "c") {
    throw new OkmError("OKM1125", "fragment.column belongs on a where field.", {
      fix: { summary: "Use ident(name) in a raw statement." },
    });
  }
  sink.text("(");
  for (const nested of part.parts) writePart(nested, sink, table);
  sink.text(")");
}

function writeIdent(name: string, sink: TenancyText, table: OpenTable): void {
  const column = table.columns.get(name);
  if (column === undefined) {
    throwNamed(
      "OKM1120",
      name,
      table.names,
      `Field ${name} is not on ${table.model.name}. Accepted names: ${table.names.join(", ")}.`,
      `Name a field of ${table.model.name}.`,
    );
  }
  if (column.hidden) {
    throw new OkmError("OKM1120", `Field ${column.field} is hidden.`, {
      fix: {
        summary: `Leave ${column.field} out of the raw statement, or declare the column .hidden({ filterable: true }) to filter by it.`,
      },
    });
  }
  sink.text(quoteIdent(column.sql));
}

function readClass(statement: unknown): typeof READ | typeof WRITE {
  if (statement === READ || statement === WRITE) return statement;
  bad('The statement class is "read" or "write".', 'Pass "read" or "write".');
}

function readParts(source: unknown): readonly FragmentPart[] {
  if (typeof source !== "object" || source === null) {
    bad(
      "A raw statement was not built with fragment`...`.",
      "Write fragment`...`. Identifiers are ident(name). A string, number, boolean, null, or Date is a parameter.",
    );
  }
  if (typeof Reflect.get(source, "as") === "string") {
    bad("Pass the fragment, not .as(name).", "The class names the row. Drop .as().");
  }
  if (!isOperator(source) || operatorName(source) !== "sql") {
    bad(
      "A raw statement was not built with fragment`...`.",
      "Write fragment`...`. Identifiers are ident(name). A string, number, boolean, null, or Date is a parameter.",
    );
  }
  const stored = operatorValue(source);
  if (!isFragmentParts(stored)) {
    bad(
      "A raw statement was not built with fragment`...`.",
      "Call fragment`...`. Do not build the parts yourself.",
    );
  }
  return stored;
}

function verb(text: string): string {
  return /^[a-z]+/i.exec(text.trimStart())?.[0]?.toLowerCase() ?? "";
}

function predicateOf(
  session: LaneSession,
  table: OpenTable,
): { readonly text: string; readonly params: readonly string[] } | undefined {
  const tenancy = session.schema.tenancy;
  if (tenancy === undefined) return undefined;
  const chunks: string[] = [];
  const params: string[] = [];
  let count = 0;
  const wrote = tenancy.predicate({
    table: table.model.name,
    refs: session.schema.model,
    fieldSql: (field) => table.columns.get(field)?.sql,
    alias: "okm_tenant",
    appended: false,
    scope: session.scope,
    sink: {
      text(value) {
        chunks.push(value);
      },
      param(encoded) {
        params.push(encoded);
        count += 1;
        chunks.push(`$${String(count)}`);
      },
      mark() {},
    },
  });
  if (!wrote) return undefined;
  return { text: chunks.join("").replace(/^\s*where\s+/i, ""), params };
}

function guardOf(
  table: OpenTable,
  tenancy: { readonly text: string; readonly params: readonly string[] } | undefined,
  userCount: number,
): { readonly text: string; readonly params: readonly string[] } | undefined {
  const archive = table.model.archive?.at;
  if (tenancy === undefined && archive === undefined) return undefined;
  const parts: string[] = [];
  if (tenancy !== undefined) parts.push(shift(tenancy.text, userCount));
  if (archive !== undefined) parts.push(`okm_tenant.${quoteIdent(archive)} is null`);
  return { text: parts.join(" and "), params: tenancy?.params ?? [] };
}

function requireKey(
  table: OpenTable,
  tenantKey: string | undefined,
  parts: readonly FragmentPart[],
): void {
  const key = rowKey(table, tenantKey);
  if (key === undefined) {
    unverifiable(
      "A raw read needs one primary key column besides the tenant key.",
      "Declare one primary key. The tenant predicate binds that column.",
    );
  }
  if (!namesIdent(parts, key)) {
    unverifiable(
      `A raw read must select ${key} with ident.`,
      `Put ident("${key}") in the select list. Do not alias it. The tenant predicate is added outside the statement.`,
    );
  }
}

function rowKey(table: OpenTable, tenantKey: string | undefined): string | undefined {
  const keys = table.model.primary.filter((field) => field !== tenantKey);
  return keys.length === 1 ? keys[0] : undefined;
}

function namesIdent(parts: readonly FragmentPart[], name: string): boolean {
  for (const part of parts) {
    if (part.k === "i" && part.n === name) return true;
    if (part.k === "f" && namesIdent(part.parts, name)) return true;
  }
  return false;
}

function wrap(
  table: OpenTable,
  tenantKey: string | undefined,
  text: string,
  where: string,
): string {
  const key = rowKey(table, tenantKey);
  const column = key === undefined ? undefined : table.columns.get(key);
  if (column === undefined) {
    unverifiable(
      "A raw read needs one primary key column besides the tenant key.",
      "Declare one primary key. The tenant predicate binds that column.",
    );
  }
  const quoted = quoteIdent(column.sql);
  return `select okm_raw.* from (${text}) as okm_raw where okm_raw.${quoted} in (select ${quoted} from ${table.model.ref} as okm_tenant where ${where})`;
}

function shift(text: string, by: number): string {
  if (by === 0) return text;
  return text.replace(/\$(\d+)/g, (_match, digits: string) => `$${String(Number(digits) + by)}`);
}

function decodeRows(
  cls: unknown,
  rows: readonly (readonly (string | null)[])[],
  table: OpenTable,
): object[] {
  const ctor = readClassCtor(cls);
  const sample = construct(ctor);
  const keys = Object.keys(sample);
  if (keys.length === 0) {
    bad(
      "The class needs an initializer on every result column.",
      'Write `id = ""` or `n = 0`. The initializer selects the decode, and the order is the select list.',
    );
  }
  for (const key of keys) {
    if (BLOCKED.has(key)) bad(`Field ${key} is reserved.`, "Rename the class field.");
  }
  return rows.map((wire) => {
    const row = construct(ctor);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (key === undefined) continue;
      Reflect.set(
        row,
        key,
        decodeWire(wire[index], Reflect.get(sample, key), table.columns.get(key)),
      );
    }
    return row;
  });
}

function readClassCtor(cls: unknown): new () => object {
  if (typeof cls !== "function") {
    bad("Pass a class.", "The result of raw is one instance of that class per row.");
  }
  return cls as new () => object;
}

function construct(ctor: new () => object): object {
  try {
    return new ctor();
  } catch {
    bad(
      "The class must construct with no arguments.",
      "Give each field an initializer and no constructor arguments.",
    );
  }
}

function decodeWire(
  wire: string | null | undefined,
  sample: unknown,
  column: ColumnModel | undefined,
): unknown {
  if (wire === null || wire === undefined) return null;
  if (column !== undefined) return column.decode === undefined ? wire : column.decode(wire);
  if (typeof sample === "number") {
    const parsed = Number(wire);
    if (!Number.isFinite(parsed)) {
      bad(
        "A class field initialized with a number received a non-numeric value.",
        "Use a numeric expression, or initialize the field with a string.",
      );
    }
    return parsed;
  }
  if (typeof sample === "boolean") {
    if (wire === "t" || wire === "true" || wire === "1") return true;
    if (wire === "f" || wire === "false" || wire === "0") return false;
    bad(
      "A class field initialized with a boolean received another value.",
      "Use a boolean expression, or initialize the field with a string.",
    );
  }
  return wire;
}

function bad(message: string, fix: string): never {
  throw new OkmError("OKM1602", message, { fix: { summary: fix } });
}

function unverifiable(message: string, fix: string): never {
  throw new OkmError("OKM1702", message, { fix: { summary: fix } });
}
