/**
 * Write API depth on real Postgres.
 *
 * One upsert statement, twenty parallel increments, a limited delete that
 * does not scan 200,000 rows, Date fragments on each server driver in
 * `Asia/Riyadh`, and a 100,000-row insert with and without `returning: false`.
 */

import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openNode } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  t,
  fragment,
  ident,
  inc,
  index,
  raw,
  schema,
  table,
  lt,
} from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectNode } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import type { Connected } from "../src/runtime/types.js";
import { testing } from "../src/tooling/testing/index.js";

/** Where the measurement files go: a folder under the OS temp directory, made on first use. */
function artifactDir(): string {
  const dir = join(tmpdir(), "okm-write-api-depth");
  mkdirSync(dir, { recursive: true });
  return dir;
}

const rateHits = table(
  "rateHits",
  {
    id: t.id(),
    key: t.text(),
    windowStart: t.text(),
    hits: t.integer(),
    label: t.text(),
  },
  { unique: { window: ["key", "windowStart"] } },
);

const events = table(
  "events",
  {
    id: t.text().primaryKey(),
    createdAt: t.timestamptz(),
  },
  { indexes: (columns) => [index(columns.createdAt)] },
);

const notes = table("notes", {
  id: t.text().primaryKey(),
  title: t.text(),
});

const counterApp = schema({ casing: "snake", tables: [rateHits] });
const eventApp = schema({ casing: "snake", tables: [events] });
const noteApp = schema({ casing: "snake", tables: [notes] });

const gate = await loadPostgresGate();

postgresTest(
  gate,
  "a counter upsert is one statement",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(counterApp.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      const pool = openPostgres({
        url: primaryUrl(),
        searchPath: schemaName,
        max: 4,
        idleTimeout: 0,
      });
      const harness = await testing(Promise.resolve(pool), { schema: counterApp, migrate: false });
      try {
        await harness.db.connected;
        const described = await harness.db.rateHits
          .insert(
            { key: "k", windowStart: "w", hits: 1, label: "n" },
            { onConflict: { on: ["key", "windowStart"], update: { hits: inc(1) } } },
          )
          .sql();
        expect(described.statements).toHaveLength(1);
        expect(
          described.statements[0]?.text.replace(/"[^"]+"\."rate_hits"/g, '"rate_hits"'),
        ).toContain(
          'on conflict ("key", "window_start") do update set "hits" = "rate_hits"."hits" +',
        );
        await harness.expectQueries(1, () =>
          harness.db.rateHits.insert(
            { key: "k", windowStart: "w", hits: 1, label: "n" },
            { onConflict: { on: ["key", "windowStart"], update: { hits: inc(1) } } },
          ),
        );
      } finally {
        await harness.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "twenty parallel increments of one key total 20",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(counterApp.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      const db = connectPostgres(
        openPostgres({ url: primaryUrl(), searchPath: schemaName, max: 8, idleTimeout: 0 }),
        { schema: counterApp },
      );
      try {
        await db.connected;
        await Promise.all(
          Array.from({ length: 20 }, () =>
            db.rateHits.insert(
              { key: "hot", windowStart: "w", hits: 1, label: "n" },
              { onConflict: { on: ["key", "windowStart"], update: { hits: inc(1) } } },
            ),
          ),
        );
        const rows = await db.rateHits.find({ where: { key: "hot" }, limit: 5 });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.hits).toBe(20);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a limited delete of an indexed predicate does not scan 200000 rows",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(eventApp.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      await sql.unsafe(
        `insert into ${schemaName}."events" (id, created_at) select g::text, timestamptz '2020-01-01+00' + (g * interval '1 second') from generate_series(1, 200000) g`,
      );
      await sql.unsafe(`analyze ${schemaName}."events"`);
      const db = connectPostgres(
        openPostgres({ url: primaryUrl(), searchPath: schemaName, max: 1, idleTimeout: 0 }),
        { schema: eventApp },
      );
      try {
        await db.connected;
        const cutoff = "2020-01-01T13:53:20.000Z";
        const described = await db.events
          .delete({ where: { createdAt: lt(cutoff) }, limit: 10_000 })
          .sql();
        const statement = described.statements[0];
        if (statement === undefined) throw new Error("missing delete");
        const explained = await sql.unsafe(`explain ${statement.text}`, [
          ...(statement.params ?? []),
        ]);
        const plan = explained
          .map((row) => row["QUERY PLAN"])
          .filter((line): line is string => typeof line === "string")
          .join("\n");
        writeFileSync(
          join(artifactDir(), "delete-limit-explain.txt"),
          `${statement.text}\n\n${plan}\n`,
        );
        expect(plan).toContain("Limit");
        expect(plan).toContain("Index");
        expect(plan.includes("Seq Scan")).toBe(false);
      } finally {
        await db.close();
      }
    });
  },
  120_000,
);

