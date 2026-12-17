/**
 * Reserved connections for Bun.sql.
 *
 * Loaded on the first reserve, batch, stream, or dead connection. A read that
 * succeeds does not use it.
 */

import type { ReservedSQL, SQL } from "./bun-sql.js";

import { isConnectionFailure } from "../../contracts/connection.js";
import type {
  DriverConnection,
  ExecuteOptions,
  TransactionOutcome,
  WireValue,
} from "../../contracts/driver.js";
import { DriverError } from "../error.js";
import { driverErrors, mapFailure, rejectClosed } from "../failure.js";
import { closeWithin } from "./bun-close.js";
import { closedSocketError, isBunClosedMessage } from "./bun-closed.js";
import { runCall, type Watch } from "./call.js";
import { noTimeout } from "./no-inflight-timeout.js";
import { OUTCOME_SQL, outcomeOf } from "./outcome.js";
import { send, type BunSqlConfig, type Counters, type HeldPool } from "./bunsql.js";
import {
  commitResetText,
  joinCommit,
  markDiscard,
  refuseWhenLost,
  resetSession,
  type Lost,
} from "./reserved.js";
import { cursorStream } from "./cursor.js";
import { WireSession } from "./session.js";

/**
 * Bun.sql's wrapper is gone.
 *
 * The text carries no SQLSTATE. A closed socket (`Connection closed`) is not
 * this: that one still dials on the same client.
 *
 * @param error - A rejection from `Bun.SQL`
 * @returns `true` when the client cannot serve another statement
 */
export function bunWrapperDead(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === "connection must be a PostgresSQLConnection") return true;
  return (
    error.cause instanceof Error &&
    error.cause.message === "connection must be a PostgresSQLConnection"
  );
}

/**
 * Checks out one connection for a reserve, batch, or stream.
 *
 * A timeout is OKM1846. A closed socket is stamped 08006 here so a reserve
 * that fails before the reserved-handle guard still classifies as
 * unavailable. Kept off the shared mapper so the postgres.js bundle does not
 * carry Bun's text.
 *
 * @param sql - Pool client
 * @param acquireMs - Wait ceiling, when one was set
 * @param counters - Pool occupancy
 * @param replaceDead - Builds a replacement after the wrapper dies
 * @returns The reserved client
 */
export async function reserve(
  sql: SQL,
  acquireMs: number | undefined,
  counters: Counters,
  replaceDead?: (dead: SQL) => SQL | undefined,
): Promise<ReservedSQL> {
  counters.waiting += 1;
  try {
    try {
      return await take(sql, acquireMs);
    } catch (error) {
      const next = bunWrapperDead(error) ? replaceDead?.(sql) : undefined;
      if (next === undefined || next === sql) throw error;
      return await take(next, acquireMs);
    }
  } catch (error) {
    if (isAbort(error)) {
      const errors = await driverErrors();
      throw errors.acquireTimeout();
    }
    const closed = closedSocketError(error);
    if (closed !== error) throw closed;
    throw await mapFailure(error);
  } finally {
    counters.waiting = Math.max(0, counters.waiting - 1);
  }
}

function take(sql: SQL, acquireMs: number | undefined): Promise<ReservedSQL> {
  if (acquireMs === undefined) return sql.reserve();
  return sql.reserve({ signal: AbortSignal.timeout(acquireMs) });
}

/**
 * Returns a reserved handle to Bun's pool.
 *
 * @param reserved - The handle to release
 */
export function releaseReserved(reserved: ReservedSQL): Promise<void> {
  const done: unknown = reserved.release();
  return done instanceof Promise ? done.then(() => undefined) : Promise.resolve();
}

function isAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}

/**
 * Drops a dead pooled socket, then runs `again` once when that is safe.
 *
 * A `57P01` or a socket Bun has already closed is evicted before another
 * statement can take it. Only a statement whose caller set `replay` is tried
 * once more, and only when `depth` is 0. The text is never read: the caller
 * declared a typed read, because a `select` can call a function that writes.
 * A raw pool retries only when the socket had already closed, or Bun rejected
 * the statement before the server saw it, so a query killed while it was
 * running is not started again. `again` does not pass through `recover`.
 *
 * @param sql - The pool
 * @param error - The failure from the first attempt
 * @param options - The call's options. `replay` is the caller's declaration of a typed read that may be sent again
 * @param depth - Open transaction depth. Above zero, an earlier command was sent
 * @param clientRead - The pool was opened for a client, so a statement marked `replay` is sent again after a lost query
 * @param closedDuring - `onclose` ran after this statement was sent
 * @param again - The same statement, on whatever connection the pool hands out next
 * @param replaceDead - Installs a new client when this one is wedged
 * @returns The retried result, or a rejection of `error`
 */
