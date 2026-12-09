import { Neon, connect, type NeonTransport } from "okmodel/pg/neon";

import { app } from "./schema.ts";

/** Opens a Neon client for one request. Close it when the request is done. */
export function openDb(url: string, transport: NeonTransport) {
  return connect(url, { schema: app, transport });
}

export type Db = Awaited<ReturnType<typeof openDb>>;

/** Reads NEON_MODE. A typo fails loudly instead of falling back. */
export function neonMode(value: string | undefined): NeonTransport {
  if (value === undefined || value === "websocket" || value === "ws") return Neon.ws;
  if (value === "http") return Neon.http;
  throw new Error(`NEON_MODE must be "ws" or "http", got ${JSON.stringify(value)}`);
}
