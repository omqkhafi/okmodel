/**
 * A listen still opens after connect and one query.
 *
 * The opener loads on that listen, not at import. The module list is
 * tests/listen-lazy.test.ts.
 */

import { expect } from "bun:test";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { listen } from "../src/runtime/pg/listen.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();
const notes = table("held_notes", { id: t.text().primaryKey() });
const app = schema({ tables: [notes] });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

postgresTest(
  gate,
  "a query does not open a listen socket, and a later listen still receives a notify",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const db = connect(database.url, { schema: app, max: 1 });
    try {
      await admin.unsafe("create table held_notes (id text primary key)");
      await db.connected;
      await db.held_notes.insert({ id: "one" });
      let calls = 0;
      const sub = listen(db, "okm_lazy", () => {
        calls += 1;
      });
      await sub.run();
      expect(calls).toBe(1);
      await db.tx(async (tx) => {
        await tx.notify("okm_lazy");
      });
      const deadline = Date.now() + 5_000;
      while (calls < 2) {
        if (Date.now() > deadline) throw new Error("timed out waiting for notify");
        await sleep(20);
      }
      await sub.stop();
      expect(sub.state).toBe("stopped");
    } finally {
      await db.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);
