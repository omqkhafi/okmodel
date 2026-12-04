/**
 * Pool operations a read does not use: checkout, describe, and stream.
 *
 * Loaded on the first reserve, batch, describe, stream, or queued acquire.
 */

import type { Sql } from "postgres";

import type {
  DescribeResult,
  DriverConnection,
  ExecuteOptions,
  ExecuteResult,
  Statement,
  WireValue,
} from "../../contracts/driver.js";
import { isConnectionLost } from "../../contracts/connection.js";
import { DriverError, timedOut } from "../error.js";
import { driverErrors, mapFailure, rejectClosed } from "../failure.js";
import { runCall, type Watch } from "./call.js";
import { PgSession, type Canceller, type Counters, type NoticeBuffer } from "./postgresjs.js";
import { joinCommit } from "./reserved.js";
import { resultFrom, rowsFrom } from "./result.js";

const RESET_ALL = "RESET ALL";
const UNLOCK = "SELECT pg_advisory_unlock_all()";

/** Ignores a result. One function keeps the minified adapter under its gate. */
function discard(): void {}

type Lost = {
  on: boolean;
  /** Rejects the reset or drain that is using this reserved connection. */
  stop: () => void;
};

/** State `open` shares with a checkout. */
export type HeldPool = {
  readonly sql: Sql;
  readonly acquireMs: number | undefined;
  readonly counters: Counters;
  readonly isClosed: () => boolean;
  readonly notices: NoticeBuffer;
  readonly named: boolean;
  readonly poolInflight: Set<Canceller>;
  /** The path every connection started with, put back when a reserved one is released. */
  readonly searchPath: string | undefined;
};

/**
 * Checks out one connection and clears it on release.
 *
 * @param pool - The open pool
 * @returns A connection the caller must release
 */
export async function checkout(pool: HeldPool, timeoutMs?: number): Promise<DriverConnection> {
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
    pool.named,
  );
  let released = false;
  // postgres.js queues a small write with setImmediate. nextWrite then calls
  // socket.write. After closed() sets the socket to null, that timer throws
  // outside the query promise. The close handler sets `lost` before the next
  // statement, savepoint, or COMMIT, so that write is never scheduled.
  const lost = { on: false, stop: discard };
  arm(reserved, lost);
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
          const { runAtomicBatch } = await import("./batch.js");
          return runAtomicBatch(session, statements, watch);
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
        if (!lost.on && !cleaned)
          await deadline(
            ms,
            () => resetConnection(reserved, session.depth(), pool.searchPath),
            lost,
          );
      } catch {
        lost.on = true;
      } finally {
        pool.counters.reserved = Math.max(0, pool.counters.reserved - 1);
        // A closed connection is already back in the driver's closed list. Releasing it would put it
        // in the open list, and the next statement would write to a socket that is gone.
        // The fatal ErrorResponse can still be sitting on that connection and is delivered to the
        // next query. A discarded statement consumes it. The call timeout covers that wait.
        if (lost.on) await deadline(ms, () => pool.sql.unsafe("select 1"), pool.sql).catch(discard);
        else reserved.release();
      }
    },
  };
  return joinCommit(connection, `COMMIT; ${releaseText(pool.searchPath)}`, () => {
    session.abandon();
    cleaned = true;
  });
}

export async function describe(
  sql: Sql,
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
  sql: Sql,
  text: string,
  params?: readonly WireValue[],
): AsyncIterable<readonly (readonly WireValue[])[]> {
  for await (const chunk of sql.unsafe(text, asParams(params)).cursor(64)) yield rowsFrom(chunk);
}

type ReservedConnection = Sql & {
  release(): void;
};

type Wait = { s: () => void; a: () => void };

type Opts = {
  readonly max: number;
  onclose?: (id: number) => void;
  q?: Set<Wait>;
  n?: Set<number>;
};

/**
 * Waits for one pool.
 *
 * postgres.js calls `options.onclose(id)`. A wait with no call timeout is
 * rejected only after every slot has closed. One close retries a queued
 * reserve, because the driver takes that reserve off its queue and drops it.
 * A wait on a reserved connection uses that connection's own `onclose`.
 *
 * @param sql - The pool client
 * @returns Pool options, or `undefined` for a reserved connection
 */
function poolWaits(sql: Sql): Opts | undefined {
  const options = (sql as { options?: Opts }).options;
  if (options === undefined || options.q !== undefined) return options;
  const q = new Set<Wait>();
  const n = new Set<number>();
  options.q = q;
  options.n = n;
  options.onclose = (id: number) => {
    n.add(id);
    if (n.size < options.max) {
      queueMicrotask(() => {
        for (const w of q) w.a();
      });
      return;
    }
    n.clear();
    for (const w of q) w.s();
    q.clear();
  };
  return options;
}

