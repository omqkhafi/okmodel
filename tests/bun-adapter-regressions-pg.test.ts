/**
 * Bun.sql adapter regressions, each named after the bug it guards, on a real server.
 *
 * Every case runs only on Bun.sql, so a process that is not Bun fails the first test instead of
 * skipping the file. `REQUIRE_DOCKER=1` turns a missing Postgres into a failure
 * (`postgresTest`), and the Postgres CI shards set it.
 *
 * - a `Promise.all` in `tx()` with one failing task rejects the others and keeps none of the rows
 * - a query made on a transaction handle and first awaited after COMMIT or ROLLBACK rejects
 * - `release()` while a statement of an open transaction still runs does not give the
 *   connection to another caller
 * - a number-mode `bigint` at 2^52 + 1 round-trips exactly
 * - a `Date` round-trips through `date`, `timestamp`, and `timestamptz`, and an Invalid Date is
 *   refused
 */

import { expect, test } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { OkmError } from "../src/contracts/error.js";
import {
  bigint,
  date,
  integer,
  schema,
  table,
  text,
  timestamp,
  timestamptz,
} from "../src/dialects/pg/index.js";
import { withClient } from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();
const bunTest = driverTest(gate, "Bun.sql");

const notes = table("notes", { id: integer().primaryKey(), title: text() });
const plain = schema({ casing: "snake", tables: [notes] });

const stamped = table("stamped", {
  id: integer().primaryKey(),
  day: date({ mode: "date" }),
  local: timestamp({ mode: "date" }),
  at: timestamptz({ mode: "date" }),
});
const dated = schema({ casing: "snake", tables: [stamped] });

const wides = table("wides", { id: integer().primaryKey(), wide: bigint({ as: "number" }) });
const wide = schema({ casing: "snake", tables: [wides] });

/** Runs one promise to its end and returns what it rejected with, or `undefined`. */
async function failure(run: PromiseLike<unknown>): Promise<unknown> {
  try {
    await run;
    return undefined;
  } catch (error) {
    return error;
  }
}

test("these regressions run on Bun", () => {
  expect(typeof Bun).toBe("object");
});

bunTest(
  "Promise.all in tx() with one failing task rejects the others and keeps none of their rows",
  async () => {
    await withClient("Bun.sql", plain, async (db) => {
      const outcomes: unknown[] = [];
      const watch = <T>(index: number, run: PromiseLike<T>): Promise<void> =>
        Promise.resolve(run).then(
          () => void (outcomes[index] = "ok"),
          (error: unknown) => void (outcomes[index] = error),
        );
      const thrown = await failure(
        db.tx(async (tx) => {
          await Promise.all([
            watch(0, tx.notes.insert({ id: 1, title: "first" })),
            watch(1, tx.notes.insert({ id: 1, title: "duplicate" })),
            watch(2, tx.notes.insert({ id: 3, title: "after" })),
            watch(3, tx.notes.insert({ id: 4, title: "last" })),
          ]);
        }),
      );
      expect(thrown).toBeInstanceOf(OkmError);
      expect(String((thrown as OkmError).message)).toContain("Unique violation");
      // The failing task carries the server's error. Each task queued behind it rejects too.
      expect(outcomes[1]).toBeInstanceOf(OkmError);
      expect(outcomes[2]).toBeInstanceOf(OkmError);
      expect(outcomes[3]).toBeInstanceOf(OkmError);
      expect(await db.notes.find({ limit: 10 })).toEqual([]);
      await db.notes.insert({ id: 9, title: "next" });
      expect(await db.notes.count()).toBe(1);
    });
  },
  30_000,
);

