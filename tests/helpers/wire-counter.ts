/**
 * A TCP relay that counts what a Postgres client and server say to each other.
 *
 * It reads both directions of the wire protocol, one tagged message at a time, and
 * keeps a window of counts: the frontend messages by name, the backend messages by
 * name, and the round trips. A round trip is one run of client messages that the
 * server answers before the client sends again, so a client that sends Parse,
 * Describe and Flush, waits, and then sends Bind, Execute and Sync has made two.
 *
 * Startup and authentication on a connection are not counted: a message counts after
 * the connection's first ReadyForQuery. The relay never changes a byte. It does not
 * read a TLS session, so a client must connect without TLS.
 */

import { createServer, connect, type Server, type Socket } from "node:net";

const FRONTEND: Readonly<Record<string, string>> = {
  B: "Bind",
  C: "Close",
  D: "Describe",
  E: "Execute",
  F: "FunctionCall",
  H: "Flush",
  P: "Parse",
  Q: "Query",
  S: "Sync",
  X: "Terminate",
  c: "CopyDone",
  d: "CopyData",
  f: "CopyFail",
  p: "PasswordMessage",
};

const BACKEND: Readonly<Record<string, string>> = {
  "1": "ParseComplete",
  "2": "BindComplete",
  "3": "CloseComplete",
  A: "NotificationResponse",
  C: "CommandComplete",
  D: "DataRow",
  E: "ErrorResponse",
  G: "CopyInResponse",
  H: "CopyOutResponse",
  I: "EmptyQueryResponse",
  K: "BackendKeyData",
  N: "NoticeResponse",
  R: "Authentication",
  S: "ParameterStatus",
  T: "RowDescription",
  V: "FunctionCallResponse",
  W: "CopyBothResponse",
  Z: "ReadyForQuery",
  c: "CopyDone",
  d: "CopyData",
  n: "NoData",
  s: "PortalSuspended",
  t: "ParameterDescription",
  v: "NegotiateProtocolVersion",
};

const SSL_REQUEST = 80_877_103;
const GSS_REQUEST = 80_877_104;

/** The counts of one window. */
export type WireCount = {
  /** Round trips: runs of client messages the server answered. */
  readonly roundTrips: number;
  /** Frontend messages by name, `Terminate` left out. */
  readonly frontend: Readonly<Record<string, number>>;
  /** Backend messages by name. */
  readonly backend: Readonly<Record<string, number>>;
};

/** One `Parse`: the statement text and the type OID each parameter declared (0 is "the server decides"). */
export type WireParse = {
  readonly text: string;
  readonly oids: readonly number[];
};

/** One `Bind` parameter: how it was sent and what was sent. A binary value is shown as hex. */
export type WireBound = {
  readonly format: "text" | "binary";
  /** The value as UTF-8 text, or hex for a binary parameter. `null` is SQL NULL. */
  readonly value: string | null;
};

/** A running relay. */
export type WireCounter = {
  /** Connection URL for a client that goes through the relay, with TLS off. */
  readonly url: string;
  /** Starts a new window. */
  reset(): void;
  /** The counts since the last `reset`. */
  count(): WireCount;
  /** The text of every Parse and Query since the last `reset`, in the order sent. */
  statements(): readonly string[];
  /** Every `Parse` since the last `reset`, in the order sent. */
  parses(): readonly WireParse[];
  /** The parameters of every `Bind` since the last `reset`, in the order sent. */
  binds(): readonly (readonly WireBound[])[];
  /** Connections accepted since the start. */
  connections(): number;
  /** Closes the relay and every socket it holds. */
  close(): Promise<void>;
};

/** The NUL-terminated string that starts at `from` in a message. */
function textOf(message: Buffer, from: number): string {
  const end = message.indexOf(0, from);
  return message.toString("utf8", from, end < 0 ? message.length : end);
}

/** Reads the parameter type OIDs of a `Parse` message. */
function parseOf(message: Buffer): WireParse {
  const nameEnd = message.indexOf(0, 5);
  const textEnd = message.indexOf(0, nameEnd + 1);
  const text = message.toString("utf8", nameEnd + 1, textEnd);
  const count = message.readInt16BE(textEnd + 1);
  const oids: number[] = [];
  for (let at = textEnd + 3, i = 0; i < count; i += 1, at += 4) oids.push(message.readUInt32BE(at));
  return { text, oids };
}

