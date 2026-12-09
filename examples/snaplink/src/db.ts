import { Neon, connect, type NeonTransport } from "okmodel/pg/neon";

import { app } from "./schema.ts";

/** Opens a Neon client for one request. Close it when the request is done. */
export function openDb(url: string, transport: NeonTransport) {
  return connect(url, { schema: app, transport });
}

export type Db = Awaited<ReturnType<typeof openDb>>;

/** The `NEON_MODE` words the Worker accepts. */
export type NeonModeName = "websocket" | "http";

/**
 * Reads NEON_MODE. A typo fails loudly instead of falling back.
 *
 * @param value - `websocket`, `http`, or omitted (WebSocket)
 * @returns The transport constant
 */
export function neonMode(value: string | undefined): NeonTransport {
  return value === "http" ? Neon.http : requireMode(value);
}

/**
 * The env word for a transport, for a JSON response.
 *
 * @param value - `NEON_MODE`
 * @returns `websocket` or `http`
 */
export function neonModeName(value: string | undefined): NeonModeName {
  if (value === "http") return "http";
  requireMode(value);
  return "websocket";
}

function requireMode(value: string | undefined): typeof Neon.ws {
  if (value === undefined || value === "websocket") return Neon.ws;
  throw new Error(`NEON_MODE must be "websocket" or "http", got ${JSON.stringify(value)}`);
}