bunTest(
  "a query made on a transaction handle and first awaited after COMMIT rejects and writes nothing",
  async () => {
    await withClient("Bun.sql", plain, async (db) => {
      let late: PromiseLike<unknown> | undefined;
      await db.tx(async (tx) => {
        await tx.notes.insert({ id: 1, title: "kept" });
        late = tx.notes.insert({ id: 2, title: "late" });
      });
      expect(await failure(late as PromiseLike<unknown>)).toBeInstanceOf(OkmError);
      expect(await db.notes.find({ limit: 10 })).toEqual([{ id: 1, title: "kept" }]);
    });
  },
  30_000,
);

bunTest(
  "a query made on a transaction handle and first awaited after ROLLBACK rejects and writes nothing",
  async () => {
    await withClient("Bun.sql", plain, async (db) => {
      let late: PromiseLike<unknown> | undefined;
      await failure(
        db.tx(async (tx) => {
          await tx.notes.insert({ id: 1, title: "undone" });
          late = tx.notes.insert({ id: 2, title: "late" });
          throw new Error("roll back");
        }),
      );
      expect(await failure(late as PromiseLike<unknown>)).toBeInstanceOf(OkmError);
      expect(await db.notes.find({ limit: 10 })).toEqual([]);
    });
  },
  30_000,
);

bunTest(
  "release() while a statement of an open transaction runs does not hand the connection to another caller",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const pool = openBun({ url: database.url, max: 1 });
    try {
      await admin.unsafe("create table held (id int primary key)");
      const connection = await pool.reserve?.();
      if (connection === undefined) throw new Error("Bun.sql declares reserve");
      await connection.execute("begin");
      await connection.execute("insert into held values (1)");
      const sleepMs = 600;
      const started = Date.now();
      const running = connection.execute(`select pg_sleep(${String(sleepMs / 1_000)})`);
      const released = connection.release();
      // The pool has one connection, so this call waits for it. It must not run
      // on the backend while the transaction is open.
      const other = await pool.execute(
        "select (select count(*) from held)::int as rows, pg_current_xact_id_if_assigned() is null as clean",
      );
      const waited = Date.now() - started;
      await running.catch(() => undefined);
      await released;
      // Wire values are text: zero rows, and no transaction id assigned on this backend.
      expect(other.rows[0]).toEqual(["0", "t"]);
      expect(waited).toBeGreaterThanOrEqual(sleepMs - 50);
      expect(Number((await admin.unsafe("select count(*)::int as n from held"))[0]?.n)).toBe(0);
    } finally {
      await pool.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

bunTest(
  "number-mode bigint at 2^52 + 1 round-trips exactly",
  async () => {
    await withClient("Bun.sql", wide, async (db) => {
      const exact = 2 ** 52 + 1;
      await db.wides.insert({ id: 1, wide: exact });
      const [row] = await db.wides.find({ where: { wide: exact }, limit: 1 });
      expect(row?.wide).toBe(exact);
      expect(await db.wides.count({ where: { wide: exact - 1 } })).toBe(0);
    });
  },
  30_000,
);

bunTest(
  "a Date round-trips through date, timestamp, and timestamptz, and an Invalid Date is refused",
  async () => {
    await withClient("Bun.sql", dated, async (db) => {
      const at = new Date("2026-03-29T01:30:00.123Z");
      const local = new Date("2026-10-25T00:30:00.000Z");
      const day = new Date("2026-12-31T00:00:00.000Z");
      await db.stamped.insert({ id: 1, day, local, at });
      const [row] = await db.stamped.find({ where: { id: 1 }, limit: 1 });
      expect(row?.at.toISOString()).toBe(at.toISOString());
      expect(row?.local.toISOString()).toBe(local.toISOString());
      expect(row?.day.toISOString().slice(0, 10)).toBe("2026-12-31");
      for (const field of ["day", "local", "at"] as const) {
        const refused = await failure(
          db.stamped.insert({ id: 2, day, local, at, [field]: new Date(Number.NaN) }),
        );
        expect(refused).toBeInstanceOf(OkmError);
      }
      expect(await db.stamped.count()).toBe(1);
    });
  },
  30_000,
);
