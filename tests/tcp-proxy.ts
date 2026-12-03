/**
 * A TCP proxy a test can break.
 *
 * `freeze` drops every byte in both directions and keeps the sockets open, the way a
 * dead link does: neither end is told. `cut` closes every open socket. `refuse` closes
 * each new connection at once, so a client that reconnects cannot get through.
 * `resume` and `allow` undo the first and the last.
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
  close(): Promise<void>;
};

/**
 * Starts a proxy to `upstream` on a free port of its own.
 *
 * @param upstream - The Postgres port on `127.0.0.1`
 * @returns The proxy
 */
export function tcpProxy(upstream: number): Promise<TcpProxy> {
  let drop = false;
  let refusing = false;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    if (refusing) {
      client.destroy();
      return;
    }
    const backend = net.connect(upstream, "127.0.0.1");
    sockets.add(client).add(backend);
    const forward = (from: net.Socket, to: net.Socket): void => {
      from.on("data", (chunk) => {
        if (!drop) to.write(chunk);
      });
      from.on("error", () => undefined);
      from.on("close", () => {
        sockets.delete(from);
        to.end();
      });
    };
    forward(client, backend);
    forward(backend, client);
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
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
