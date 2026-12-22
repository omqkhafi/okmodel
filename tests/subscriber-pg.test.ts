/**
 * A logical-replication subscriber is refused, as the database a client connects to and as a
 * topology replica (real Postgres).
 */

import { afterEach, beforeEach, expect, spyOn } from "bun:test";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { startStandalonePostgres } from "../packages/harness/src/standalone-postgres.js";

const notes = table("notes", { id: t.text().primaryKey() });
const app = schema({ tables: [notes] });

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const DDL = "create table notes (id text primary key)";
/** `connect = false` makes the `pg_subscription` row with no publisher and no slot. */
const SUBSCRIBE =
  "create subscription okm_sub connection 'dbname=nowhere' publication p with (connect = false)";
const UNSUBSCRIBE = [
  "alter subscription okm_sub set (slot_name = none)",
  "drop subscription okm_sub",
];

async function statements(url: string, ...texts: readonly string[]): Promise<void> {
  const sql = openPostgres(url);
  try {
    for (const text of texts) await sql.unsafe(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** The code of what a lazy query rejects with, or `undefined` when it resolves. */
async function refusedWith(query: PromiseLike<unknown>): Promise<unknown> {
  try {
    await query;
  } catch (error) {
    return (error as { code?: unknown }).code;
  }
  return undefined;
}

let warn: ReturnType<typeof spyOn<Console, "warn">>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

postgresTest(
  gate,
  "a client of a subscriber refuses reads and writes with OKM1957",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await statements(database.url, DDL);
      const before = connect(database.url, { schema: app });
      try {
        expect(await before.notes.find({ limit: 1 })).toEqual([]);
      } finally {
        await before.close();
      }
      await statements(database.url, SUBSCRIBE);
      const db = connect(database.url, { schema: app });
      try {
        expect(await refusedWith(db.notes.find({ limit: 1 }))).toBe("OKM1957");
        expect(await refusedWith(db.notes.count())).toBe("OKM1957");
        expect(await refusedWith(db.notes.insert({ id: "a" }))).toBe("OKM1957");
      } finally {
        await db.close();
        await statements(database.url, ...UNSUBSCRIBE);
      }
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "a subscriber given as a replica gets no reads, warns, and refuses route replica",
  async () => {
    const other = await startStandalonePostgres();
    const database = await createIsolatedDatabase();
    try {
      await statements(database.url, DDL);
      await statements(other.url, DDL, SUBSCRIBE);
      const db = await connect(
        topology({
          primary: database.url,
          replicas: [{ url: other.url, name: "r" }],
          routing: { probe: 100 },
        }),
        { schema: app },
      );
      try {
        await db.connected;
        const deadline = Date.now() + 10_000;
        let code: unknown;
        while (code !== "OKM1957" && Date.now() < deadline) {
          code = await refusedWith(db.notes.find({ limit: 1, route: "replica" }));
          await Bun.sleep(50);
        }
        expect(code).toBe("OKM1957");
        expect(await db.notes.find({ limit: 1 })).toEqual([]);
        const lines = warn.mock.calls.map((call) => String(call[0]));
        expect(lines.filter((line) => line.includes("OKM1957"))).toHaveLength(1);
      } finally {
        await db.close();
      }
    } finally {
      await database.close();
      await other.stop();
    }
  },
  120_000,
);
