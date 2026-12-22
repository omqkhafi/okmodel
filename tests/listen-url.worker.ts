/**
 * Prints the URLs `watch` opened its listen socket on, and what it warned.
 *
 * Spawned by `listen-url.test.ts`: the warning prints once per process. The
 * socket is a stand-in that hears nothing, so no host is resolved.
 * Arguments: the target URL, then the `listen` URL when the caller names one.
 */

import { markPushDriver } from "../src/adapters/capabilities.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { armListen, createClient } from "../src/runtime/client.js";
import { watch } from "../src/runtime/pg/watch.js";

const [target = "", listen] = process.argv.slice(2);
const orders = table("orders", { id: t.integer().primaryKey() }, { watch: watch() });
const app = schema({ casing: "snake", tables: [orders] });

const opened: string[] = [];
armListen(1, async () => async (url) => {
  opened.push(url);
  return {
    listen: async () => undefined,
    unlisten: async () => undefined,
    ping: async () => undefined,
    close: async () => undefined,
  };
});
const pool = {
  capabilities: { transactions: "none", stream: false, listen: true, cancel: false },
  execute: async () => ({ rows: [], rowCount: 0 }),
  batch: async () => [],
  close: async () => undefined,
  stats: () => ({ size: 0, idle: 0, waiting: 0 }),
} as unknown as DriverPool;
markPushDriver(pool, 1);

const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "));
};
const db = createClient(app, pool, {
  targetUrl: target,
  listenUrl: listen ?? target,
  ...(listen === undefined ? {} : { listen }),
});
db.connected.catch(() => undefined);
const sub = db.orders.watch(() => undefined);
await sub.run();
console.log(JSON.stringify({ opened, warnings }));
process.exit(0);
