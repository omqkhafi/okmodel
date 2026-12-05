import { createServer, connect, type Server, type Socket } from "node:net";

/** The frontend message types a Postgres client sends, by their one-byte tag. */
const NAMES: Readonly<Record<string, string>> = {
  P: "Parse",
  B: "Bind",
  D: "Describe",
  E: "Execute",
  S: "Sync",
  C: "Close",
  Q: "Query",
  H: "Flush",
};

/** A TCP relay that counts the frontend messages that pass through it. */
export type FrameProxy = {
  /** Connection URL for a client that goes through the relay. */
  readonly url: string;
  /** Messages seen since the last `reset`, by name. Startup and authentication are not counted. */
  frames(): Record<string, number>;
  /** Forgets the counts. */
  reset(): void;
  /** Connections opened through the relay since the start. */
  connections(): number;
  /**
   * Answers the next batches from a connection with a server error and does not send them on.
   *
   * The server never sees a batch that is answered here, so its state does not change.
   *
   * @param sqlstate - The code in the ErrorResponse
   * @param message - The message in the ErrorResponse
   * @param options - `times` batches (default 1). `app` limits it to connections with that `application_name`. `warm` limits it to a batch that starts with Bind
   */
  inject(
    sqlstate: string,
    message: string,
    options?: { times?: number; app?: string; warm?: boolean },
  ): void;
  /** Closes the relay and every socket it holds. */
  close(): Promise<void>;
};

/**
 * Relays `target` and counts every frontend message after the startup packet.
 *
 * @param target - Upstream URL
 * @returns The relay
 */
export async function startFrameProxy(target: string): Promise<FrameProxy> {
  const upstream = new URL(target);
  const sockets = new Set<Socket>();
  let counts: Record<string, number> = {};
  let opened = 0;
  let fault:
    | { sqlstate: string; message: string; times: number; app?: string; warm: boolean }
    | undefined;
  const server: Server = createServer((client) => {
    opened += 1;
    const remote = connect({ host: upstream.hostname, port: Number(upstream.port) });
    sockets.add(client).add(remote);
    let pending = Buffer.alloc(0);
    let started = false;
    let app = "";
    let batchStart = true;
    let swallowing = false;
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
          // An SSL request is answered and the startup packet follows it.
          if (message.readInt32BE(4) === 196_608) {
            started = true;
            app = /application_name\0([^\0]*)\0/.exec(message.toString("latin1"))?.[1] ?? "";
          }
          if (!remote.destroyed) remote.write(message);
          continue;
        }
        const type = String.fromCharCode(message[0] as number);
        const name = NAMES[type];
        if (name !== undefined) counts[name] = (counts[name] ?? 0) + 1;
        if (
          !swallowing &&
          batchStart &&
          fault !== undefined &&
          fault.times > 0 &&
          (fault.app === undefined || fault.app === app) &&
          (type === "B" || (!fault.warm && (type === "P" || type === "Q")))
        ) {
          swallowing = true;
          fault.times -= 1;
        }
        batchStart = type === "S" || type === "Q";
        if (!swallowing) {
          if (!remote.destroyed) remote.write(message);
          continue;
        }
        if (type === "S" && fault !== undefined) {
          swallowing = false;
          if (!client.destroyed) client.write(failure(fault.sqlstate, fault.message));
        }
      }
    });
    remote.on("data", (chunk: Buffer) => {
      if (!client.destroyed) client.write(chunk);
    });
    for (const socket of [client, remote]) {
      socket.on("error", () => {
        client.destroy();
        remote.destroy();
      });
      socket.on("close", () => sockets.delete(socket));
    }
    client.on("close", () => remote.end());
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
    frames: () => ({ ...counts }),
    inject(sqlstate, message, options = {}) {
      fault = {
        sqlstate,
        message,
        times: options.times ?? 1,
        ...(options.app !== undefined ? { app: options.app } : {}),
        warm: options.warm === true,
      };
    },
    reset() {
      counts = {};
    },
    connections: () => opened,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** An ErrorResponse followed by ReadyForQuery, the way a server answers a failed batch. */
function failure(sqlstate: string, message: string): Buffer {
  const fields = Buffer.from(`SERROR\0VERROR\0C${sqlstate}\0M${message}\0\0`, "latin1");
  const error = Buffer.alloc(5);
  error.write("E", 0, "latin1");
  error.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([error, fields, Buffer.from([0x5a, 0, 0, 0, 5, 0x49])]);
}
