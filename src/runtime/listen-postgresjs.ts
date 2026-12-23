/**
 * The postgres.js listen connection.
 *
 * Loaded from `okmodel/pg/postgresjs` only. `sql.listen` hides its socket
 * inside another client, so the heartbeat runs `SELECT 1` on this `max: 1`
 * connection. `application_name` is `okm-listen`.
 */

import type { ListenNotify, ListenSocket, ListenTls } from "./client.js";
import { quoteChannel, withTimeout } from "./listen-socket.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let postgresModule: Promise<typeof import("postgres")> | undefined;

type SqlClient = {
  unsafe(text: string): Promise<unknown>;
  end(options?: { readonly timeout?: number }): Promise<void>;
};

/**
 * Opens the postgres.js listen connection.
 *
 * @param url - Direct Postgres URL
 * @param onNotify - Called for each notification
 * @param onLost - Called when the socket errors or closes
 * @returns The socket
 */
export async function openPostgresJsListen(
  url: string,
  onNotify: ListenNotify,
  onLost: (error: unknown) => void,
  tls?: ListenTls,
): Promise<ListenSocket> {
  const postgres = (await (postgresModule ??= import("postgres"))).default as (
    target: string,
    options: Record<string, unknown>,
  ) => SqlClient;
  let lost = false;
  const sql = postgres(url, {
    max: 1,
    idle_timeout: null,
    max_lifetime: null,
    connect_timeout: 5,
    fetch_types: false,
    no_subscribe: true,
    connection: { application_name: "okm-listen" },
    ...(tls?.ssl !== undefined ? { ssl: tls.ssl } : {}),
    ...(tls?.channelBinding !== undefined ? { channel_binding: tls.channelBinding } : {}),
    onnotify: (channel: string, payload: string) => {
      onNotify(channel, payload ?? "");
    },
    onclose: () => {
      if (lost) return;
      lost = true;
      onLost(new Error("The listen connection closed."));
    },
  });
  return {
    listen(channel) {
      return sql.unsafe(`LISTEN ${quoteChannel(channel)}`).then(() => undefined);
    },
    unlisten(channel) {
      return sql.unsafe(`UNLISTEN ${quoteChannel(channel)}`).then(() => undefined);
    },
    ping(timeoutMs) {
      return withTimeout(
        sql.unsafe("select 1").then(() => undefined),
        timeoutMs,
      );
    },
    async close() {
      lost = true;
      // A dead peer never answers, so the socket is dropped after a second.
      await sql.end({ timeout: 1 });
    },
  };
}
