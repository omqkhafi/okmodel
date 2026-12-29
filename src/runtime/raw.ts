/**
 * Typed `raw(db, sql, params)` (F7-3).
 *
 * Loaded on the first typed raw call, from the lane `raw` reads off a table
 * handle. It finds the statement in the lock, encodes the parameters and
 * decodes the rows with the codecs the typed API uses for each Postgres type,
 * and runs the statement through the same pool path as every other statement.
 * A write goes through `runWrite`, so `onWrite` and `onQuery` see it as a `raw`
 * event, and a lost reply on one statement outside `tx()` is OKM1402. A
 * class-raw write uses the same runner. `countOnly` uses it too: the hint is
 * built in the named module, and a lost reply on one write outside `tx()` is
 * OKM1402. A read reaches `onQuery` through
 * `runObservedRaw`.
 *
 * The lock is `.okm/raw.lock.json`, read once per directory, or the value
 * `registerRawLock` was given. A raw statement has no archive filter and no
 * hidden-column guard, and on a schema with tenancy every raw form needs
 * `trusted()` or `unscoped()`. A session with `hatches.trusted` is checked again
 * here, before any SQL.
 */

import type { NamedHint } from "../adapters/pg/bunsql-shared.js";
import type { ExecuteOptions, ExecuteResult, WireValue } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import { rejected } from "../dialects/pg/misuse.js";
import { rawCodec, type RawCodec, type RawCodecModes } from "../dialects/pg/raw-codec.js";
import { rawStatementKey } from "../dialects/pg/raw-key.js";
import {
  RAW_STALE,
  parseRawLockValue,
  registeredRawLock,
  type RawLock,
  type RawLockStatement,
} from "../dialects/pg/raw-lock.js";
import { artifactDir, readText } from "./artifact-file.js";
import { settleCall, withHttp, type Session } from "./client.js";
import { runSafety, safetyInstalled, type SafetyHatch } from "./safety-hook.js";
import { runWrite, settingNames, type WriteObserveMeta } from "./tx.js";
import type { QueryCarrier } from "./observe-types.js";
import { withScope } from "../contracts/call-scope.js";
import { notices } from "./hookm.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let timeModule: Promise<typeof import("../dialects/pg/time.js")> | undefined;
let namedModule: Promise<typeof import("./named.js")> | undefined;

type Columns = readonly {
  readonly name: string;
  readonly pgType: string;
  readonly decode: RawCodec["decode"];
}[];

type Codecs = {
  readonly bigint: string | undefined;
  readonly numeric: string | undefined;
  readonly timestamps: string | undefined;
  readonly params: readonly RawCodec[];
  readonly columns: Columns;
};

const locks = new Map<string, Promise<RawLock>>();
const codecs = new WeakMap<RawLockStatement, Codecs>();

/**
 * Runs one locked statement.
 *
 * @param session - Client session from the lane (a transaction's session inside `tx()`)
 * @param sql - The SQL literal
 * @param params - One value per `$n`
 * @param trust - The reason `trusted()` stored, or anything else when it was not used. A call guard sees a string as `scope.trusted`
 * @returns One object per row
 */
export async function runTypedRaw(
  session: object,
  sql: string,
  params: unknown,
  trust: unknown,
): Promise<readonly unknown[]> {
  const live = session as Session;
  const reason = typeof trust === "string" ? trust : undefined;
  live.guard?.(withScope({ kind: "raw", method: "raw" }, live, reason));
  const scope = live.scope;
  const unscoped = scope !== undefined && "unscoped" in scope ? scope.unscoped : undefined;
  if (live.schema.tenancy !== undefined && reason === undefined && unscoped === undefined) {
    throw refuse(
      live,
      "OKM1702",
      "Typed raw SQL has no tenant predicate, so a tenant client refuses it.",
      'Pass trusted(client, "reason") to run it on purpose, or use the table API, which adds the tenant predicate.',
    );
  }
  vetRaw(live, reason);
  await live.connected;
  const statement = await lockedStatement(live, sql);
  await (await (timeModule ??= import("../dialects/pg/time.js"))).loadTimeCodecs();
  const bound = codecsOf(live, statement);
  if (!Array.isArray(params) || params.length !== bound.params.length) {
    const got = Array.isArray(params) ? String(params.length) : "no list of";
    throw refuse(
      live,
      "OKM1602",
      `This raw statement takes ${String(bound.params.length)} parameters. Received ${got}.`,
      "Pass one value per $n placeholder, in order, as an array.",
    );
  }
  const wire = encodeParams(bound.params, params);
  // The lock holds the parameter types, so a named pool needs no describe.
  const named: NamedHint | undefined =
    live.n !== undefined && live.tx === undefined
      ? {
          text: statement.sql,
          rows: true,
          write: statement.kind === "write",
          params: statement.params.map((param) => param.pgType),
        }
      : undefined;
  if (statement.kind === "write") {
    const results = await executeWrite(live, statement, wire, reason, named);
    const decode = (): readonly unknown[] =>
      decodeRows(live, bound.columns, results[0]?.rows ?? []);
    if (live.q === undefined) return decode();
    return (await (live.q as QueryCarrier)["~query"]()).finishObserved(live, [results], decode);
  }
  if (live.q !== undefined) {
    return (await (live.q as QueryCarrier)["~query"]()).runObservedRaw(
      live,
      statement.sql,
      wire,
      () => executeRead(live, statement, wire, named),
      (rows) => decodeRows(live, bound.columns, rows),
    );
  }
  const result = await executeRead(live, statement, wire, named);
  return decodeRows(live, bound.columns, result.rows);
}

