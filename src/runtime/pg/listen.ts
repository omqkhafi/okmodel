/**
 * `listen(db, channel, handler)`: a LISTEN/NOTIFY channel, declared by importing it.
 *
 * A channel is a name in the database, not a table, so it needs no `watch()`
 * declaration and no schema member. The function is the runner `watch()` uses
 * for a table, pointed at a channel: the handler runs at start, after each
 * committed `tx.notify(channel)`, after a reconnect, and at least every `every`.
 * The core never imports this module: an app that does not import `listen` loads
 * none of it and pays nothing per call.
 */

import { closedClient } from "../../contracts/closed-client.js";
import { OkmError } from "../../contracts/error.js";
import { watchCall, type Session } from "../client.js";
import type { WatchOptions, WatchSubscription } from "../types.js";
import { startWatch } from "../watch.js";

/** What `listen` needs of its first argument: a client from `connect`, or a scoped client of it. */
type Listenable = {
  readonly connected: Promise<void>;
  close(): Promise<void>;
};

/**
 * Listens on a channel.
 *
 * `handler` takes no argument: NOTIFY is a hint, and a payload is not
 * delivered. The subscription is the one `db.<table>.watch` returns. `stop()`
 * from outside waits for the handler that is running, and `await using` calls
 * it. `db.close()` stops the listener first and waits for that handler too. A
 * listener started once `close()` has begun is refused with OKM1805 on `run()`.
 *
 * @param db - The connected client
 * @param channel - The channel name, 1 to 63 bytes. Any characters are allowed
 * @param handler - Runs at start, on each wake, after a reconnect, and at least every `every`
 * @param options - `every`, `throttle`, `signal`, `onError`, and `push`
 * @returns The running subscription
 */
export function listen(
  db: Listenable,
  channel: string,
  handler: () => unknown,
  options?: WatchOptions,
): WatchSubscription {
  const slot = (db as unknown as Record<symbol, unknown>)[Symbol.for("okm.listen")];
  if (typeof slot !== "function") {
    throw new OkmError("OKM1120", "listen(db, channel, handler) needs a connected client.", {
      fix: { summary: "Pass the client connect() returned, or a scoped client of it." },
    });
  }
  const session = (slot as () => Session)();
  // Decided at the call: once `close()` has begun, a listener is refused like any
  // call on a closed client. It is not held, so `close()` has nothing to wait for.
  const closed = session.closing.early;
  return watchCall(session, !closed, () => {
    if (closed) {
      throw closedClient({
        ...(session.http !== undefined ? { http: session.http } : {}),
        fix: "Call listen() before close(), or open a new client with connect().",
      });
    }
    return startWatch(session, undefined, [channel, handler, options]);
  });
}
