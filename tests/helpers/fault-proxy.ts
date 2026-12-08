/**
 * A TCP relay in front of Postgres that breaks one COMMIT on purpose.
 *
 * It reads the frontend messages (startup, `Query`, `Parse`), so it finds COMMIT by the SQL a
 * client sent and not by a byte pattern. One `arm()` meets the next COMMIT of any connection:
 *
 * - `after`: the COMMIT reaches the server and runs, the answer is dropped, and the client socket
 *   is destroyed. The client cannot know the transaction committed.
 * - `now`: the COMMIT is written to the server and both sockets are closed at once, without
 *   waiting for the answer. The server may still be running the COMMIT when the client is gone.
 * - `before`: the COMMIT never reaches the server and both sockets are destroyed. The server sees
 *   the client leave in the middle of the transaction and rolls it back.
 * - `hold`: the COMMIT never reaches the server, the client socket is destroyed, and the server
 *   side stays open. The transaction is still in progress until `release()`.
 *
 * `refuseAfter` closes every connection opened from then on, so the check connection of a client
 * that opens it through this relay cannot get in. `probes()` counts the statements that ask the
 * server about a transaction (`pg_xact_status`) and `connections()` the sockets accepted.
 */

import { connect, createServer, type Server, type Socket } from "node:net";

/** What the armed COMMIT meets. */
export type FaultMode = "after" | "now" | "before" | "hold";

/** A running relay. */
export type FaultProxy = {
  /** Connection URL for a client that goes through the relay. */
  readonly url: string;
  /** The next COMMIT any client sends meets `mode`. `refuseAfter` then refuses new connections. */
  arm(mode: FaultMode, options?: { readonly refuseAfter?: true }): void;
  /** Lets new connections in again. */
  allow(): void;
  /** Destroys the server side of every `hold`, so the server rolls those transactions back. */
  release(): void;
  /** Sockets accepted since the start, refused ones included. */
  connections(): number;
  /** Statements that asked `pg_xact_status`. */
  probes(): number;
  /** Closes the relay and every socket it holds. */
  close(): Promise<void>;
};

/** SSLRequest and GSSENCRequest codes: the packet is answered and the startup packet follows. */
const PRE_STARTUP = new Set([80_877_103, 80_877_104]);

/**
 * The SQL of a `Query` or `Parse` message, or `undefined` for any other message.
 *
 * @param type - The message's type byte
 * @param body - The message after its length
 * @returns The statement text
 */
function sqlOf(type: string, body: Buffer): string | undefined {
  if (type === "Q") return body.toString("utf8", 0, Math.max(0, body.indexOf(0)));
  if (type !== "P") return undefined;
  const start = body.indexOf(0) + 1;
  return body.toString("utf8", start, body.indexOf(0, start));
}

/**
 * Starts a relay to `target` on a free local port.
 *
 * @param target - Upstream URL, for example `postgres://okm:okm@127.0.0.1:55432/okm`
 * @returns The relay
 */
export async function startFaultProxy(target: string): Promise<FaultProxy> {
  const upstream = new URL(target);
  const sockets = new Set<Socket>();
  const held = new Set<Socket>();
  let armed: { readonly mode: FaultMode; readonly refuseAfter: boolean } | undefined;
  let refusing = false;
  let accepted = 0;
  let asked = 0;
  const server: Server = createServer((client) => {
    accepted += 1;
    if (refusing) {
      client.destroy();
      return;
    }
    const remote = connect({ host: upstream.hostname, port: Number(upstream.port) });
    sockets.add(client).add(remote);
    let pending: Buffer = Buffer.alloc(0);
    let started = false;
    let cutting = false;
    client.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const head = started ? 1 : 0;
        if (pending.length < head + 4) return;
        const length = pending.readInt32BE(head);
        if (pending.length < head + length) return;
        const message = pending.subarray(0, head + length);
        pending = pending.subarray(head + length);
        if (!started) {
          if (!PRE_STARTUP.has(message.readInt32BE(4))) started = true;
          remote.write(message);
          continue;
        }
        const sql = sqlOf(String.fromCharCode(message[0] as number), message.subarray(5));
        if (sql !== undefined && sql.includes("pg_xact_status")) asked += 1;
        if (armed !== undefined && sql?.startsWith("COMMIT") === true) {
          const { mode, refuseAfter } = armed;
          armed = undefined;
          if (refuseAfter) refusing = true;
          if (mode === "after") {
            cutting = true;
            remote.write(message);
            continue;
          }
          if (mode === "now") {
            // The write is flushed before the socket ends, so the server reads COMMIT and then EOF.
            remote.end(message);
            client.destroy();
          } else if (mode === "hold") {
            held.add(remote);
            // The server side stays open, so the transaction stays in progress.
            remote.removeAllListeners("data");
            client.destroy();
          } else {
            remote.destroy();
            client.destroy();
          }
          return;
        }
        remote.write(message);
      }
    });
    remote.on("data", (chunk: Buffer) => {
      if (cutting) {
        // The server has run the COMMIT. Its answer, and the client, go.
        cutting = false;
        client.destroy();
        return;
      }
      if (!client.destroyed) client.write(chunk);
    });
    for (const socket of [client, remote]) {
      socket.on("error", () => {
        if (!held.has(remote)) remote.destroy();
        client.destroy();
      });
      socket.on("close", () => sockets.delete(socket));
    }
    // A client that closes ends the server side gracefully, so a COMMIT already written is processed.
    client.on("close", () => {
      if (!held.has(remote)) remote.end();
    });
    remote.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  return {
    url: url.toString(),
    arm(mode, options) {
      armed = { mode, refuseAfter: options?.refuseAfter === true };
    },
    allow() {
      refusing = false;
    },
    release() {
      for (const socket of held) socket.destroy();
      held.clear();
    },
    connections: () => accepted,
    probes: () => asked,
    close() {
      for (const socket of sockets) socket.destroy();
      for (const socket of held) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
