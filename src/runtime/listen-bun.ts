/**
 * The Bun.sql listen connection.
 *
 * Loaded from `okmodel/pg/bun` only. `SQL#listen` keeps its own backend, apart
 * from the `max: 1` pool of the client that owns it, so `select 1` on that pool
 * says nothing about it. Bun reports a close through `onclose` and reconnects
 * and listens again by itself. It stays quiet when the link goes silent. So
 * `ping` is the proof: a `pg_notify` sent on the pool connection that must come
 * back on the listen connection. `onLost` is called once. The hub then closes
 * this client and opens another, so Bun's own reconnect never runs on a socket
 * the hub has given up. `application_name` is `okm-listen`.
 */

import { closeWithin } from "../adapters/pg/bun-close.js";
import type { ListenNotify, ListenSocket, ListenTls } from "./client.js";
import { withTimeout } from "./listen-socket.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let bunModule: Promise<typeof import("bun")> | undefined;

/**
 * Opens the Bun.sql listen connection.
 *
 * @param url - Direct Postgres URL
 * @param onNotify - Called for each notification
 * @param onLost - Called when the connection closes
 * @returns The socket
 */
export async function openBunListen(
  url: string,
  onNotify: ListenNotify,
  onLost: (error: unknown) => void,
  tls?: ListenTls,
): Promise<ListenSocket> {
  const { SQL } = await (bunModule ??= import("bun"));
  // A close while `opening` is a failed open. The rejection carries it.
  let opening = true;
  let lost = false;
  const sql = new SQL(url, {
    max: 1,
    idleTimeout: 0,
    maxLifetime: 0,
    prepare: false,
    connectionTimeout: 5,
    connection: { application_name: "okm-listen" },
    ...(tls?.ssl !== undefined ? { tls: tls.ssl } : {}),
    ...(tls?.channelBinding !== undefined ? { channelBinding: tls.channelBinding } : {}),
    onclose(error: unknown) {
      if (opening || lost) return;
      lost = true;
      onLost(error);
    },
  });
  const subscriptions = new Map<string, Promise<{ unlisten(): Promise<void> }>>();
  const waiters = new Set<() => void>();
  const subscribe = (channel: string, handler: (payload: string) => void): Promise<unknown> => {
    let found = subscriptions.get(channel);
    if (found === undefined) {
      found = sql.listen(channel, handler);
      subscriptions.set(channel, found);
      found.catch(() => subscriptions.delete(channel));
    }
    return found;
  };
  // This one stays listened, so `unlisten` never ends the last subscription and
  // Bun never closes the connection on purpose.
  const beat = `okm_h_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  try {
    await subscribe(beat, () => {
      for (const wake of waiters) wake();
    });
  } catch (error) {
    lost = true;
    await closeWithin(sql, 1_000);
    throw error;
  }
  opening = false;
  return {
    async listen(channel) {
      await subscribe(channel, (payload) => {
        onNotify(channel, payload ?? "");
      });
    },
    async unlisten(channel) {
      const found = subscriptions.get(channel);
      if (found === undefined || channel === beat) return;
      subscriptions.delete(channel);
      await (await found).unlisten();
    },
    ping(timeoutMs) {
      let wake: () => void = () => undefined;
      const back = new Promise<void>((resolve) => {
        wake = resolve;
        waiters.add(wake);
      });
      const sent = sql.unsafe("select pg_notify($1, '')", [beat]).then(() => back);
      return withTimeout(sent, timeoutMs).finally(() => {
        waiters.delete(wake);
      });
    },
    async close() {
      lost = true;
      await closeWithin(sql, 1_000);
    },
  };
}
