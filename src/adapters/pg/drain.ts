/**
 * The end of `close()` for the adapters over `pg-pool` (node-postgres and Neon).
 *
 * `pool.end()` waits for every checked-out client, so a statement whose reply never
 * arrives holds it forever. Every adapter gives a statement {@link CLOSE_GRACE_MS}
 * and then ends its connection (decision:close-ends-what-is-still-open-after-five-seconds).
 *
 * Loaded by the first `close()`.
 */

import { CUT_MESSAGE } from "../../contracts/closed-client.js";
import { settledWithin } from "../../contracts/within.js";
import { DriverError } from "../error.js";

/**
 * How long `close()` waits for statements in flight. postgres.js `end({ timeout })` took
 * the same five seconds before the other adapters had a bound.
 */
export const CLOSE_GRACE_MS = 5_000;

/** A `net.Socket`, or the Neon driver's socket over a WebSocket (`ws`). */
type Stream = {
  readonly closed?: boolean;
  readonly ws?: { readonly readyState: number; terminate?(): void } | null;
  destroy(error?: Error): unknown;
  emit(event: "error" | "close", error?: Error): unknown;
  once(event: "close", listener: () => void): unknown;
};

type Client = { readonly _connected?: boolean; readonly connection: { readonly stream: Stream } };

type Pooled = {
  end(): Promise<unknown>;
  readonly _clients: readonly Client[];
  readonly _pendingQueue: { callback(error: Error): void }[];
};

/**
 * Ends the pool and returns once every socket has closed.
 *
 * After `graceMs` a queued checkout is refused and each open socket is destroyed. A statement
 * on a destroyed socket rejects with SQLSTATE `08006`.
 *
 * @param pool - A `pg-pool` pool
 * @param open - Clients added on `connect` and deleted on `remove`. `pg-pool` forgets one when
 *   it starts to end it, before its socket has closed
 * @param graceMs - How long statements may still finish. `0` ends them at once
 * @param running - Calls the pool's `end()` does not wait for
 */
export async function drainPool(
  pool: object,
  open: ReadonlySet<object>,
  graceMs: number = CLOSE_GRACE_MS,
  running: Iterable<Promise<unknown>> = [],
): Promise<void> {
  const pooled = pool as Pooled;
  // `_clients` also holds the ones still connecting.
  const clients = [...new Set([...(open as ReadonlySet<Client>), ...pooled._clients])];
  const closed = clients.map((client) => socketClosed(client.connection.stream));
  const calls = [...running];
  const done = Promise.all([pooled.end(), Promise.allSettled(calls), ...closed]);
  if (await settledWithin(done, graceMs)) return;
  // An ending pool never serves its queue.
  for (const waiter of pooled._pendingQueue.splice(0)) waiter.callback(poolClosed());
  for (const client of clients) {
    const stream = client.connection.stream;
    if (isClosed(stream)) continue;
    const error =
      client._connected === true
        ? new DriverError(CUT_MESSAGE, { sqlstate: "08006" })
        : poolClosed();
    stream.destroy(error);
    if (stream.ws === undefined) continue;
    // The Neon socket only starts a WebSocket close handshake, which a dead peer never answers.
    stream.emit("error", error);
    if (typeof stream.ws?.terminate === "function") stream.ws.terminate();
    else stream.emit("close");
  }
  await Promise.all([Promise.allSettled(calls), ...closed]);
}

function poolClosed(): DriverError {
  return new DriverError("The pool is closed.", { sqlstate: "08006" });
}

function isClosed(stream: Stream): boolean {
  return stream.ws === undefined || stream.ws === null
    ? stream.closed === true
    : stream.ws.readyState === 3;
}

function socketClosed(stream: Stream): Promise<void> {
  return new Promise((resolve) => {
    if (isClosed(stream)) resolve();
    else stream.once("close", resolve);
  });
}
