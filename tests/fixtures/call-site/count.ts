// Counts the `Error` objects a call makes on Bun. Prints `{ plain, warned }`.
// `Error` objects alive on the JavaScriptCore heap. A swapped `globalThis.Error` does not see
// `new Error()` on Bun, so the heap is read twice (once before, once after, never polled).
import { heapStats } from "bun:jsc";

const errors = (): number => heapStats().objectTypeCounts.Error ?? 0;

const { schema, table, t } = await import("../../../src/dialects/pg/index.js");
const { connect } = await import("../../../src/runtime/pg/postgresjs.js");
const { warnings } = await import("../../../src/runtime/warnings/index.js");

const kv = table("kv", { id: t.id({ supplied: true }), body: t.text() });
const pool = {
  capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
  execute: (text: string) =>
    Promise.resolve({
      rows: text.includes('"kv"') ? [] : [["170000", "PostgreSQL 17"]],
      count: 0,
      notices: [],
    }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
};

const ID = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const read = (db: ReturnType<typeof open>) => db.kv.find({ limit: 1, orderBy: { id: "asc" } });
function open(warned: boolean) {
  return connect(pool, {
    schema: schema({ tables: [kv] }),
    ...(warned ? { warnings: warnings({ env: "development" }) } : {}),
  });
}

async function measure(warned: boolean): Promise<number> {
  const db = open(warned);
  await read(db);
  const before = errors();
  const held = [
    ...Array.from({ length: 100 }, () => read(db)),
    db.kv.insert({ id: ID, body: "b" }),
    db.kv.one({ where: { id: ID } }),
  ];
  await Promise.all(held);
  return errors() - before;
}

console.log(JSON.stringify({ plain: await measure(false), warned: await measure(true) }));
