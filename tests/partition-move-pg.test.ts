/**
 * A typed row move through `update`, on a real server.
 *
 * A column that is in the primary key and in the partition key may change when `where` names its
 * current value. The server moves the row. Every other primary-key column stays OKM1190.
 */

import { expect } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { gte, schema, table, t } from "../src/dialects/pg/index.js";
import { partition } from "../src/dialects/pg/partition.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { versioned } from "../src/runtime/traits/index.js";
import { From, watch } from "../src/runtime/pg/watch.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();

type Sql = ReturnType<typeof openPostgres>;
type Change = {
  readonly op: string;
  readonly key: Readonly<Record<string, unknown>>;
};
type Handle = { run(): Promise<void>; stop(): Promise<void> };
type Events = {
  update(options: object): Promise<unknown>;
  insert(options: object, more?: object): Promise<unknown>;
  find(options?: object): Promise<readonly Record<string, unknown>[]>;
  watch(name: string, options: object, handler: (changes: readonly Change[]) => unknown): Handle;
};
type Db = {
  events: Events;
  tx<T>(options: { retry?: number }, run: (tx: { events: Events }) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), note: t.text() },
  {
    primaryKey: ["id", "occurredAt"],
    watch: watch({ notify: false, feed: { keep: "1d" } }),
    partition: partition({ by: "range", key: "occurredAt", timeZone: "UTC" }),
    partitions: {
      march: { from: "2026-03-01", to: "2026-04-01" },
      april: { from: "2026-04-01", to: "2026-05-01" },
    },
  },
);

