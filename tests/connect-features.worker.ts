/**
 * Child process for the plain-app test: a URL, no feature.
 *
 * Usage: `bun tests/connect-features.worker.ts <postgresjs|pg|bun>`.
 *
 * It connects to the primary through a frame-counting relay, runs one of each
 * ordinary operation, and prints the frontend messages each one sent and which
 * feature modules the process had loaded. It uses only forms that exist before
 * and after the change, so the same file measures `main` and this branch.
 */

import { schema, t, table } from "../src/dialects/pg/index.js";
import { startFrameProxy } from "../packages/harness/src/frame-proxy.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const notes = table("cf_notes", { id: t.integer().primaryKey(), body: t.text() });
const app = schema({ casing: "snake", tables: [notes] });

const driver = process.argv[2];
const admin = openPostgres();
await admin.unsafe(
  "drop table if exists cf_notes; create table cf_notes (id int primary key, body text not null)",
);

const relay = await startFrameProxy(primaryUrl());
const connect =
  driver === "bun"
    ? (await import("../src/runtime/pg/bun.js")).connect
    : driver === "pg"
      ? (await import("../src/runtime/pg/pg.js")).connect
      : (await import("../src/runtime/pg/postgresjs.js")).connect;

type Db = {
  cf_notes: {
    insert(row: { id: number; body: string }): Promise<unknown>;
    one(query: { where: { id: number } }): Promise<unknown>;
    find(query: { limit: number }): Promise<unknown>;
    update(query: { where: { id: number }; set: { body: string } }): Promise<unknown>;
  };
  tx(run: (tx: Db) => Promise<void>): Promise<void>;
  batch(items: unknown[]): Promise<unknown>;
  close(): Promise<void>;
};

const db = (await (connect as (url: string, options: object) => unknown)(relay.url, {
  schema: app,
  max: 1,
})) as Db;
const counts: Record<string, Record<string, number>> = {};
async function measure(name: string, run: () => Promise<unknown>): Promise<void> {
  await run();
  relay.reset();
  await run2(name, run);
}
let next = 100;
async function run2(name: string, run: () => Promise<unknown>): Promise<void> {
  relay.reset();
  await run();
  counts[name] = relay.frames();
}
await db.cf_notes.find({ limit: 1 });
await measure("insert", () => db.cf_notes.insert({ id: (next += 1), body: "a" }));
await measure("one", () => db.cf_notes.one({ where: { id: 101 } }));
await measure("find", () => db.cf_notes.find({ limit: 5 }));
await measure("update", () =>
  db.cf_notes.update({ where: { id: 101 }, set: { body: String((next += 1)) } }),
);
await measure("tx", () =>
  db.tx(async (tx) => {
    await tx.cf_notes.insert({ id: (next += 1), body: "tx" });
    await tx.cf_notes.find({ limit: 1 });
  }),
);
await measure("batch", () =>
  db.batch([
    db.cf_notes.insert({ id: (next += 1), body: "b1" }),
    db.cf_notes.insert({ id: (next += 1), body: "b2" }),
  ]),
);

const watched =
  /\/src\/(?:runtime\/(?:pg\/)?(?:topology|named|guard|observe[\w-]*)|contracts\/guard|adapters\/pg\/bunsql-named)\.ts$/;
const loaded = Object.keys(require.cache)
  .filter((path) => watched.test(path))
  .map((path) => path.slice(path.indexOf("/src/") + 5))
  .sort();

await db.close();
await relay.close();
await admin.unsafe("drop table if exists cf_notes");
await admin.end({ timeout: 5 });
console.log(JSON.stringify({ counts, loaded }));
process.exit(0);
