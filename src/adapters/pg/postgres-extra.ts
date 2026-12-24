/**
 * Pool operations a read does not use: checkout, describe, and stream.
 *
 * Loaded on the first reserve, batch, describe, stream, or queued acquire.
 */

import postgres, { type ISql, type ReservedSql, type Sql } from "postgres";

import type {
  DescribeResult,
  DriverConnection,
  ExecuteOptions,
  ExecuteResult,
  Statement,
  TransactionOutcome,
  WireValue,
} from "../../contracts/driver.js";
import { isConnectionLost } from "../../contracts/connection.js";
import { timedOut } from "../error.js";
import { driverErrors, mapFailure, rejectClosed } from "../failure.js";
import { runCall, type Names, type Watch } from "./call.js";
import {
  asText,
  PgSession,
  type Canceller,
  type Counters,
  type NoticeBuffer,
  type PostgresJsConfig,
} from "./postgresjs.js";
import { OUTCOME_SQL, outcomeOf } from "./outcome.js";
import { joinCommit, joinUnit, markDiscard } from "./reserved.js";
import { resultFrom, rowsFrom } from "./result.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let batchModule: Promise<typeof import("./batch.js")> | undefined;

const RESET_ALL = "RESET ALL";
const UNLOCK = "SELECT pg_advisory_unlock_all()";

/** Ignores a result. One function keeps the minified adapter under its gate. */
function discard(): void {}

/** State `open` shares with a checkout. */
export type HeldPool = {
  readonly sql: Sql;
  readonly acquireMs: number | undefined;
  readonly counters: Counters;
  readonly isClosed: () => boolean;
  readonly notices: NoticeBuffer;
  readonly names: Names | undefined;
  readonly poolInflight: Set<Canceller>;
  /** The path every connection started with, put back when a reserved one is released. */
  readonly searchPath: string | undefined;
};

/**
 * Checks out one connection and clears it on release.
 *
 * @param pool - The open pool
 * @param timeoutMs - Deadline for the checkout
 * @param ownsBatch - The caller runs one batch and releases the connection next, so the batch may
 *   join its commit with the release. A reserved connection passes `false`.
 * @returns A connection the caller must release
 */
export async function checkout(
  pool: HeldPool,
  timeoutMs?: number,
  ownsBatch = false,
): Promise<DriverConnection> {
  if (pool.isClosed()) return rejectClosed();
  const reserved = await reserveConnection(
    pool.sql,
    pool.acquireMs,
    pool.counters,
    timeoutMs,
    pool.searchPath,
  );
  pool.counters.reserved += 1;
  const local = new Set<Canceller>();
  const session = new PgSession(
    reserved,
    pool.counters,
    "reserved",
    local,
    pool.isClosed,
    pool.poolInflight,
    pool.notices,
    pool.names,
  );
  let released = false;
  const lost = { on: false };
  let limit = timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : 0;
  const remember = (timeout: number | undefined): void => {
    if (timeout !== undefined && timeout > 0) limit = timeout;
  };
  const guard = <T>(run: () => Promise<T>): Promise<T> =>
    lost.on
      ? rejectClosed()
      : run().catch((error: unknown) => {
          if (isConnectionLost(error)) lost.on = true;
          throw error;
        });
  // Set when a joined commit already cleared the session. Any later statement clears it.
  let cleaned = false;
  const cleared = (): void => {
    session.abandon();
    cleaned = true;
  };
  const joined = { text: `COMMIT; ${releaseText(pool.searchPath)}`, cleared };
  const connection: DriverConnection = {
    execute: (text, params, options) => {
      cleaned = false;
      remember(options?.timeout);
      return guard(() =>
        runCall(pool.isClosed(), options, (watch) => session.query(text, params, watch)),
      );
    },
    batch: (statements, options) => {
      cleaned = false;
      remember(options?.timeout);
      return guard(() =>
        runCall(pool.isClosed(), options, async (watch: Watch | undefined) => {
          const { runAtomicBatch } = await (batchModule ??= import("./batch.js"));
          return runAtomicBatch(session, statements, watch, ownsBatch ? joined : undefined);
        }),
      );
    },
    cancel() {
      session.cancel();
    },
    async release() {
      if (released) return;
      released = true;
      const ms = limit;
      try {
        // A connection that was sent a cancel is closed, not reset: the server rolls back what is open.
        if (!lost.on && !cleaned && session.retired.size === 0)
          await deadline(ms, () => resetConnection(reserved, session.depth(), pool.searchPath));
      } catch {
        lost.on = true;
      } finally {
        pool.counters.reserved = Math.max(0, pool.counters.reserved - 1);
        // A closed connection is already back in the driver's closed list. Releasing it would put it
        // in the open list, and the next statement would write to a socket that is gone.
        // The fatal ErrorResponse can still be sitting on that connection and is delivered to the
        // next query. A discarded statement consumes it. The call timeout covers that wait.
        if (lost.on) await deadline(ms, () => pool.sql.unsafe("select 1")).catch(discard);
        else {
          for (const sent of session.retired) void sent.close();
          reserved.release();
        }
      }
    },
  };
  markDiscard(connection, () => {
    session.cancel();
  });
  joinUnit(
    connection,
    pool.searchPath,
    (statements, options, failed, last) => {
      cleaned = false;
      remember(options?.timeout);
      return guard(() =>
        runCall(pool.isClosed(), options, (watch) =>
          sendBatch(reserved, pool, session.retired, statements, watch, failed, last),
        ),
      );
    },
    cleared,
  );
  return joinCommit(connection, joined.text, cleared);
}

