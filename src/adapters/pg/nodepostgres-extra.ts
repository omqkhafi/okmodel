/**
 * Reserved connections for node-postgres.
 *
 * Loaded on the first reserve, batch, or stream. A read does not use it.
 */

import pg, { type PoolClient } from "pg";

import { isConnectionLost } from "../../contracts/connection.js";
import type { DriverConnection, TransactionOutcome, WireValue } from "../../contracts/driver.js";
import { DriverError } from "../error.js";
import { rejectClosed } from "../failure.js";
import { runCall, type Watch } from "./call.js";
import {
  armDriverError,
  cancelBackend,
  connectClient,
  logClientError,
  send,
  sentCancel,
  type HeldPool,
  type NodePostgresConfig,
} from "./nodepostgres.js";
import { OUTCOME_SQL, outcomeOf } from "./outcome.js";
import { canSendUnit, sendUnit, unitResults } from "./pg-unit.js";
import { commitResetText, joinCommit, joinUnit, markDiscard, resetSession } from "./reserved.js";
import { cursorStream } from "./cursor.js";
import { WireSession, type WireQuery } from "./session.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let batchModule: Promise<typeof import("./batch.js")> | undefined;

/**
 * Checks out one client and clears it on release.
 *
 * A client that was sent a cancel is closed on release, not cleared and reused.
 *
 * A client whose connection is gone is destroyed on release, and nothing more is
 * sent to it. A checked-out client has no pool error listener, so one is set here:
 * without it a dropped socket is an uncaught `error` event.
 *
 * @param held - The pool and its counters
 * @param ownsBatch - The caller runs one batch and releases the connection next, so the batch may
 *   join its commit with the release. A reserved connection passes `false`.
 * @returns A connection the caller must release
 */