const DRIVERS = [
  {
    name: "postgres.js",
    open: (searchPath: string) =>
      openPostgres({ url: primaryUrl(), searchPath, max: 1, idleTimeout: 0 }),
    connect: (pool: DriverPool) => connectPostgres(pool, { schema: eventApp }),
  },
  {
    name: "node-postgres",
    open: (searchPath: string) =>
      openNode({ url: primaryUrl(), searchPath, max: 1, idleTimeout: 0 }),
    connect: (pool: DriverPool) => connectNode(pool, { schema: eventApp }),
  },
  {
    name: "bun.sql",
    open: (searchPath: string) =>
      openBun({ url: primaryUrl(), searchPath, max: 1, idleTimeout: 0 }),
    connect: (pool: DriverPool) => connectBun(pool, { schema: eventApp }),
  },
] as const;

postgresTest(
  gate,
  "a fragment Date is timestamptz on each driver when TimeZone is Asia/Riyadh",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(eventApp.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      await sql.unsafe(
        `insert into ${schemaName}."events" (id, created_at) values ('early', timestamptz '2024-01-01+00'), ('late', timestamptz '2024-12-01+00')`,
      );
      const cutoff = new Date("2024-06-01T00:00:00.000Z");
      const texts: string[] = [];
      for (const driver of DRIVERS) {
        const pool = driver.open(schemaName);
        const db = await Promise.resolve(driver.connect(pool) as Connected<typeof eventApp>);
        try {
          await db.connected;
          const utc = await db.events.find({
            where: { createdAt: fragment`${fragment.column} < ${cutoff}` },
            orderBy: { id: "asc" },
            limit: 5,
          });
          await pool.execute("select set_config('TimeZone', 'Asia/Riyadh', false)");
          const zone = await pool.execute("select current_setting('TimeZone')");
          expect(zone.rows[0]?.[0], driver.name).toBe("Asia/Riyadh");
          const described = await db.events
            .find({
              where: { createdAt: fragment`${fragment.column} < ${cutoff}` },
              orderBy: { id: "asc" },
              limit: 5,
            })
            .sql();
          const text = "text" in described ? described.text : "";
          texts.push(text);
          expect(text, driver.name).toContain("::timestamptz");
          expect(described.params, driver.name).toContain(cutoff.toISOString());
          const zoned = await db.events.find({
            where: { createdAt: fragment`${fragment.column} < ${cutoff}` },
            orderBy: { id: "asc" },
            limit: 5,
          });
          expect(
            utc.map((row) => row.id),
            driver.name,
          ).toEqual(["early"]);
          expect(
            zoned.map((row) => row.id),
            driver.name,
          ).toEqual(["early"]);
          class EventId {
            id = "";
          }
          const rawRows = await raw(
            db.events,
            EventId,
            "read",
            fragment`select ${ident("id")} from events where ${ident("createdAt")} < ${cutoff} order by ${ident("id")}`,
          );
          expect(
            rawRows.map((row) => row.id),
            driver.name,
          ).toEqual(["early"]);
        } finally {
          await db.close();
        }
      }
      expect(texts[0]).toBe(texts[1]);
      expect(texts[1]).toBe(texts[2]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "insert of 100000 rows with and without returning false",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(noteApp.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      const db = connectPostgres(
        openPostgres({ url: primaryUrl(), searchPath: schemaName, max: 1, idleTimeout: 0 }),
        { schema: noteApp },
      );
      try {
        await db.connected;
        const rows = Array.from({ length: 100_000 }, (_, index) => ({
          id: String(index),
          title: "t",
        }));
        const withRows = await timed(() => db.notes.insert(rows));
        expect(withRows.value.length).toBe(100_000);
        await db.notes.delete({}).all("clear the measurement");
        const without = await timed(() => db.notes.insert(rows, { returning: false }));
        expect(without.value).toEqual({ count: 100_000 });
        expect(await db.notes.count()).toBe(100_000);
        const table = {
          rows: 100_000,
          withReturningMs: Math.round(withRows.ms),
          returningFalseMs: Math.round(without.ms),
        };
        writeFileSync(
          join(artifactDir(), "insert-count-100k.json"),
          `${JSON.stringify(table, null, 2)}\n`,
        );
        console.log(JSON.stringify(table));
      } finally {
        await db.close();
      }
    });
  },
  300_000,
);

async function timed<T>(
  run: () => Promise<T>,
): Promise<{ readonly value: T; readonly ms: number }> {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
}