/** The OID of `unknown`, so a parameter is not described before it is sent (`postgresjs.ts`). */
const UNKNOWN = 705;

/**
 * Sends the statements with `sql.batch`: one round trip and one `Sync`, so the server skips
 * everything after the first failure. Every statement is unnamed.
 *
 * @param sql - The reserved connection
 * @param pool - Notices and counters
 * @param retired - Connections the release closes because a cancel was sent to them
 * @param statements - Statements in order
 * @param watch - Deadline, when there is one
 * @param failed - Receives the index of the statement the server refused
 * @param last - The result that carries the unit's notices
 * @returns One result per statement
 */
async function sendBatch(
  sql: ReservedConnection,
  pool: HeldPool,
  retired: PgSession["retired"],
  statements: readonly Statement[],
  watch: Watch | undefined,
  failed: ((index: number) => void) | undefined,
  last: number,
): Promise<readonly ExecuteResult[]> {
  const start = pool.notices.start();
  // The types know only the queries the builder returns, not their `values()` form.
  const pending = sql.batch(
    statements.map(({ text, params }) =>
      asText(
        sql.unsafe(
          text,
          (params ?? []).map((value) =>
            value === null || typeof value === "string" ? sql.typed(value, UNKNOWN) : value,
          ) as unknown as string[],
          // Extended protocol for `begin` and `commit` too: a simple query would end the unit.
          { simple: false, prepare: false },
        ),
      ),
    ) as never,
  ) as unknown as Canceller & Promise<unknown[]>;
  const onAbort = (): void => {
    const connection = (pending as { connection?: { close(): unknown } }).connection;
    if (connection !== undefined) retired.add(connection);
    pending.cancel();
  };
  pool.counters.reservedBusy += 1;
  if (watch !== undefined) watch.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const values = await (watch === undefined ? pending : settleAfterCancel(pending, watch));
    const why = watch?.reason();
    if (watch !== undefined && why !== undefined) return await classify(why, watch);
    const notices = pool.notices.since(start);
    return values.map((value, at) => resultFrom(value, at === last ? notices : []));
  } catch (error) {
    const at: unknown = (error as { index?: unknown }).index;
    if (typeof at === "number") {
      failed?.(at);
      const statement = statements[at];
      if (statement !== undefined && !("query" in (error as object)))
        Reflect.set(error as object, "query", statement.text);
    }
    if (watch !== undefined) return await classify(placed(error, sql), watch);
    return await mapFailure(placed(error, sql)).then((mapped) => {
      throw mapped;
    });
  } finally {
    pool.counters.reservedBusy = Math.max(0, pool.counters.reservedBusy - 1);
    watch?.signal.removeEventListener("abort", onAbort);
  }
}

