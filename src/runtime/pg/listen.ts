/**
 * `listen(db, channel, handler)` or `listen(db, channel, options, handler)`: a LISTEN/NOTIFY channel,
 * declared by importing it.
 *
 * A channel is a name in the database, not a table, so it needs no `watch()`
 * declaration and no schema member. The function is the runner `watch()` uses
 * for a table, pointed at a channel: the handler runs at start, after each
 * committed `tx.notify(channel)`, after a reconnect, and at least every `maxLag`
 * when the database moved.
 * The core never imports this module: an app that does not import `listen` loads
 * none of it and pays nothing per call.
 */

import { OkmError } from "../../contracts/error.js";
import { watchCall, type Session } from "../client.js";
import type { WatchOptions, WatchSubscription, WatchWake } from "../types.js";
import { startWatch } from "../watch.js";

/** What `listen` needs of its first argument: a client from `connect()`, or a scoped client of it. */
type ClientFromConnect = {
  readonly connected: Promise<void>;
  close(): Promise<void>;
};

/**
 * Listens on a channel.
 *
 * `handler` is given why it runs, and no payload: NOTIFY is a hint. The handler is last, and the options come before it. The subscription
 * is the one `db.<table>.watch` returns. `stop()`
 * from outside waits for the handler that is running, and `await using` calls
 * it. `db.close()` stops the listener first and waits for that handler too, for up
 * to five seconds: then the pool ends and the handler's statements are refused. A
 * listener started once `close()` has begun is refused with OKM1805 on `run()`.
 * The old `listen(db, channel, handler, options)` is OKM1120.
 *
 * @param db - The client `connect()` returned, or a scoped client of it
 * @param channel - The channel name, 1 to 63 bytes. Any characters are allowed
 * @param handler - Runs at start, on each wake, after a reconnect, and at least every `maxLag`
 * @returns The running subscription
 */
export function listen(
  db: ClientFromConnect,
  channel: string,
  handler: (wake: WatchWake) => unknown,
): WatchSubscription;
/**
 * Listens on a channel, with `maxLag`, `throttle`, `signal`, `onError`, or `requirePush`.
 *
 * @param db - The client `connect()` returned, or a scoped client of it
 * @param channel - The channel name, 1 to 63 bytes. Any characters are allowed
 * @param options - `maxLag`, `throttle`, `signal`, `onError`, and `requirePush`
 * @param handler - Runs at start, on each wake, after a reconnect, and at least every `maxLag`
 * @returns The running subscription
 */
export function listen(
  db: ClientFromConnect,
  channel: string,
  options: WatchOptions,
  handler: (wake: WatchWake) => unknown,
): WatchSubscription;
export function listen(
  db: ClientFromConnect,
  channel: string,
  ...rest: readonly unknown[]
): WatchSubscription {
  const slot = (db as unknown as Record<symbol, unknown>)[Symbol.for("okm.listen")];
  if (typeof slot !== "function") {
    throw new OkmError(
      "OKM1120",
      "listen received a first argument that is not a client from connect().",
      {
        fix: {
          summary:
            "Pass the client connect() returned, or a scoped client of it: listen(db, channel, handler). A transaction is not one.",
        },
      },
    );
  }
  const session = (slot as () => Session)();
  if (session.readOnly !== undefined) throw session.readOnly.refused("listen");
  if (session.tx !== undefined) {
    throw new OkmError("OKM1120", "listen does not accept a transaction.", {
      fix: {
        summary: "Call listen on the client connect() returned, outside tx().",
      },
    });
  }
  // Once `close()` has begun, `startWatch` refuses the listener like any call on a closed client.
  return watchCall(session, () => startWatch(session, undefined, [channel, ...rest]));
}
