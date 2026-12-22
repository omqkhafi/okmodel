/**
 * Prints the warnings `watch` writes when it cannot listen on one URL.
 *
 * Spawned by `connection-text.test.ts`: the warning prints once per process.
 * Arguments: `postgres.js` or `pg`, then `refused` (a closed port), `silent`
 * (a socket that accepts and never answers), or a database URL with the
 * `orders` table, and after it the `listen` URL when there is one. A database
 * URL also prints the watch state.
 */

import net from "node:net";

import { schema, table, t } from "../src/dialects/pg/index.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { watch } from "../src/runtime/pg/watch.js";

const [driver, mode = "", listen] = process.argv.slice(2);
const live = mode.startsWith("postgres");
const orders = table("orders", { id: t.integer().primaryKey() }, { watch: watch() });
const app = schema({ casing: "snake", tables: [orders] });

const server = net.createServer((socket) => {
  socket.on("error", () => undefined);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as net.AddressInfo).port;
if (mode === "refused") await new Promise((resolve) => server.close(resolve));

const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "));
};
const url = live ? mode : `postgres://okm:okm@127.0.0.1:${String(port)}/okm`;
const db = (driver === "pg" ? connectPg : connectPostgres)(url, {
  schema: app,
  max: 2,
  ...(listen === undefined ? {} : { listen }),
});
db.connected.catch(() => undefined);
const sub = db.orders.watch(() => undefined);
await Promise.race([
  sub.run().catch(() => undefined),
  new Promise((resolve) => setTimeout(resolve, 8_000)),
]);
console.log(JSON.stringify(live ? { warnings, state: sub.state } : warnings));
process.exit(0);
