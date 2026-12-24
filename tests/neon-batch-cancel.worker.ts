/**
 * Node child of `neon-batch-cancel.test.ts`: a WebSocket `batch()` is cancelled while it waits for
 * the pool's only connection. The client's methods are stand-ins, so no socket opens. A query answers after
 * a delay, which keeps the release of the cancelled batch pending while its rejection settles.
 */

import { Client } from "@neondatabase/serverless";

import { Neon, open } from "../src/adapters/pg/neon.js";

const sent: string[] = [];

// Neon's `Pool` always builds its own `Client`, so the stand-in replaces the methods it inherits.
Object.assign(Client.prototype, {
  connect(this: { _queryable: boolean }, done: (error?: Error) => void): void {
    this._queryable = true;
    setImmediate(done);
  },
  query(config: { readonly text: string }): Promise<object> {
    sent.push(config.text);
    const result = { command: "", rowCount: 0, rows: [], fields: [] };
    return new Promise((resolve) => setTimeout(resolve, 20, result));
  },
  end(this: { connection: { stream: { emit(event: "close"): void } } }, done?: () => void): void {
    this.connection.stream.emit("close");
    done?.();
  },
});

const pool = await open({
  url: "postgres://okm:okm@localhost/okm",
  transport: Neon.ws,
  max: 1,
});
const first = await pool.reserve!();
const controller = new AbortController();
const waiting = pool.batch([{ text: "select 'batch'" }], { signal: controller.signal });
controller.abort();
await first.release();
try {
  await waiting;
  console.log("answered");
} catch (error) {
  console.log(`caught ${String((error as { kind?: string }).kind)}`);
}
console.log(`idle ${String(pool.stats?.().idle)}`);
console.log(`sent batch ${String(sent.includes("select 'batch'"))}`);
const next = await pool.reserve!();
await next.release();
console.log("reserved again");
await pool.close();