/**
 * Settles `run` when `ms` elapses, the reserved connection closes, or every
 * slot in the pool has closed.
 *
 * A positive `ms` rejects with `timeout` and does not use the pool close hook.
 * `link` is the reserved connection's lost flag, or the pool client.
 *
 * @param ms - Deadline in milliseconds. `0` waits for a close
 * @param run - Driver operation
 * @param link - Connection flag, or the pool client when the wait has no connection
 * @returns The operation's value
 */
export function deadline<T>(ms: number, run: () => Promise<T>, link?: Lost | Sql): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let off = discard;
  const slot = link !== undefined && "stop" in link ? link : undefined;
  const pool = slot === undefined && link !== undefined ? poolWaits(link as Sql) : undefined;
  let ended = false;
  return new Promise<T>((resolve, reject) => {
    const fail = (error: unknown): void => {
      if (ended) return;
      ended = true;
      reject(error);
    };
    const stop = (): void => {
      fail(new DriverError("Connection closed", { sqlstate: "08006" }));
    };
    if (slot !== undefined) slot.stop = stop;
    const go = (): void => {
      const pending = run() as Promise<T> & { cancel?: () => void };
      if (ms > 0 && timer === undefined) {
        timer = setTimeout(() => {
          pending.cancel?.();
          fail(timedOut());
        }, ms);
      }
      void pending.then((value) => {
        if (ended) {
          (value as { release?: () => void }).release?.();
          return;
        }
        ended = true;
        pool?.n?.clear();
        resolve(value);
      }, fail);
    };
    if (ms === 0 && pool?.q !== undefined) {
      let used = false;
      const wait: Wait = {
        s: stop,
        a() {
          if (used || ended) return;
          used = true;
          go();
        },
      };
      pool.q.add(wait);
      off = () => pool.q?.delete(wait);
    }
    go();
  }).finally(() => {
    clearTimeout(timer);
    if (slot !== undefined) slot.stop = discard;
    off();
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
  const connection = await checkout(pool, options?.timeout);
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
    void deadline(callMs !== undefined && callMs > 0 ? callMs : 0, () => sql.reserve(), sql).then(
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
  sql: Sql,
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

/**
 * Sets `lost` when the reserved socket closes.
 *
 * The first statement installs `onclose`. Later statements see the flag
 * before they write.
 *
 * @param sql - Reserved connection
 * @param lost - Set when that socket closes
 */
function arm(sql: Sql, lost: Lost): void {
  const unsafe = sql.unsafe.bind(sql);
  sql.unsafe = ((text: string, params?: unknown, options?: object) =>
    unsafe(
      text,
      params as never,
      {
        ...options,
        onexecute(connection: { onclose: (() => void) | null }) {
          connection.onclose = () => {
            lost.on = true;
            lost.stop();
          };
        },
      } as never,
    )) as Sql["unsafe"];
}

/** @inheritdoc */
export const watchReserved = arm;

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
    readonly sql: Sql;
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
  return result;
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

type LivePool = { on: boolean; sql: Sql; m(): Sql };

/**
 * Damage control for a postgres.js null-socket write (B-02).
 *
 * The pool module registers the listener. This body stays off the startup
 * graph. A closed pipe exits. A null-socket `TypeError` rebuilds open pools.
 *
 * @param error - The uncaught exception
 * @param pools - Pools this process opened
 */
export function onUncaught(error: unknown, pools: readonly LivePool[]): void {
  if (closedPipe(error)) {
    process.exit(process.exitCode ?? 1);
  }
  if (error instanceof TypeError && /socket\.write|reading 'write'/.test(error.message)) {
    for (const pool of pools) {
      if (!pool.on) continue;
      const prev = pool.sql;
      pool.m();
      void prev.end({ timeout: 0 }).catch(() => undefined);
    }
    return;
  }
  console.error(error);
  process.exitCode = 1;
}

function closedPipe(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}

/**
 * Cancels a postgres.js query that is still queued when `ms` elapses.
 *
 * Called after the query is submitted. One microtask later, a query that
 * already has a connection is left alone. 3.4.9 sets `state` before it writes.
 * 4.1.1 sets `connection` before it sends. Either means the statement was sent.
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
export function placed(error: unknown, sql: Sql): unknown {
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