export async function describe(
  sql: ISql,
  text: string,
  params?: readonly WireValue[],
): Promise<DescribeResult> {
  const d = await sql.unsafe(text, asParams(params), { prepare: true }).describe();
  const fields = d.columns.map((c) => ({
    name: c.name,
    typeOid: c.type,
    tableOid: c.table,
    attnum: c.number,
  }));
  return {
    columns: fields.map((c) => c.name),
    parameterCount: d.types.length,
    parameters: d.types,
    fields,
  };
}

export async function* stream(
  sql: ISql,
  text: string,
  params?: readonly WireValue[],
): AsyncIterable<readonly (readonly WireValue[])[]> {
  const rows = asText(sql.unsafe(text, asParams(params)));
  for await (const chunk of rows.cursor(64)) yield rowsFrom(chunk);
}

type ReservedConnection = ReservedSql;

/**
 * Settles `run` when `ms` elapses.
 *
 * A positive `ms` cancels the driver operation and rejects with `timeout`.
 * `0` waits for the operation. A value that arrives after the deadline is
 * released when it is a connection.
 *
 * @param ms - Deadline in milliseconds. `0` waits as long as the driver does
 * @param run - Driver operation
 * @returns The operation's value
 */
export function deadline<T>(ms: number, run: () => Promise<T>): Promise<T> {
  if (ms <= 0) return run();
  return new Promise<T>((resolve, reject) => {
    let ended = false;
    const pending = run() as Promise<T> & { cancel?: () => void };
    const timer = setTimeout(() => {
      pending.cancel?.();
      if (ended) return;
      ended = true;
      reject(timedOut());
    }, ms);
    void pending.then(
      (value) => {
        clearTimeout(timer);
        if (ended) {
          (value as { release?: () => void }).release?.();
          return;
        }
        ended = true;
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (ended) return;
        ended = true;
        reject(error);
      },
    );
  });
}

/**
 * Checks out one connection, runs one batch, and releases it.
 *
 * The call timeout covers acquiring the connection and clearing it on release.
 *
 * @param pool - The open pool
 * @param statements - Statements in order
 * @param options - Call timeout and signal
 * @returns One result per statement
 */
export async function runBatch(
  pool: HeldPool,
  statements: readonly Statement[],
  options: ExecuteOptions | undefined,
): Promise<readonly ExecuteResult[]> {
  const connection = await checkout(pool, options?.timeout, true);
  try {
    return await connection.batch(statements, options);
  } finally {
    await connection.release();
  }
}

function reserveConnection(
  sql: Sql,
  acquireMs: number | undefined,
  counters: Counters,
  callMs: number | undefined,
  searchPath: string | undefined,
): Promise<ReservedConnection> {
  counters.waiting += 1;
  let settled = false;
  const finish = (): void => {
    counters.waiting = Math.max(0, counters.waiting - 1);
  };
  return new Promise((resolve, reject) => {
    const timer =
      acquireMs === undefined
        ? undefined
        : setTimeout(() => {
            if (settled) return;
            settled = true;
            finish();
            void driverErrors().then((errors) => {
              reject(errors.acquireTimeout());
            });
          }, acquireMs);
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      finish();
      fn();
    };
    void deadline(callMs !== undefined && callMs > 0 ? callMs : 0, () => sql.reserve()).then(
      (connection) => {
        if (settled) {
          void resetConnection(connection, 0, searchPath)
            .catch(discard)
            .finally(() => {
              connection.release();
            });
          return;
        }
        done(() => {
          resolve(connection);
        });
      },
      (error: unknown) => {
        done(() => {
          void mapFailure(error).then(reject);
        });
      },
    );
  });
}

/** The release statements as one message. */
function releaseText(searchPath: string | undefined): string {
  return searchPath === undefined
    ? `${RESET_ALL}; ${UNLOCK}`
    : `${RESET_ALL}; SELECT set_config('search_path', '${searchPath.replaceAll("'", "''")}', false); ${UNLOCK}`;
}

async function resetConnection(
  sql: ISql,
  depth: number,
  searchPath: string | undefined,
): Promise<void> {
  if (depth > 0) await sql.unsafe("ROLLBACK").catch(discard);
  const clear = async (): Promise<void> => {
    await sql.unsafe(releaseText(searchPath));
  };
  try {
    await clear();
  } catch {
    await sql.unsafe("ROLLBACK").catch(discard);
    await clear();
  }
}