export async function checkout(held: HeldPool, ownsBatch = false): Promise<DriverConnection> {
  const { pool, counters, names, isClosed } = held;
  if (isClosed()) return rejectClosed();
  const client = await connectClient(pool, held.acquireMs, counters);
  counters.reserved += 1;
  let lost = false;
  const onError = (error?: unknown): void => {
    lost = true;
    if (error !== undefined) logClientError(held.notices, error);
  };
  const events = client as unknown as {
    on(event: "error", listener: (error: unknown) => void): void;
    removeListener(event: "error", listener: (error: unknown) => void): void;
  };
  events.on("error", onError);
  const local = new Set<WireQuery>();
  // node-postgres rejects a cut socket with a plain Error and no code.
  // The client's `error` event has already set `lost`. The message is not read.
  const guardLost = (pending: WireQuery): WireQuery => {
    const guarded = pending.catch((error: unknown) => {
      if (isConnectionLost(error) || lost || pgClosed(error)) {
        lost = true;
        // An ErrorResponse leaves `_queryable` true. The pool would reuse it.
        Reflect.set(client, "_queryable", false);
        if (isConnectionLost(error)) throw error;
        throw Object.assign(new DriverError("CONNECTION_CLOSED", { cause: error }), {
          code: "CONNECTION_CLOSED",
        });
      }
      throw error;
    }) as WireQuery;
    guarded.cancel = () => {
      pending.cancel?.();
    };
    return guarded;
  };
  const session = new WireSession(
    (text, params) => guardLost(send(client, text, params, names, client)),
    held.notices,
    isClosed,
    true,
    () => {
      counters.reservedBusy += 1;
    },
    () => {
      counters.reservedBusy = Math.max(0, counters.reservedBusy - 1);
    },
    local,
  );
  const guard = <T>(run: () => Promise<T>): Promise<T> => (lost ? rejectClosed() : run());
  let released = false;
  // Set when a joined commit already cleared the session. Any later statement clears it.
  let cleaned = false;
  const cleared = (): void => {
    session.abandon();
    cleaned = true;
  };
  const joined = { text: commitResetText(held.searchPath), cleared };
  const connection: DriverConnection = {
    execute: (text, params, options) => {
      cleaned = false;
      return guard(() =>
        runCall(isClosed(), options, (watch) => session.query(text, params, watch)),
      );
    },
    batch: (statements, options) => {
      cleaned = false;
      return guard(() =>
        runCall(isClosed(), options, async (watch: Watch | undefined) => {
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
      // A cancel can land on the next statement this connection runs, so a
      // connection that was sent one is closed. The server rolls back what it
      // left open, so nothing is reset first.
      if (sentCancel(client)) lost = true;
      try {
        if (!lost && !cleaned) await reset(session, client, held.searchPath);
      } catch {
        // A reset failure after COMMIT must not fail the call. Destroy the
        // client; the statement or commit result already returned.
        lost = true;
      } finally {
        counters.reserved = Math.max(0, counters.reserved - 1);
        events.removeListener("error", onError);
        // The socket can die after the query settled and before release.
        if (!lost && socketDead(client)) lost = true;
        client.release(lost);
      }
    },
  };
  markDiscard(connection, () => {
    lost = true;
  });
  if (canSendUnit(client)) {
    joinUnit(
      connection,
      held.searchPath,
      (statements, options, failed, last) => {
        cleaned = false;
        return guard(() =>
          runCall(isClosed(), options, (watch) =>
            session.run(
              () => {
                const pending = sendUnit(client, statements, failed);
                pending.cancel = () => cancelBackend(client);
                return guardLost(pending);
              },
              watch,
              "begin",
              (value, notices) => unitResults(value, notices, last),
            ),
          ),
        );
      },
      cleared,
    );
  }
  return joinCommit(connection, joined.text, cleared);
}

/**
 * node-postgres refuses a dead client with this exact text and no code.
 *
 * @param error - Caught value
 * @returns `true` when the client is no longer queryable
 */
function pgClosed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === "Client has encountered a connection error and is not queryable" ||
    error.message === "Connection terminated" ||
    error.message === "Connection terminated unexpectedly"
  );
}

/**
 * A client the pool must not check out again.
 *
 * node-postgres leaves `_queryable` true after an ErrorResponse. A destroyed
 * stream or an ending client is already gone.
 *
 * @param client - The checked-out client
 * @returns `true` when release should destroy it
 */
function socketDead(client: PoolClient): boolean {
  if (Reflect.get(client, "_queryable") === false) return true;
  if (Reflect.get(client, "_ending") === true) return true;
  const connection: unknown = Reflect.get(client, "connection");
  if (typeof connection !== "object" || connection === null) return false;
  const stream: unknown = Reflect.get(connection, "stream");
  return typeof stream === "object" && stream !== null && Reflect.get(stream, "destroyed") === true;
}

async function reset(
  session: WireSession,
  client: PoolClient,
  searchPath: string | undefined,
): Promise<void> {
  await resetSession(session.depth(), (text) => client.query(text), searchPath);
}

/**
 * Listens on one checked-out client.
 *
 * The client has no pool error listener. One is set here so a dropped socket
 * is not an uncaught `error` event.
 *
 * @param held - The pool and its counters
 * @param channel - Notification channel
 * @param onNotify - Called with each payload
 * @returns Stops the listener
 */
export async function listen(
  held: HeldPool,
  channel: string,
  onNotify: (payload: string) => void,
): Promise<() => Promise<void>> {
  const { pool, counters } = held;
  const client = await connectClient(pool, held.acquireMs, counters);
  counters.reserved += 1;
  const quoted = quoteIdent(channel);
  const onNotification = (message: { channel: string; payload?: string }): void => {
    if (message.channel === channel) onNotify(message.payload ?? "");
  };
  client.on("notification", onNotification);
  let released = false;
  const release = (dead?: unknown): void => {
    if (released) return;
    released = true;
    client.removeListener("notification", onNotification);
    (
      client as unknown as { removeListener(event: "error", listener: typeof release): void }
    ).removeListener("error", release);
    counters.reserved = Math.max(0, counters.reserved - 1);
    client.release(Boolean(dead));
  };
  armDriverError(client, release);
  try {
    await client.query(`LISTEN ${quoted}`);
  } catch (error) {
    release(false);
    throw error;
  }
  return async () => {
    if (released) return;
    try {
      await client.query(`UNLISTEN ${quoted}`);
    } finally {
      release(false);
    }
  };
}

/**
 * Yields cursor chunks from one checked-out client.
 *
 * @param checkout - Reserves the connection
 * @param text - Query to stream
 * @param params - Wire parameters
 * @returns Chunks of wire rows
 */
export function streamRows(
  checkout: () => Promise<DriverConnection>,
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
    } finally {
      await connection.release();
    }
  })();
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Asks the server whether a transaction committed, on a connection of its own.
 *
 * One client, closed before this returns. `timeoutMs` bounds the connect, and a timer bounds the
 * whole question.
 *
 * @param config - The pool's endpoint and TLS option
 * @param id - The transaction id read before COMMIT
 * @param timeoutMs - Longest the question may take
 * @returns The outcome. A connection or protocol failure rejects
 */
export async function outcome(
  config: Pick<NodePostgresConfig, "url" | "ssl">,
  id: string,
  timeoutMs: number,
): Promise<TransactionOutcome> {
  const client = new pg.Client({
    connectionString: config.url,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    application_name: "okmodel",
    ...(config.ssl !== undefined ? { ssl: config.ssl } : {}),
  });
  armDriverError(client, () => undefined);
  try {
    await client.connect();
    const answer = await client.query({ text: OUTCOME_SQL, values: [id], rowMode: "array" });
    return outcomeOf((answer.rows[0] as unknown[] | undefined)?.[0]);
  } finally {
    await client.end().catch(() => undefined);
  }
}