/**
 * Checks a `trusted()` call before any SQL is sent, for every raw form.
 *
 * A session with `hatches.trusted` refuses a caller whose kind is not listed (OKM1703),
 * which also covers a client built before the list was checked. The safety hook then sees
 * `trusted`, and `unscoped` when the client has both.
 *
 * @param session - Client session from the lane
 * @param reason - The reason `trusted()` stored, when the call used it
 * @param call - The call a refusal names. `trusted()` when absent
 */
export function vetRaw(session: object, reason: string | undefined, call?: string): void {
  const live = session as Session;
  if (reason !== undefined) live.vetTrusted?.(live.settings, call);
  if (!safetyInstalled()) return;
  const scope = live.scope;
  const unscoped = scope !== undefined && "unscoped" in scope ? scope.unscoped : undefined;
  const hatches: SafetyHatch[] = [];
  if (reason !== undefined) hatches.push({ name: "trusted", reason });
  if (unscoped !== undefined) hatches.push({ name: "unscoped", reason: unscoped });
  runSafety([], hatches.length === 0 ? undefined : hatches);
}

async function lockedStatement(session: Session, sql: string): Promise<RawLockStatement> {
  const lock = registeredRawLock() ?? (await readLock(session));
  const statement = lock.statements[rawStatementKey(sql)];
  if (statement !== undefined) return statement;
  const shown = sql.length > 80 ? `${sql.slice(0, 77)}...` : sql;
  throw stale(session, `This raw statement is not in the lock: ${shown}`);
}

function readLock(session: Session): Promise<RawLock> {
  const path = `${artifactDir(session.dir)}/raw.lock.json`;
  let pending = locks.get(path);
  if (pending === undefined) {
    pending = loadLock(session, path);
    locks.set(path, pending);
    pending.catch(() => {
      if (locks.get(path) === pending) locks.delete(path);
    });
  }
  return pending;
}

