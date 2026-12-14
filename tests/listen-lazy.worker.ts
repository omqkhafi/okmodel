/**
 * Fresh process: the okmodel entry, a connect, and one query must not load a listen chunk.
 *
 * Parent: tests/listen-lazy.test.ts.
 * `okmodel` is `src/contracts/index.ts`. Connect is `okmodel/pg/postgresjs` and `okmodel/pg/bun`.
 */

import { mock } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";

const loaded: string[] = [];

Bun.plugin({
  name: "listen-spy",
  setup(build) {
    build.onLoad({ filter: /\/listen-(postgresjs|bun|pg|socket)\.ts$/ }, async (args) => {
      loaded.push(args.path);
      return { contents: await Bun.file(args.path).text(), loader: "ts" };
    });
  },
});

const pool = {
  capabilities: {
    transactions: "none",
    stream: false,
    listen: false,
    cancel: false,
  },
  execute: (text: string) => {
    if (text.startsWith("select current_setting")) {
      return Promise.resolve({
        rows: [["170000", "PostgreSQL 17.1", null]],
        count: 1,
        notices: [],
      });
    }
    return Promise.resolve({ rows: [], count: 0, notices: [] });
  },
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
} as DriverPool;

void mock.module("../src/adapters/pg/postgresjs.ts", () => ({
  open: () => pool,
  acceptOpen: () => undefined,
  capabilities: pool.capabilities,
}));

void mock.module("../src/adapters/pg/bunsql.ts", () => ({
  open: () => pool,
  acceptOpen: () => undefined,
  capabilities: pool.capabilities,
  markClientPool: () => undefined,
}));

await import("../src/contracts/index.js");
const { schema, t, table } = await import("../src/dialects/pg/index.js");
const notes = table("notes", { id: t.text().primaryKey(), title: t.text() });
const app = schema({ tables: [notes] });

const { connect: connectPostgres } = await import("../src/runtime/pg/postgresjs.js");
const { connect: connectBun } = await import("../src/runtime/pg/bun.js");

const postgres = connectPostgres(pool, { schema: app });
await postgres.connected;
await postgres.notes.find({ limit: 1 });
await postgres.close();

const bun = connectBun(pool, { schema: app });
await bun.connected;
await bun.notes.find({ limit: 1 });
await bun.close();

const names = loaded.map((path) => path.slice(path.lastIndexOf("/") + 1));
process.stdout.write(`${JSON.stringify(names)}\n`);