const asParams = (params?: readonly WireValue[]): string[] => (params ?? []) as unknown as string[];

type Gate = {
  enter(): void;
  leave(): void;
};

/**
 * Keeps sockets referenced until `release` finishes.
 *
 * The caller has already entered `gate`. A second `release` does not change
 * the count. Checkout failure leaves the gate.
 *
 * @param gate - Refcount already entered for this checkout
 * @param checkout - Reserves the connection
 * @returns The connection, with release counted once
 */
export async function holdCheckout<T extends { release(): Promise<void> }>(
  gate: Gate,
  checkout: () => Promise<T>,
): Promise<T> {
  try {
    const connection = await checkout();
    let released = false;
    const release = connection.release.bind(connection);
    connection.release = () =>
      released ? Promise.resolve() : ((released = true), release().finally(() => gate.leave()));
    return connection;
  } catch (error) {
    gate.leave();
    throw error;
  }
}

/**
 * Keeps sockets referenced for as long as the listener is active.
 *
 * The caller has already entered `gate`.
 *
 * @param gate - Listener refcount already entered
 * @param start - Subscribes and returns the stop function
 * @returns A stop function that can be called again
 */
export async function holdListener(
  gate: Gate,
  start: () => Promise<() => Promise<void>>,
): Promise<() => Promise<void>> {
  try {
    const stop = await start();
    let stopped = false;
    return async () => {
      if (stopped) return;
      stopped = true;
      await stop().finally(() => {
        gate.leave();
      });
    };
  } catch (error) {
    gate.leave();
    throw error;
  }
}

/**
 * Finishes a query that can be aborted by a signal or a timeout.
 *
 * The caller has already tracked `pending` and attached `onAbort`.
 *
 * @param pending - The in-flight statement
 * @param watch - Abort signal and the reason it fired
 * @param onAbort - Listener the caller attached
 * @param ctx - Notice slice and the session counters the plain path also uses
 * @param acquireMs - Queue deadline, when the call may still be waiting for a connection
 * @returns The wire result, or a rejected driver error
 */
export function watchQuery(
  pending: Canceller & Promise<unknown>,
  watch: Watch,
  onAbort: () => void,
  ctx: {
    readonly start: number;
    readonly text: string;
    readonly notices: NoticeBuffer;
    leave(): void;
    note(text: string): void;
    readonly sql: ISql;
    untrack(pending: Canceller): void;
  },
  acquireMs?: number,
): Promise<ExecuteResult> {
  const done = (): void => {
    ctx.leave();
    ctx.untrack(pending);
    watch.signal.removeEventListener("abort", onAbort);
  };
  const result = pending.then(
    (value) => {
      done();
      const why = watch.reason();
      if (why === "timeout" || why === "cancelled") return classify(why, watch);
      ctx.note(ctx.text);
      return resultFrom(value, ctx.notices.since(ctx.start));
    },
    (error: unknown) => {
      done();
      if (acquireMarked.has(pending)) return acquireFailure();
      return classify(placed(error, ctx.sql), watch);
    },
  );
  if (acquireMs !== undefined) armAcquire(pending, acquireMs);
  return settleAfterCancel(result, watch);
}

/**
 * How long a call waits for the driver to confirm a cancel before it settles itself.
 *
 * postgres.js 4 describes a statement that has parameters before it runs
 * it. A statement that waits on a lock inside that describe is not
 * canceled: the driver halts it and answers only when the server does. The
 * statement never runs, so the caller can have its answer at the deadline.
 */
const CANCEL_GRACE_MS = 250;

