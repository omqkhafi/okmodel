/**
 * The node-postgres listen connection.
 *
 * `okmodel/pg/pg` registers this opener. A postgres.js bundle does not load it,
 * so that app does not pull in the `pg` package.
 */

import type { ListenNotify, ListenSocket, ListenTls } from "./client.js";
import { quoteChannel, withTimeout } from "./listen-socket.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let pgModule: Promise<typeof import("pg")> | undefined;
let startupClientModule: Promise<typeof import("../adapters/pg/startup-client.js")> | undefined;

type PgClient = {
  connect(): Promise<void>;
  query(text: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: "error", listener: (error: unknown) => void): void;
  on(
    event: "notification",
    listener: (message: { channel: string; payload?: string }) => void,
  ): void;
};

/**
 * Opens one node-postgres client for `LISTEN`.
 *
 * `error` is handled here. The connection's `application_name` is `okm-listen`.
 *
 * @param url - Direct Postgres URL
 * @param onNotify - Called for each notification
 * @param onLost - Called when the client errors
 * @returns The socket
 */
export async function openPgListen(
  url: string,
  onNotify: ListenNotify,
  onLost: (error: unknown) => void,
  tls?: ListenTls,
): Promise<ListenSocket> {
  const pg = (await (pgModule ??= import("pg"))).default as unknown as {
    Client: new (config: {
      connectionString: string;
      application_name: string;
      ssl?: unknown;
      connectionTimeoutMillis: number;
    }) => PgClient;
  };
  const { startupClient } = await (startupClientModule ??=
    import("../adapters/pg/startup-client.js"));
  const Client = startupClient(pg.Client as never) as typeof pg.Client;
  const client = new Client({
    connectionString: url,
    application_name: "okm-listen",
    // node-postgres waits forever by default. A reconnect on a dead link has to give up and
    // try again, as the postgres.js and Bun.sql listeners do.
    connectionTimeoutMillis: 5_000,
    ...(tls?.ssl !== undefined ? { ssl: tls.ssl } : {}),
  });
  let lost = false;
  client.on("error", (error) => {
    if (lost) return;
    lost = true;
    onLost(error);
  });
  client.on("notification", (message) => {
    onNotify(message.channel, message.payload ?? "");
  });
  await client.connect();
  return {
    listen(channel) {
      return client.query(`LISTEN ${quoteChannel(channel)}`).then(() => undefined);
    },
    unlisten(channel) {
      return client.query(`UNLISTEN ${quoteChannel(channel)}`).then(() => undefined);
    },
    ping(timeoutMs) {
      return withTimeout(
        client.query("select 1").then(() => undefined),
        timeoutMs,
      );
    },
    async close() {
      lost = true;
      // A dead peer never answers the Terminate, so the socket is dropped after a second.
      const timer = setTimeout(() => {
        (
          client as unknown as { connection: { stream: { destroy(): void } } }
        ).connection.stream.destroy();
      }, 1_000);
      try {
        await client.end();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