/** Reads the parameters of a `Bind` message. */
function boundOf(message: Buffer): readonly WireBound[] {
  const portalEnd = message.indexOf(0, 5);
  const statementEnd = message.indexOf(0, portalEnd + 1);
  let at = statementEnd + 1;
  const formatCount = message.readInt16BE(at);
  at += 2;
  const formats: number[] = [];
  for (let i = 0; i < formatCount; i += 1, at += 2) formats.push(message.readInt16BE(at));
  const count = message.readInt16BE(at);
  at += 2;
  const out: WireBound[] = [];
  for (let i = 0; i < count; i += 1) {
    const length = message.readInt32BE(at);
    at += 4;
    const code =
      formatCount === 0 ? 0 : formatCount === 1 ? (formats[0] as number) : (formats[i] as number);
    if (length < 0) {
      out.push({ format: code === 1 ? "binary" : "text", value: null });
      continue;
    }
    const bytes = message.subarray(at, at + length);
    at += length;
    out.push(
      code === 1
        ? { format: "binary", value: bytes.toString("hex") }
        : { format: "text", value: bytes.toString("utf8") },
    );
  }
  return out;
}

/** The sum of a name-to-count map. */
export function total(counts: Readonly<Record<string, number>>): number {
  return Object.values(counts).reduce((sum, n) => sum + n, 0);
}

/**
 * Starts a relay to `target` on a free port of its own.
 *
 * @param target - Upstream Postgres URL
 * @returns The relay
 */
export async function startWireCounter(target: string): Promise<WireCounter> {
  const upstream = new URL(target);
  const sockets = new Set<Socket>();
  let frontend: Record<string, number> = {};
  let backend: Record<string, number> = {};
  let trips = 0;
  let sent: string[] = [];
  let parsed: WireParse[] = [];
  let bound: (readonly WireBound[])[] = [];
  let opened = 0;
  // Bumped by `reset`, so a connection forgets who spoke last.
  let window = 0;

  const server: Server = createServer((client) => {
    opened += 1;
    const remote = connect({ host: upstream.hostname, port: Number(upstream.port) });
    sockets.add(client).add(remote);
    let ready = false;
    let started = false;
    let askedSsl = false;
    let last: "client" | "server" | undefined;
    let seen = window;
    let fromClient = Buffer.alloc(0);
    let fromServer = Buffer.alloc(0);

    const speak = (who: "client" | "server", name: string): void => {
      if (seen !== window) {
        seen = window;
        last = undefined;
      }
      if (who === "client") {
        if (name === "Terminate") return;
        if (last !== "client") trips += 1;
        frontend[name] = (frontend[name] ?? 0) + 1;
      } else {
        backend[name] = (backend[name] ?? 0) + 1;
      }
      last = who;
    };

    client.on("data", (chunk: Buffer) => {
      fromClient = Buffer.concat([fromClient, chunk]);
      for (;;) {
        const head = started ? 1 : 0;
        if (fromClient.length < head + 4) break;
        const length = fromClient.readInt32BE(head);
        if (fromClient.length < head + length) break;
        const message = fromClient.subarray(0, head + length);
        fromClient = fromClient.subarray(head + length);
        if (!started) {
          const code = message.readInt32BE(4);
          if (code === SSL_REQUEST || code === GSS_REQUEST) askedSsl = true;
          else started = true;
        } else if (ready) {
          const tag = String.fromCharCode(message[0] as number);
          speak("client", FRONTEND[tag] ?? "Unknown");
          if (tag === "Q") sent.push(textOf(message, 5));
          if (tag === "P") {
            sent.push(textOf(message, message.indexOf(0, 5) + 1));
            parsed.push(parseOf(message));
          }
          if (tag === "B") bound.push(boundOf(message));
        }
        if (!remote.destroyed) remote.write(message);
      }
    });
    remote.on("data", (chunk: Buffer) => {
      let pass = chunk;
      if (askedSsl && !started) {
        // The one-byte answer to an SSL or GSS request. `S` would start TLS, which this relay cannot read.
        askedSsl = false;
        if (chunk[0] === 0x53)
          throw new Error("wire-counter: the server asked for TLS, connect without it");
        pass = chunk.subarray(1);
      }
      fromServer = Buffer.concat([fromServer, pass]);
      for (;;) {
        if (fromServer.length < 5) break;
        const length = fromServer.readInt32BE(1);
        if (fromServer.length < 1 + length) break;
        const tag = String.fromCharCode(fromServer[0] as number);
        fromServer = fromServer.subarray(1 + length);
        if (tag === "Z" && !ready) {
          ready = true;
          continue;
        }
        if (ready) speak("server", BACKEND[tag] ?? "Unknown");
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
    client.on("close", () => remote.end());
    remote.on("close", () => client.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  url.searchParams.set("sslmode", "disable");
  return {
    url: url.toString(),
    reset() {
      frontend = {};
      backend = {};
      sent = [];
      parsed = [];
      bound = [];
      trips = 0;
      window += 1;
    },
    count: () => ({ roundTrips: trips, frontend: { ...frontend }, backend: { ...backend } }),
    statements: () => [...sent],
    parses: () => [...parsed],
    binds: () => [...bound],
    connections: () => opened,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