function settleAfterCancel<T>(result: Promise<T>, watch: Watch): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = new Promise<never>((_, reject) => {
    const arm = (): void => {
      timer = setTimeout(() => {
        classify(watch.reason() ?? "cancelled", watch).catch(reject);
      }, CANCEL_GRACE_MS);
    };
    if (watch.signal.aborted) arm();
    else watch.signal.addEventListener("abort", arm, { once: true });
  });
  return Promise.race([result, early]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

const acquireMarked = new WeakSet<object>();

/**
 * Runs a query that may still be waiting behind a reserved connection.
 *
 * The deadline cancels the query only when postgres.js has not handed it to a
 * connection. The caller maps that cancel to OKM1846.
 *
 * @param pending - The driver query
 * @param ms - `timeouts.acquire`, or the 10 second default
 * @param ok - Builds the result after a successful query
 * @returns The wire result, or a rejected error
 */
export function bound(
  pending: Canceller & Promise<unknown>,
  ms: number,
  ok: (value: unknown) => ExecuteResult,
): Promise<ExecuteResult> {
  const result = pending.then(ok, (error: unknown) => {
    if (acquireMarked.has(pending)) return acquireFailure();
    return mapFailure(error).then((mapped) => {
      throw mapped;
    });
  });
  armAcquire(pending, ms);
  return result;
}

/**
 * Cancels a postgres.js query that is still queued when `ms` elapses.
 *
 * Called after the query is submitted. One microtask later, a query that
 * already has a connection is left alone. postgres.js 4 sets `connection` before it sends.
 * That means the statement was sent.
 *
 * @param pending - The driver query
 * @param ms - `timeouts.acquire`, or the 10 second default
 */
export function armAcquire(pending: Canceller & Promise<unknown>, ms: number): void {
  queueMicrotask(() => {
    if (queryStarted(pending)) return;
    const timer = setTimeout(() => {
      if (queryStarted(pending)) return;
      acquireMarked.add(pending);
      void (pending.cancel() as unknown as null | Promise<void>)?.catch(() => undefined);
    }, ms);
    timer.unref();
    const stop = (): void => {
      clearTimeout(timer);
    };
    void pending.then(stop, stop);
  });
}

function queryStarted(query: object): boolean {
  const queued = query as { state?: unknown; connection?: unknown };
  return queued.state != null || queued.connection != null;
}

/**
 * Puts the pool's host and port on a connect timeout.
 *
 * postgres.js builds that error from a socket that has neither.
 *
 * @param error - Caught value
 * @param sql - The pool client
 * @returns `error`
 */
export function placed(error: unknown, sql: ISql): unknown {
  if (typeof error !== "object" || error === null) return error;
  if (Reflect.get(error, "code") !== "CONNECT_TIMEOUT") return error;
  const options = (sql as { options?: { host?: string[]; port?: number[] } }).options;
  const host = options?.host?.[0];
  if (host !== undefined) Object.assign(error, { address: host, port: options?.port?.[0] });
  return error;
}

function acquireFailure(): Promise<never> {
  return driverErrors().then((mod) => Promise.reject(mod.acquireTimeout()));
}

async function classify(error: unknown, watch: Watch): Promise<never> {
  const errors = await driverErrors();
  if (error instanceof errors.DriverError) throw error;
  const why = typeof error === "string" ? error : watch.reason();
  const cause = typeof error === "string" ? undefined : error;
  if (why === "timeout") throw errors.timedOut(cause);
  if (why === "cancelled" || errors.errorField(error, "code") === "57014") {
    throw errors.cancelled(cause);
  }
  throw errors.mapDriverError(error);
}

/**
 * Asks the server whether a transaction committed, on a connection of its own.
 *
 * One client with one connection, closed before this returns. `timeoutMs` bounds the connect and
 * the whole question.
 *
 * @param url - The pool's endpoint
 * @param ssl - The pool's TLS option
 * @param id - The transaction id read before COMMIT
 * @param timeoutMs - Longest the question may take
 * @returns The outcome. A connection or protocol failure rejects
 */
export async function outcome(
  url: string,
  ssl: PostgresJsConfig["ssl"],
  id: string,
  timeoutMs: number,
  channelBinding?: PostgresJsConfig["channelBinding"],
): Promise<TransactionOutcome> {
  const sql = postgres(url, {
    max: 1,
    prepare: false,
    idle_timeout: 0,
    connect_timeout: timeoutMs / 1_000,
    connection: { application_name: "okmodel" },
    ...(ssl !== undefined ? { ssl } : {}),
    ...(channelBinding !== undefined ? { channel_binding: channelBinding } : {}),
  });
  try {
    const rows = await deadline(timeoutMs, () => sql.unsafe(OUTCOME_SQL, [id]).values());
    return outcomeOf(rows[0]?.[0]);
  } finally {
    await sql.end({ timeout: 0 }).catch(discard);
  }
}