export async function recover<T>(
  sql: SQL,
  error: unknown,
  options: ExecuteOptions | undefined,
  depth: number,
  clientRead: boolean,
  closedDuring: boolean,
  again: () => Promise<T>,
  replaceDead?: (dead: SQL) => SQL | undefined,
): Promise<T> {
  if (!lostQuery(error)) throw error;
  await flushClosed(sql, replaceDead);
  // A SQLSTATE means the server ran the statement and ended it (57P01), even
  // when Bun reports the close first, as Bun 1.4.4 does.
  const answered = error instanceof DriverError && error.sqlstate !== undefined;
  const alreadyDead = (closedDuring && !answered) || socketClosed(error);
  if (options?.replay !== true || (!clientRead && !alreadyDead) || depth !== 0) throw error;
  try {
    return await again();
  } catch (next) {
    if (lostQuery(next)) await flushClosed(sql, replaceDead);
    throw next;
  }
}

/**
 * Spends a closed socket before the caller's statement is sent.
 *
 * @param sql - The pool
 * @param replaceDead - Installs a new client when this one is wedged
 */
export function drainClosed(sql: SQL, replaceDead?: (dead: SQL) => SQL | undefined): Promise<void> {
  return flushClosed(sql, replaceDead).then(() => undefined);
}

function lostQuery(error: unknown): boolean {
  return isConnectionFailure(error) || socketClosed(error);
}

function socketClosed(error: unknown): boolean {
  return error instanceof Error && bunClosed(error);
}

/**
 * Subscribes on one pooled connection.
 *
 * @param sql - The pool
 * @param closed - The pool is closed
 * @param channel - Notify channel
 * @param onNotify - Payload callback
 * @returns Stops the subscription
 */
export async function listen(
  sql: SQL,
  closed: boolean,
  channel: string,
  onNotify: (payload: string) => void,
): Promise<() => Promise<void>> {
  if (closed) return rejectClosed();
  const subscription = await sql.listen(channel, onNotify);
  return async () => {
    await subscription.unlisten();
  };
}

/**
 * Checks out one connection and clears it on release.
 *
 * A connection that is gone is neither reset nor returned to the pool: Bun.sql
 * has already dropped it. A reset or release failure after the caller's work
 * finished destroys the handle and does not fail the call.
 *
 * @param held - The pool and its counters
 * @param ownsBatch - The caller runs one batch and releases the connection next, so the batch may
 *   join its commit with the release. A reserved connection passes `false`.
 * @returns A connection the caller must release
 */