async function loadLock(session: Session, path: string): Promise<RawLock> {
  const text = await readText(path);
  if (text === undefined) {
    throw stale(session, `${path} is missing, and no lock was registered with registerRawLock.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw stale(session, `${path} is not valid JSON.`);
  }
  const parsed = parseRawLockValue(value);
  if (parsed === undefined) {
    throw stale(session, `${path} is not a typed raw lock (version 1).`);
  }
  return parsed;
}

function codecsOf(session: Session, statement: RawLockStatement): Codecs {
  const modes = Reflect.get(session.schema, "codecs") as RawCodecModes | undefined;
  const found = codecs.get(statement);
  if (
    found !== undefined &&
    found.bigint === modes?.bigint &&
    found.numeric === modes?.numeric &&
    found.timestamps === modes?.timestamps
  ) {
    return found;
  }
  const made: Codecs = {
    bigint: modes?.bigint,
    numeric: modes?.numeric,
    timestamps: modes?.timestamps,
    params: statement.params.map((param) => rawCodec(param.pgType, param.enumLabels, modes)),
    columns: statement.columns.map((column) => ({
      name: column.name,
      pgType: column.pgType,
      decode: rawCodec(column.pgType, column.enumLabels, modes).decode,
    })),
  };
  codecs.set(statement, made);
  return made;
}

function encodeParams(
  codec: readonly RawCodec[],
  values: readonly unknown[],
): readonly (string | null)[] {
  const wire: (string | null)[] = [];
  for (let index = 0; index < codec.length; index += 1) {
    const value = values[index];
    const place = `$${String(index + 1)}`;
    if (value === undefined) rejected(`Parameter ${place} is undefined. Pass null for SQL null.`);
    if (value === null) {
      wire.push(null);
      continue;
    }
    try {
      wire.push(codec[index]?.encode(value) ?? null);
    } catch (error) {
      if (error instanceof OkmError) rejected(`Parameter ${place}: ${error.message}`);
      throw error;
    }
  }
  return wire;
}

async function executeWrite(
  session: Session,
  statement: RawLockStatement,
  params: readonly (string | null)[],
  reason: string | undefined,
  named: NamedHint | undefined,
): Promise<readonly ExecuteResult[]> {
  const meta: WriteObserveMeta = {
    table: null,
    op: "raw",
    tenant: null,
    settings: settingNames(session.settings),
    source: "raw",
    ...(reason !== undefined ? { tag: `trusted: ${reason}` } : {}),
    ...(/\breturning\b/i.test(statement.sql) ? { returning: true } : {}),
  };
  try {
    return await runWrite(
      session,
      [{ text: statement.sql, params: params as readonly WireValue[] }],
      (named === undefined ? { route: "primary" } : { route: "primary", named }) as ExecuteOptions,
      undefined,
      [meta],
    );
  } catch (error) {
    return settleCall(session, error);
  }
}

/**
 * Runs one class-raw write through {@link runWrite}.
 *
 * The lane compiles the fragment and decodes the class. This is the same
 * runner a typed raw write uses, so one autocommit statement is marked sent
 * and a lost reply is OKM1402. A write inside `tx()` is not marked: the
 * session carries `tx`. A connect that never opened stays `unavailable`
 * because the mapper treats that failure as unsent.
 *
 * `decision:a-lost-reply-on-a-single-write-is-outcome-unknown`
 *
 * @param session - Client session from the lane, including a transaction's session
 * @param table - Table the handle names
 * @param text - One insert, update, or delete
 * @param params - Bound parameters
 * @param trust - The reason `trusted()` stored. The write observer sees it as the event `tag`
 * @returns The driver result. The lane decodes `rows`
 */
export async function runClassWrite(
  session: object,
  table: string,
  text: string,
  params: readonly (string | null)[],
  trust?: string,
): Promise<ExecuteResult> {
  const live = session as Session;
  const timeout = live.timeouts?.statement;
  const named: NamedHint | undefined =
    live.n !== undefined && live.tx === undefined ? { text, rows: true, write: true } : undefined;
  const options = {
    route: "primary",
    ...(timeout === undefined ? {} : { timeout }),
    ...(named === undefined ? {} : { named }),
  } as ExecuteOptions;
  const watched = live.o !== undefined || live.q !== undefined;
  const observe: readonly WriteObserveMeta[] | undefined = watched
    ? [
        {
          table,
          op: "raw",
          tenant: null,
          settings: settingNames(live.settings),
          source: "raw",
          ...(trust !== undefined ? { tag: `trusted: ${trust}` } : {}),
          ...(/\breturning\b/i.test(text) ? { returning: true as const } : {}),
        },
      ]
    : undefined;
  const results = await runWrite(
    live,
    [{ text, params: params as readonly WireValue[] }],
    options,
    undefined,
    observe,
  );
  const result = results[0];
  if (result === undefined) {
    throw new OkmError("OKM1120", "A raw write returned no result.", {
      fix: { summary: "The statement runner returns one result per statement." },
    });
  }
  return result;
}

const countHints = (): Promise<typeof import("./named.js")> =>
  (namedModule ??= import("./named.js"));

/**
 * Runs one `countOnly` statement and returns the row count.
 *
 * Cells are not read. The declared types are checked before anything is sent.
 * Outside `tx()`, and when the pool was opened with `named()`, the hint is
 * attached so Bun.sql can name a proven statement. A write is one autocommit
 * statement: a lost reply is OKM1402 and is not run again.
 *
 * `decision:a-raw-fragment-can-opt-into-named-statements`
 *
 * @param session - Client session from the lane, including a transaction's session
 * @param table - Table the handle names
 * @param kind - `"read"` or `"write"`
 * @param text - One select, insert, update, or delete
 * @param params - Bound parameters, including a tenant predicate on a read
 * @param types - The list `countOnly` stored
 * @param declared - How many parameters the fragment bound
 * @param trust - The reason `trusted()` stored. The write observer sees it as the event `tag`
 * @returns The row count. `length` is the only field
 */
export async function runCount(
  session: object,
  table: string,
  kind: "read" | "write",
  text: string,
  params: readonly (string | null)[],
  types: unknown,
  declared: number,
  trust?: string,
): Promise<{ readonly length: number }> {
  const { countHint } = await countHints();
  const live = session as Session;
  const hint = countHint(text, types, declared, params.length, kind === "write");
  const named = live.n !== undefined && live.tx === undefined ? hint : undefined;
  if (kind === "write") {
    const timeout = live.timeouts?.statement;
    const base =
      timeout === undefined
        ? { route: "primary" as const }
        : { route: "primary" as const, timeout };
    const options = (named === undefined ? base : { ...base, named }) as ExecuteOptions;
    const watched = live.o !== undefined || live.q !== undefined;
    const observe: readonly WriteObserveMeta[] | undefined = watched
      ? [
          {
            table,
            op: "raw",
            tenant: null,
            settings: settingNames(live.settings),
            source: "raw",
            ...(trust !== undefined ? { tag: `trusted: ${trust}` } : {}),
            ...(/\breturning\b/i.test(text) ? { returning: true as const } : {}),
          },
        ]
      : undefined;
    const results = await runWrite(
      live,
      [{ text, params: params as readonly WireValue[] }],
      options,
      undefined,
      observe,
    );
    const result = results[0];
    if (result === undefined) {
      throw new OkmError("OKM1120", "A raw write returned no result.", {
        fix: { summary: "The statement runner returns one result per statement." },
      });
    }
    return counted(result.rows.length);
  }
  const timeout = live.timeouts?.statement;
  const options =
    timeout === undefined && named === undefined
      ? undefined
      : ({
          ...(timeout === undefined ? {} : { timeout }),
          ...(named === undefined ? {} : { named }),
        } as ExecuteOptions);
  const result = await live.pool.execute(text, params as readonly WireValue[], options);
  if (live.hookm !== undefined && result.notices.length > 0) notices(live.hookm, result.notices);
  return counted(result.rows.length);
}

function counted(length: number): { readonly length: number } {
  return Object.freeze({ length });
}

async function executeRead(
  session: Session,
  statement: RawLockStatement,
  params: readonly (string | null)[],
  named: NamedHint | undefined,
): Promise<ExecuteResult> {
  try {
    const timeout = session.timeouts?.statement;
    const options =
      timeout === undefined && named === undefined
        ? undefined
        : ({
            ...(timeout === undefined ? {} : { timeout }),
            ...(named === undefined ? {} : { named }),
          } as ExecuteOptions);
    const result = await session.pool.execute(
      statement.sql,
      params as readonly WireValue[],
      options,
    );
    if (session.hookm !== undefined && result.notices.length > 0) {
      notices(session.hookm, result.notices);
    }
    return result;
  } catch (error) {
    return settleCall(session, error);
  }
}

function decodeRows(
  session: Session,
  columns: Columns,
  rows: readonly (readonly (string | null)[])[],
): readonly unknown[] {
  const out: unknown[] = [];
  for (const wire of rows) {
    if (wire.length !== columns.length) {
      throw stale(
        session,
        `The statement returned ${String(wire.length)} columns and the lock has ${String(columns.length)}.`,
      );
    }
    const row: Record<string, unknown> = {};
    for (let index = 0; index < columns.length; index += 1) {
      const column = columns[index];
      if (column === undefined) continue;
      const text = wire[index];
      let value: unknown = null;
      if (text !== null && text !== undefined) {
        try {
          value = column.decode === undefined ? text : column.decode(text);
        } catch (error) {
          // A bigint past 2^53 in number mode is the data, not a lock that no longer fits.
          if (
            error instanceof OkmError &&
            error.code === "OKM1210" &&
            column.pgType === "bigint" &&
            error.message.includes("when as is number")
          ) {
            throw new OkmError("OKM1210", `Column ${column.name}: ${error.message}`, {
              fix: error.fix,
              cause: error,
              ...(session.http !== undefined ? { http: session.http } : {}),
            });
          }
          throw stale(session, `Column ${column.name} did not decode as ${column.pgType}.`, error);
        }
      }
      if (column.name === "__proto__") {
        Object.defineProperty(row, column.name, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        row[column.name] = value;
      }
    }
    out.push(row);
  }
  return out;
}

function refuse(session: Session, code: string, message: string, fix: string): OkmError {
  return new OkmError(code, message, withHttp(session.http, { fix: { summary: fix } }));
}

function stale(session: Session, message: string, cause?: unknown): OkmError {
  return new OkmError("OKM1601", message, {
    fix: { summary: RAW_STALE.fix },
    ...(cause !== undefined ? { cause } : {}),
    ...(session.http !== undefined ? { http: session.http } : {}),
  });
}
