// Runs one failing read through every call shape and prints the stack of each error.
// Node and Bun both run this file against the same build in ./dist.
import { connect } from "./dist/runtime/pg/postgresjs.js";
import { schema, table, t } from "./dist/dialects/pg/index.js";
import { warnings } from "./dist/runtime/warnings/index.js";
import { watch } from "./dist/runtime/pg/watch.js";

const notes = table("notes", { id: t.id({ supplied: true }), body: t.text() }, { watch: watch() });
const pool = {
  capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
  execute: (text) =>
    text.includes('"notes"')
      ? Promise.reject(Object.assign(new Error("connection reset"), { code: "08006" }))
      : Promise.resolve({ rows: [["170000", "PostgreSQL 17"]], count: 1, notices: [] }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
};
const db = connect(pool, {
  schema: schema({ tables: [notes] }),
  ...(process.env.WARNINGS === "1" ? { warnings: warnings({ env: "development" }) } : {}),
});

const out = {};
const keep = (name, error) => {
  out[name] = String(error.stack).split("\n");
};

async function viaAwait() {
  try {
    await db.notes.find({ limit: 5 });
  } catch (error) {
    keep("await", error);
  }
}
async function viaThen() {
  await db.notes.find({ limit: 5 }).then(undefined, (error) => keep("then", error));
}
async function viaAll() {
  try {
    await Promise.all([db.notes.find({ limit: 5 })]);
  } catch (error) {
    keep("all", error);
  }
}
async function viaReturn() {
  const inner = () => db.notes.find({ limit: 5 });
  try {
    await inner();
  } catch (error) {
    keep("return", error);
  }
}
async function viaWrite() {
  try {
    await db.notes.insert({ id: "a", body: "b" });
  } catch (error) {
    keep("write", error);
  }
}
async function viaSubscription() {
  await new Promise((resolve) => {
    const sub = db.notes.watch(
      {
        query: { limit: 5 },
        onError: (error) => {
          keep("subscription", error);
          void sub.stop().then(resolve);
        },
      },
      () => undefined,
    );
  });
}

await viaAwait();
await viaThen();
await viaAll();
await viaReturn();
await viaWrite();
await viaSubscription();
console.log(JSON.stringify(out));
process.exit(0);