/** Applies the declaration to a fresh database and opens a client on it. */
async function withDb(
  app: { readonly catalog: Catalog },
  run: (db: Db, sql: Sql, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const db = connect(database.url, {
    schema: app as never,
    max: 4,
  }) as unknown as Db;
  try {
    const plan = planMigration({
      before: catalog([]),
      after: app.catalog,
      schema: "public",
      name: "create",
    });
    for (const step of plan.steps) await sql.unsafe(step.sql);
    await run(db, sql, database.url);
  } finally {
    await db.close();
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

async function refusal(run: () => Promise<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

async function home(sql: Sql, id: number): Promise<string> {
  const rows = await sql.unsafe(
    `select tableoid::regclass::text as part from events where id = ${String(id)}`,
  );
  return String(rows[0]?.part);
}

const app = schema({ casing: "snake", tables: [events] });
const MARCH = "2026-03-15T00:00:00.000Z";
const APRIL = "2026-04-02T00:00:00.000Z";

postgresTest(
  gate,
  "update moves a row to another partition when where names the current key",
  async () => {
    await withDb(app, async (db, sql) => {
      await db.events.insert({ id: 7, occurredAt: MARCH, note: "x" });
      expect(await home(sql, 7)).toBe("events_march");
      await db.events.update({
        where: { id: 7, occurredAt: MARCH },
        set: { occurredAt: APRIL },
      });
      expect(await home(sql, 7)).toBe("events_april");
      // The plain statement: no helper, the server moves the row.
      const rows = await sql.unsafe(`select count(*)::int as n from events where id = 7`);
      expect(rows[0]?.n).toBe(1);
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a move without the current key in where, or with a range there, is OKM1190",
  async () => {
    await withDb(app, async (db) => {
      await db.events.insert({ id: 7, occurredAt: MARCH, note: "x" });
      for (const where of [
        { id: 7 },
        { id: 7, occurredAt: gte(MARCH) },
        { id: 7, occurredAt: null },
      ]) {
        const error = await refusal(() => db.events.update({ where, set: { occurredAt: APRIL } }));
        expect(error.code).toBe("OKM1190");
        expect(error.message).toContain("Moving a row needs its current occurredAt in where.");
        expect(error.fix?.summary).toContain("occurredAt");
      }
    });
  },
  30_000,
);

postgresTest(
  gate,
  "the other primary-key column stays OKM1190 and the message names the reason",
  async () => {
    await withDb(app, async (db) => {
      const error = await refusal(() =>
        db.events.update({
          where: { id: 7, occurredAt: MARCH },
          set: { id: 8 },
        }),
      );
      expect(error.code).toBe("OKM1190");
      expect(error.message).toContain("primary key outside the partition key (occurredAt)");
      expect(error.message).toContain("Only a column in both");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a list of rows moves each row, and the id shorthand is checked",
  async () => {
    await withDb(app, async (db, sql) => {
      await db.events.insert({ id: 1, occurredAt: MARCH, note: "a" });
      await db.events.insert({ id: 2, occurredAt: MARCH, note: "b" });
      await db.events.update([
        { where: { id: 1, occurredAt: MARCH }, set: { occurredAt: APRIL } },
        { where: { id: 2, occurredAt: MARCH }, set: { occurredAt: APRIL } },
      ]);
      expect(await home(sql, 1)).toBe("events_april");
      expect(await home(sql, 2)).toBe("events_april");
      const error = await refusal(() =>
        db.events.update([{ id: 1, set: { occurredAt: "2026-03-20T00:00:00.000Z" } }]),
      );
      expect(error.message).toContain("Moving a row needs its current occurredAt in where.");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a move to a period with no partition is no_partition and names the fix",
  async () => {
    await withDb(app, async (db, sql) => {
      await db.events.insert({ id: 7, occurredAt: MARCH, note: "x" });
      const error = await refusal(() =>
        db.events.update({
          where: { id: 7, occurredAt: MARCH },
          set: { occurredAt: "2027-01-02T00:00:00.000Z" },
        }),
      );
      expect(error.kind).toBe("check");
      expect(error.fieldReason).toBe("no_partition");
      expect(error.message).toContain("occurred_at = 2027-01-02");
      expect(error.fix?.summary).toContain("okm partitions maintain");
      expect(await home(sql, 7)).toBe("events_march");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "the feed deletes the old key and updates the new one when a row moves",
  async () => {
    await withDb(app, async (db, sql) => {
      await db.events.insert({ id: 7, occurredAt: MARCH, note: "x" });
      await sql.unsafe("truncate okm_changes");
      const seen: string[] = [];
      const sub = db.events.watch("moves", { from: From.start, maxLag: "30s" }, (changes) => {
        for (const change of changes) {
          seen.push(`${change.op}:${String(change.key.id)}/${String(change.key.occurredAt)}`);
        }
      });
      await sub.run();
      await db.events.update({
        where: { id: 7, occurredAt: MARCH },
        set: { occurredAt: APRIL },
      });
      for (let attempt = 0; attempt < 100 && seen.length < 2; attempt += 1) {
        await sub.run();
        if (seen.length < 2) await new Promise((resolve) => setTimeout(resolve, 30));
      }
      const stored = await sql.unsafe(`select op, key::text as key from okm_changes order by seq`);
      expect(stored.map((row) => String(row.op)).sort()).toEqual(["delete", "update"]);
      expect(seen.sort()).toHaveLength(2);
      expect(seen.some((line) => line.startsWith("delete:7/2026-03-15"))).toBe(true);
      expect(seen.some((line) => line.startsWith("update:7/2026-04-02"))).toBe(true);
      await sub.stop();
    });
  },
  30_000,
);

/** Moves row 7 to April in a transaction of its own and holds it open for `ms`, then commits. */
async function holdMove(url: string, ms: number): Promise<() => Promise<void>> {
  const holder = openPostgres(url);
  let locked: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const done = holder
    .begin(async (tx) => {
      await tx.unsafe(
        `update events set occurred_at = '${APRIL}' where id = 7 and occurred_at = '${MARCH}'`,
      );
      locked();
      await new Promise((resolve) => setTimeout(resolve, ms));
    })
    .finally(() => holder.end({ timeout: 5 }));
  await ready;
  return async () => {
    await done;
  };
}

postgresTest(
  gate,
  "a concurrent writer on the row that moves gets 40001 serialization, and tx() retries it",
  async () => {
    await withDb(app, async (db, sql, url) => {
      await db.events.insert({ id: 7, occurredAt: MARCH, note: "x" });

      // Outside tx(): the server answers 40001 even in READ COMMITTED, and the call reports it.
      let finish = await holdMove(url, 400);
      const plain = await refusal(() =>
        db.events.update({
          where: { id: 7, occurredAt: MARCH },
          set: { note: "late" },
        }),
      );
      await finish();
      expect(plain.kind).toBe("serialization");
      expect(await home(sql, 7)).toBe("events_april");

      // Inside tx(): the callback runs again. The row has left March, so the second run changes none.
      await sql.unsafe(
        `update events set occurred_at = '${MARCH}' where id = 7 and occurred_at = '${APRIL}'`,
      );
      finish = await holdMove(url, 400);
      let runs = 0;
      const count = await db
        .tx({ retry: 2 }, async (tx) => {
          runs += 1;
          return tx.events.update({
            where: { id: 7, occurredAt: MARCH },
            set: { note: "late" },
          });
        })
        .finally(finish);
      expect(runs).toBe(2);
      expect(count).toEqual({ count: 0 });
      expect(await home(sql, 7)).toBe("events_april");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "an upsert that names the partition key is refused before any SQL",
  async () => {
    await withDb(app, async (db, sql) => {
      await db.events.insert({ id: 7, occurredAt: MARCH, note: "x" });
      for (const update of [["occurredAt"], ["note", "occurredAt"]]) {
        const error = await refusal(() =>
          db.events.insert(
            { id: 7, occurredAt: MARCH, note: "y" },
            { onConflict: { on: ["id", "occurredAt"], update } },
          ),
        );
        expect(error.code).toBe("OKM1190");
        expect(error.message).toContain("is a primary key and a partition key");
        expect(error.message).toContain("An upsert cannot move a row");
      }
      // Naming the other column is fine, and the row stays where it was.
      await db.events.insert(
        { id: 7, occurredAt: MARCH, note: "y" },
        { onConflict: { on: ["id", "occurredAt"], update: ["note"] } },
      );
      expect(await home(sql, 7)).toBe("events_march");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a partition column outside the primary key, and a table with no key, still update as before",
  async () => {
    const loose = table(
      "readings",
      { id: t.integer(), at: t.timestamptz(), note: t.text() },
      {
        partition: partition({ by: "range", key: "at", timeZone: "UTC" }),
        partitions: {
          march: { from: "2026-03-01", to: "2026-04-01" },
          april: { from: "2026-04-01", to: "2026-05-01" },
        },
      },
    );
    const keyed = table(
      "tickets",
      { id: t.integer().primaryKey(), at: t.timestamptz(), note: t.text() },
      {
        partition: partition({ by: "range", key: "at", timeZone: "UTC" }),
        partitions: {
          march: { from: "2026-03-01", to: "2026-04-01" },
          april: { from: "2026-04-01", to: "2026-05-01" },
        },
      },
    );
    await withDb(schema({ casing: "snake", tables: [loose] }), async (db, sql) => {
      const readings = (db as unknown as { readings: Events }).readings;
      await readings.insert({ id: 1, at: MARCH, note: "x" });
      await readings.update({ where: { id: 1 }, set: { at: APRIL } });
      const rows = await sql.unsafe(`select tableoid::regclass::text as part from readings`);
      expect(rows[0]?.part).toBe("readings_april");
    });
    // The partition column is not in the key, so PostgreSQL refuses the table itself: unchanged.
    expect(() => schema({ casing: "snake", tables: [keyed] }).catalog).toThrow(
      /must include partition column/,
    );
  },
  30_000,
);

postgresTest(
  gate,
  "a versioned update moves a row with its version check, and refuses a move that does not pin the old key",
  async () => {
    const ledger = table(
      "ledger",
      { id: t.integer(), occurredAt: t.timestamptz(), note: t.text() },
      {
        primaryKey: ["id", "occurredAt"],
        traits: [versioned()],
        partition: partition({ by: "range", key: "occurredAt", timeZone: "UTC" }),
        partitions: {
          march: { from: "2026-03-01", to: "2026-04-01" },
          april: { from: "2026-04-01", to: "2026-05-01" },
        },
      },
    );
    await withDb(schema({ casing: "snake", tables: [ledger] }), async (db, sql) => {
      const rows = (db as unknown as { ledger: Events }).ledger;
      const where = async (id: number): Promise<string> => {
        const found = await sql.unsafe(
          `select tableoid::regclass::text as part, version from ledger where id = ${String(id)}`,
        );
        return `${String(found[0]?.part)} v${String(found[0]?.version)}`;
      };
      await rows.insert({ id: 3, occurredAt: MARCH, note: "x" });
      expect(await where(3)).toBe("ledger_march v1");
      // The check and the move are one statement: the version bumps and the row changes child.
      await rows.update({
        where: { id: 3, occurredAt: MARCH },
        set: { occurredAt: APRIL },
        version: 1,
      });
      expect(await where(3)).toBe("ledger_april v2");
      expect((await sql.unsafe(`select count(*)::int as n from ledger`))[0]?.n).toBe(1);
      // A stale version is a conflict, and the row stays where it is.
      const stale = await refusal(() =>
        rows.update({
          where: { id: 3, occurredAt: APRIL },
          set: { occurredAt: MARCH },
          version: 1,
        }),
      );
      expect(stale.category).toBe("conflict");
      expect(await where(3)).toBe("ledger_april v2");
      // Without the old key in where the move is OKM1190, and nothing is written.
      const loose = await refusal(() =>
        rows.update({ where: { id: 3 }, set: { occurredAt: MARCH }, version: 2 }),
      );
      expect(loose.code).toBe("OKM1190");
      expect(loose.message).toContain("Moving a row needs its current occurredAt in where.");
      expect(await where(3)).toBe("ledger_april v2");
    });
  },
  30_000,
);
