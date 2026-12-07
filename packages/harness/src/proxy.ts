import { createServer, connect, type Server, type Socket } from "node:net";

/** A TCP relay that delays bytes from the server before the client sees them. */
export type DelayProxy = {
  /** Connection URL for a client that goes through the relay. */
  readonly url: string;
  /** Closes the relay and every socket it holds. */
  close(): Promise<void>;
};

/**
 * Relays `target` and holds each server chunk for `delayMs` before writing it.
 *
 * Client bytes are forwarded immediately. The delay is the extra round-trip a
 * replica read or a health probe pays.
 *
 * @param target - Upstream URL, for example a replica `postgres://` URL
 * @param delayMs - How long to hold each server chunk
 * @returns The relay
 */
export async function startDelayProxy(target: string, delayMs: number): Promise<DelayProxy> {
  const upstream = new URL(target);
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const remote = connect({ host: upstream.hostname, port: Number(upstream.port) });
    sockets.add(client).add(remote);
    client.on("data", (chunk: Buffer) => {
      if (!remote.destroyed) remote.write(chunk);
    });
    remote.on("data", (chunk: Buffer) => {
      setTimeout(() => {
        if (!client.destroyed) client.write(chunk);
      }, delayMs);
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
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A TCP relay in front of the topology primary that can cut a commit. */
export type CutProxy = {
  /** Connection URL for a client that goes through the relay. */
  readonly url: string;
  /**
   * The next COMMIT a client sends is passed to the server. The answer is held
   * back and the client socket is destroyed. The commit lands, and the client
   * never learns that.
   */
  cutNextCommit(): void;
  /**
   * The next client send that holds `sent` is passed to the server. The first
   * server reply that holds `reply` is held back and the client socket is
   * destroyed, so the statement ran and the client never learns that. A
   * `reply` of `INSERT 0` is the command tag of an insert, which the server
   * sends only after it has run the statement. Without `reply` the first
   * reply is the one cut.
   *
   * @param sent - Bytes the client's statement holds, for example `insert into`
   * @param reply - Bytes of the server's answer to cut at
   */
  cutNext(sent: string, reply?: string): void;
  /** Closes the relay and every socket it holds. */
  close(): Promise<void>;
};

/**
 * Starts a relay to `target` on a free local port.
 *
 * It exists for one case: a connection that dies after a statement is on the
 * wire, such as COMMIT. The relay looks for the armed bytes in what the client
 * sends, so a test that arms it must not write them in its data.
 *
 * @param target - Primary URL, for example `postgres://okm:okm@127.0.0.1:55432/okm`
 * @returns The relay
 */
export async function startCutProxy(target: string): Promise<CutProxy> {
  const upstream = new URL(target);
  let armed: { readonly sent: string; readonly reply: string | undefined } | undefined;
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const remote = connect({ host: upstream.hostname, port: Number(upstream.port) });
    let cut: { readonly reply: string | undefined } | undefined;
    sockets.add(client).add(remote);
    client.on("data", (chunk: Buffer) => {
      if (armed !== undefined && chunk.includes(armed.sent)) {
        cut = { reply: armed.reply };
        armed = undefined;
      }
      remote.write(chunk);
    });
    remote.on("data", (chunk: Buffer) => {
      if (cut !== undefined && (cut.reply === undefined || chunk.includes(cut.reply))) {
        // The server only answers a simple-query COMMIT after it has executed
        // it. Drop that answer and the client. A fixed delay races a busy
        // server: the socket dies before COMMIT is read, and the transaction
        // rolls back while the client still reports outcome_unknown.
        cut = undefined;
        client.destroy();
        return;
      }
      if (!client.destroyed) client.write(chunk);
    });
    for (const socket of [client, remote]) {
      socket.on("error", () => {
        client.destroy();
        remote.destroy();
      });
      socket.on("close", () => sockets.delete(socket));
    }
    // A closing client ends the server side gracefully, so a COMMIT already written is processed.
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
    cutNextCommit() {
      armed = { sent: "COMMIT", reply: undefined };
    },
    cutNext(sent, reply) {
      armed = { sent, reply };
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** What a {@link CountProxy} saw between two calls to `mark()`. */
export type WireCount = {
  /**
   * Client sends that followed a server reply: the round trips the client waited for.
   * A send the client wrote before the server answered the one before is part of the same trip.
   */
  readonly trips: number;
  /** `ReadyForQuery` messages the server sent: statements the server finished. */
  readonly syncs: number;
  /** The SQL text of each simple `Query` and extended `Parse`, in the order the client sent it. */
  readonly statements: readonly string[];
};

/** A TCP relay in front of Postgres that counts the round trips a client makes. */
export type CountProxy = {
  /** Connection URL for a client that goes through the relay. */
  readonly url: string;
  /** Starts a new window. Connection startup is not counted. */
  mark(): void;
  /** What crossed the relay since the last `mark()`. */
  count(): WireCount;
  /** Closes the relay and every socket it holds. */
  close(): Promise<void>;
};

/**
 * One direction of a connection: complete messages out of a byte stream.
 *
 * The frontend starts with an untyped startup packet. Every backend message
 * and every later frontend message is `type(1) length(4) body`.
 */
function messages(
  onMessage: (type: string, body: Buffer) => void,
  typedFromStart: boolean,
): { feed(chunk: Buffer): void; typed(): void } {
  let held: Buffer = Buffer.alloc(0);
  let typed = typedFromStart;
  return {
    typed() {
      typed = true;
    },
    feed(chunk) {
      held = held.length === 0 ? chunk : Buffer.concat([held, chunk]);
      for (;;) {
        const head = typed ? 5 : 4;
        if (held.length < head) return;
        const length = held.readUInt32BE(typed ? 1 : 0);
        const total = typed ? 1 + length : length;
        if (held.length < total) return;
        if (typed) onMessage(String.fromCharCode(held[0] as number), held.subarray(5, total));
        else onMessage("", held.subarray(4, total));
        held = held.subarray(total);
      }
    },
  };
}

/**
 * Relays `target` and counts the client's round trips.
 *
 * The relay parses the frontend and backend streams. A trip is a client send
 * that arrives after the server has said something since the last send, so a
 * driver that writes `BEGIN`, the statement and `COMMIT` without waiting counts
 * one trip, and one that waits after each counts three. A TLS connection is not
 * counted: the proxy answers `N` to an SSL request.
 *
 * @param target - Primary URL, for example `postgres://okm:okm@127.0.0.1:55432/okm`
 * @returns The relay
 */
export async function startCountProxy(target: string): Promise<CountProxy> {
  const upstream = new URL(target);
  const sockets = new Set<Socket>();
  let trips = 0;
  let syncs = 0;
  let statements: string[] = [];
  const text = (body: Buffer, skip: number): string => {
    const start = skip;
    const end = body.indexOf(0, start);
    return body.toString("utf8", start, end < 0 ? body.length : end);
  };
  const server: Server = createServer((client) => {
    const remote = connect({ host: upstream.hostname, port: Number(upstream.port) });
    sockets.add(client).add(remote);
    let ready = false;
    let heard = true;
    let startedUp = false;
    const toServer = messages((type, body) => {
      if (!ready) return;
      if (type === "Q") statements.push(text(body, 0));
      // Parse: statement name, then the text.
      else if (type === "P") statements.push(text(body, body.indexOf(0) + 1));
    }, false);
    const toClient = messages((type) => {
      if (type !== "Z") return;
      ready = true;
      syncs += 1;
    }, true);
    client.on("data", (chunk: Buffer) => {
      if (!startedUp) {
        // SSLRequest is 8 bytes (80877103). Answer N so the client falls back to plain.
        if (chunk.length === 8 && chunk.readUInt32BE(4) === 80877103) {
          client.write("N");
          return;
        }
        startedUp = true;
        toServer.typed();
        remote.write(chunk);
        return;
      }
      if (ready && heard) trips += 1;
      heard = false;
      toServer.feed(chunk);
      remote.write(chunk);
    });
    remote.on("data", (chunk: Buffer) => {
      heard = true;
      toClient.feed(chunk);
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
    mark() {
      trips = 0;
      syncs = 0;
      statements = [];
    },
    count() {
      return { trips, syncs, statements: [...statements] };
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
