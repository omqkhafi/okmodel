/**
 * A TCP proxy a test can break.
 *
 * `freeze` drops every byte in both directions and keeps the sockets open, the way a
 * dead link does: neither end is told. `cut` closes every open socket. `refuse` closes
 * each new connection at once, so a client that reconnects cannot get through.
 * `resume` and `allow` undo the first and the last. With `dropNotify`, a connection
 * works and every NotificationResponse is removed on its way to the client: a
 * `LISTEN` is accepted and nothing is ever delivered, the way a transaction pooler
 * behaves. It reads the server's messages as frames, so it needs a connection
 * without TLS. `loseReplyTo` is a dead link for one connection only, from the statement
 * that names a marker onwards: the client sends it and nothing ever comes back.
 */

import net from "node:net";

/** A running proxy. */
export type TcpProxy = {
  readonly port: number;
  /** `url` with its host and port replaced by this proxy. */
  through(url: string): string;
  freeze(): void;
  resume(): void;
  cut(): void;
  refuse(): void;
  allow(): void;
  /**
   * Drops everything a connection is sent from the first chunk of its own that holds `marker`.
   * Resolves when that chunk has arrived.
   */
  loseReplyTo(marker: string): Promise<void>;
  /** Connections a client of the proxy still has open. */
  openClients(): number;
  close(): Promise<void>;
};

/** Removes the `A` (NotificationResponse) frames from a server-to-client byte stream. */
function withoutNotifications(): (chunk: Buffer) => Buffer {
  let held: Buffer = Buffer.alloc(0);
  return (chunk) => {
    held = Buffer.concat([held, chunk]);
    const kept: Buffer[] = [];
    let at = 0;
    while (held.length - at >= 5) {
      const size = held.readUInt32BE(at + 1) + 1;
      if (held.length - at < size) break;
      if (held[at] !== 0x41) kept.push(held.subarray(at, at + size));
      at += size;
    }
    held = held.subarray(at);
    return Buffer.concat(kept);
  };
}

/**
 * Starts a proxy to `upstream` on a free port of its own.
 *
 * @param upstream - The Postgres port on `127.0.0.1`
 * @param options - `dropNotify` removes every notification the server sends
 * @returns The proxy
 */
export function tcpProxy(
  upstream: number,
  options: { readonly dropNotify?: boolean } = {},
): Promise<TcpProxy> {
  let drop = false;
  let refusing = false;
  const sockets = new Set<net.Socket>();
  const clients = new Set<net.Socket>();
  let losing: { readonly marker: string; readonly found: () => void } | undefined;
  const server = net.createServer((client) => {
    if (refusing) {
      client.destroy();
      return;
    }
    const backend = net.connect(upstream, "127.0.0.1");
    sockets.add(client).add(backend);
    clients.add(client);
    client.on("close", () => clients.delete(client));
    let lost = false;
    const forward = (
      from: net.Socket,
      to: net.Socket,
      filter: (chunk: Buffer) => Buffer = (chunk) => chunk,
    ): void => {
      from.on("data", (chunk: Buffer) => {
        if (from === client && losing !== undefined && chunk.includes(losing.marker)) {
          lost = true;
          losing.found();
          losing = undefined;
        }
        if (!drop && !(lost && from === backend)) to.write(filter(chunk));
      });
      from.on("error", () => undefined);
      from.on("close", () => {
        sockets.delete(from);
        to.end();
      });
    };
    forward(client, backend);
    forward(backend, client, options.dropNotify === true ? withoutNotifications() : undefined);
  });
  return new Promise((resolve, reject) => {
    (server as unknown as { on(event: string, listener: (error: unknown) => void): void }).on(
      "error",
      reject,
    );
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        through(url) {
          const target = new URL(url);
          target.hostname = "127.0.0.1";
          target.port = String(port);
          return target.href;
        },
        freeze() {
          drop = true;
        },
        resume() {
          drop = false;
        },
        cut() {
          for (const socket of sockets) socket.destroy();
          sockets.clear();
        },
        refuse() {
          refusing = true;
        },
        allow() {
          refusing = false;
        },
        loseReplyTo(marker) {
          return new Promise((found) => {
            losing = { marker, found };
          });
        },
        openClients: () => clients.size,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