export async function checkout(
  held: HeldPool,
  ownsBatch = false,
): Promise<DriverConnection & { evict(): void }> {
  const { counters, isClosed } = held;
  if (isClosed()) return rejectClosed();
  const reserved = await reserve(held.sql, held.acquireMs, counters, held.replaceDead);
  counters.reserved += 1;
  const session = new WireSession(
    (text, params) => send(reserved, text, params),
    held.notices,
    isClosed,
    false,
    () => {
      counters.reservedBusy += 1;
    },
    () => {
      counters.reservedBusy = Math.max(0, counters.reservedBusy - 1);
    },
  );
  let lost: Lost = { on: false };
  // Snapshotted after the handle is reserved. A later close means this handle
  // may already be a new connection, without the transaction or the tenant GUC.
  const opened = held.closures();
  const reconnected = (): Promise<never> | undefined => {
    if (held.closures() === opened) return undefined;
    lost.on = true;
    return Promise.reject(new DriverError("Connection closed", { sqlstate: "08006" }));
  };
  const guard = <T>(run: () => Promise<T>): Promise<T> =>
    refuseWhenLost(lost, () =>
      run().catch((error: unknown) => {
        // A commit whose result never arrived is already `outcome_unknown`.
        // Its cause is the closed socket. Restamping that as 08006 would
        // report `unavailable` and drop the batch index (the cut-commit case).
        if (error instanceof DriverError && error.kind !== undefined) {
          if (error.kind === "outcome_unknown" || bunClosed(error)) lost.on = true;
          throw error;
        }
        // Bun.sql sends no code for a handle that is already gone. These two
        // texts are the whole signal. The stamp is a SQLSTATE, which is what
        // the classifier reads.
        if (error instanceof Error && bunClosed(error)) {
          // The wrapper is gone. Leaving the handle unmarked put it back in
          // the pool, and the next `begin` failed the same way (#433).
          lost.on = true;
          if (error instanceof DriverError && error.sqlstate === "08006") throw error;
          const message = isBunClosedMessage(error.message)
            ? error.message
            : error.cause instanceof Error && isBunClosedMessage(error.cause.message)
              ? error.cause.message
              : error.message;
          throw new DriverError(message, { cause: error, sqlstate: "08006" });
        }
        throw error;
      }),
    );
  let released = false;
  // Set when a joined commit already cleared the session. Any later statement clears it.
  let cleaned = false;
  const cleared = (): void => {
    session.abandon();
    cleaned = true;
  };
  const joined = { text: commitResetText(held.searchPath), cleared };
  const connection: DriverConnection & { evict(): void } = {
    execute: (text, params, options) => {
      cleaned = false;
      const refused = noTimeout(options);
      if (refused !== undefined) return refused;
      const gone = reconnected();
      if (gone !== undefined) return gone;
      return guard(() =>
        runCall(isClosed(), options, (watch) => session.query(text, params, watch)),
      );
    },
    batch: (statements, options) => {
      cleaned = false;
      const refused = noTimeout(options);
      if (refused !== undefined) return refused;
      const gone = reconnected();
      if (gone !== undefined) return gone;
      return guard(() =>
        runCall(isClosed(), options, async (watch: Watch | undefined) => {
          const { runAtomicBatch } = await import("./batch.js");
          return runAtomicBatch(session, statements, watch, ownsBatch ? joined : undefined);
        }),
      );
    },
    evict() {
      lost.on = true;
    },
    async release() {
      if (released) return;
      released = true;
      if (!lost.on && reportsClosed(reserved)) lost.on = true;
      try {
        if (!lost.on && !cleaned) await reset(session, reserved, held.searchPath);
        else if (session.depth() > 0 && !reportsClosed(reserved)) {
          // Marked lost while the handle still looks open. Clear the
          // transaction before Bun.sql puts the handle back in the pool.
          // A backend that is already gone rejects this and we destroy below.
          await reserved.unsafe("ROLLBACK").catch(() => undefined);
          session.abandon();
        }
      } catch {
        // A reset failure after COMMIT must not fail the call. Destroy the
        // handle; the statement or commit result already returned.
        lost.on = true;
      } finally {
        counters.reserved = Math.max(0, counters.reserved - 1);
        // A closed Bun.sql connection rejects the next statement with
        // "Connection closed". A discarded statement takes that rejection.
        if (lost.on) {
          // The slot has to be free before the pool can open a new connection.
          // Releasing a closed handle puts it back once; flush spends that failure.
          // `release()` can reject asynchronously. A discarded rejection is not
          // the caller's error, and it must not escape the process.
          dropReserved(reserved);
          // A pool probe while another checkout holds a session can land on that
          // backend. Drain only when we are the last reservation.
          if (counters.reserved === 0) await flushClosed(held.sql, held.replaceDead);
        } else {
          try {
            await releaseReserved(reserved);
          } catch {
            // Release itself failed: spend the closed socket so the pool can open another.
            dropReserved(reserved);
            if (counters.reserved === 0) await flushClosed(held.sql, held.replaceDead);
          }
        }
      }
    },
  };
  markDiscard(connection, () => {
    lost.on = true;
    // The server rolls back what is open when the socket ends. A statement still running gets a closed-socket error.
    void Promise.resolve(reserved.close()).catch(() => undefined);
  });
  return joinCommit(connection, joined.text, cleared);
}

/**
 * A reserved connection Bun has already closed.
 *
 * @param reserved - The handle about to be reused
 * @returns `true` when the handle reports itself closed
 */
/**
 * Returns a closed handle and discards the rejection.
 *
 * `release()` may throw, or reject later. Neither is the caller's error.
 *
 * @param reserved - The handle Bun.sql should drop
 */
function dropReserved(reserved: ReservedSQL): void {
  try {
    const done: unknown = reserved.release();
    if (done instanceof Promise) void done.catch(() => undefined);
  } catch {
    // Bun already dropped the handle.
  }
}

function reportsClosed(reserved: ReservedSQL): boolean {
  return Reflect.get(reserved, "closed") === true;
}

/**
 * Spends the one failure a closed Bun.sql socket reports, then stops.
 *
 * The next statement on that pool opens a new connection. Three tries cover
 * a socket that fails once and a second that is already open. Release clears
 * an open transaction before the handle returns to the pool, so this probe
 * cannot nest a later `begin` on a dirty session.
 *
 * @param sql - The pool
 * @returns `true` when a statement got a live connection
 */
async function flushClosed(
  sql: SQL,
  replaceDead?: (dead: SQL) => SQL | undefined,
): Promise<boolean> {
  let wedged = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await sql.unsafe("select 1");
      return true;
    } catch (error) {
      // A closed socket rejects once. A wedged client rejects every probe.
      if (bunWrapperDead(error)) wedged = true;
    }
  }
  if (wedged) replaceDead?.(sql);
  return false;
}

function bunClosed(error: Error): boolean {
  if (isBunClosedMessage(error.message)) return true;
  return error.cause instanceof Error && isBunClosedMessage(error.cause.message);
}

async function reset(
  session: WireSession,
  sql: SQL,
  searchPath: string | undefined,
): Promise<void> {
  const run = (text: string): Promise<unknown> => sql.unsafe(text);
  await resetSession(session.depth(), run, searchPath);
}

/**
 * Yields cursor chunks from one checked-out Bun.sql connection.
 *
 * @param checkout - Reserves the connection
 * @param text - Query to stream
 * @param params - Wire parameters
 * @returns Chunks of wire rows
 */
export function streamRows(
  checkout: () => Promise<DriverConnection & { evict?: () => void }>,
  text: string,
  params: readonly WireValue[] | undefined,
): AsyncIterable<readonly (readonly WireValue[])[]> {
  return (async function* () {
    const connection = await checkout();
    try {
      yield* cursorStream(
        (statement, values) => connection.execute(statement, values),
        text,
        params,
      );
    } catch (error) {
      connection.evict?.();
      throw error;
    } finally {
      await connection.release();
    }
  })();
}

/** The `Bun.SQL` constructor. It is passed in: this module does not import `bun`. */
export type OutcomeClient = new (url: string, options: object) => SQL;

/**
 * Asks the server whether a transaction committed, on a connection of its own.
 *
 * It builds a client with one connection and no idle timer. The client is closed before this returns.
 * The deadline bounds the connect and the whole question.
 *
 * @param config - The pool's URL, TLS, and channel binding
 * @param Client - `Bun.SQL`
 * @param id - The transaction id read before COMMIT
 * @param timeoutMs - Longest the question may take
 * @returns The outcome. A connection or protocol failure rejects
 */
export async function outcome(
  config: BunSqlConfig,
  Client: OutcomeClient,
  id: string,
  timeoutMs: number,
): Promise<TransactionOutcome> {
  const sql = new Client(config.url, {
    max: 1,
    idleTimeout: 0,
    maxLifetime: 0,
    prepare: false,
    bigint: false,
    connectionTimeout: timeoutMs / 1_000,
    connection: { application_name: "okmodel" },
    ...(config.ssl !== undefined ? { tls: config.ssl } : {}),
    ...(config.channelBinding !== undefined ? { channelBinding: config.channelBinding } : {}),
  });
  try {
    const rows = (await withDeadline(timeoutMs, () => sql.unsafe(OUTCOME_SQL, [id]).raw())) as
      | readonly (readonly unknown[])[]
      | undefined;
    // `raw()` hands text back as bytes.
    const cell = rows?.[0]?.[0];
    return outcomeOf(cell instanceof Uint8Array ? new TextDecoder().decode(cell) : cell);
  } finally {
    await closeWithin(sql, 1_000);
  }
}

/** Rejects when `run` has not settled after `ms`. The timer never outlives the call. */
function withDeadline<T>(ms: number, run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DriverError("The outcome check timed out.")), ms);
    run().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
