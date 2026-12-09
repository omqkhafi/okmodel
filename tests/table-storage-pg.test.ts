/**
 * Generate, check, and pull of table storage on Postgres, and the combinations
 * the server refuses.
 *
 * Each test opens a database and has a 60 second timeout.
 */

import { expect } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { introspectSchema } from "../src/dialects/pg/introspect.js";
import { autovacuumOptionNames } from "../src/dialects/pg/storage.js";
import { catalogQuery, sealAuthored } from "../src/tooling/migrate/drift.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { emitPull } from "../src/tooling/migrate/pull-emit.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import type { Sql } from "postgres";

const gate = await loadPostgresGate();

const columns = {
  key: t.text().primaryKey(),
  body: t.jsonb(),
  expiresAt: t.timestamptz(),
};

const pageCache = table("pageCache", columns, {
  storage: {
    unlogged: true,
    fillfactor: 70,
    autovacuum: { vacuumScaleFactor: 0.02, vacuumThreshold: 500 },
  },
});

postgresTest(
  gate,
  "storage: generate, check, and pull round-trip",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      const app = schema({ tables: [pageCache] });
      const created = planMigration({ before: catalog([]), after: app.catalog, name: "create" });
      expect(created.steps.map((step) => step.sql).join("\n")).toContain("create unlogged table");
      expect(created.steps.map((step) => step.sql).join("\n")).toContain(
        "with (autovacuum_vacuum_scale_factor=0.02, autovacuum_vacuum_threshold=500, fillfactor=70)",
      );
      for (const step of created.steps) await sql.unsafe(step.sql);
      const [liveRow] = await sql<{ persistence: string; options: string | null }[]>`
        select relpersistence as persistence, reloptions::text as options
        from pg_class where relname = 'pageCache'
      `;
      expect(liveRow?.persistence).toBe("u");
      expect(liveRow?.options).toContain("fillfactor=70");
      expect(liveRow?.options).toContain("autovacuum_vacuum_scale_factor=0.02");
      expect(liveRow?.options).toContain("autovacuum_vacuum_threshold=500");

      const live = await introspectSchema(catalogQuery(sql), "public", "public");
      const sealed = await sealAuthored(catalogQuery(sql), app.catalog);
      const again = planMigration({ before: live, after: sealed, name: "again" });
      expect(again.steps.map((step) => step.sql)).toEqual([]);

      const pulled = emitPull(live, {
        schemaFile: "/tmp/okm-storage/schema.ts",
        tablesDir: "/tmp/okm-storage/tables",
      });
      const text = pulled.files.map((file) => file.text).join("\n");
      expect(text).toContain("unlogged: true");
      expect(text).toContain("fillfactor: 70");
      expect(text).toContain("vacuumScaleFactor: 0.02");
      expect(text).toContain("vacuumThreshold: 500");
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "storage: a hand-written on and a padded scale factor match the declaration",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(
        `create table "pageCache" (key text primary key) with (autovacuum_enabled=on, autovacuum_vacuum_scale_factor=0.020, fillfactor=70)`,
      );
      const declared = schema({
        tables: [
          table(
            "pageCache",
            { key: t.text().primaryKey() },
            { storage: { fillfactor: 70, autovacuum: { enabled: true, vacuumScaleFactor: 0.02 } } },
          ),
        ],
      });
      const live = await introspectSchema(catalogQuery(sql), "public", "public");
      const sealed = await sealAuthored(catalogQuery(sql), declared.catalog);
      const again = planMigration({ before: live, after: sealed, name: "again" });
      expect(again.steps.map((step) => step.sql)).toEqual([]);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "storage: every autovacuum bound round-trips",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      const bounds = schema({
        tables: [
          table(
            "low",
            { id: t.integer().primaryKey() },
            { storage: { fillfactor: 10, autovacuum: low() } },
          ),
          table(
            "high",
            { id: t.integer().primaryKey() },
            { storage: { fillfactor: 100, autovacuum: high() } },
          ),
        ],
      });
      const created = planMigration({ before: catalog([]), after: bounds.catalog, name: "bounds" });
      for (const step of created.steps) await sql.unsafe(step.sql);
      const live = await introspectSchema(catalogQuery(sql), "public", "public");
      const sealed = await sealAuthored(catalogQuery(sql), bounds.catalog);
      const again = planMigration({ before: live, after: sealed, name: "again" });
      expect(again.steps.map((step) => step.sql)).toEqual([]);
      expect(autovacuumOptionNames().length).toBe(15);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "storage: a replayed set unlogged drifts and a provisioned table does not",
  async () => {
    const plain = schema({ tables: [table("pageCache", columns)] });
    const provisioned = await createIsolatedDatabase();
    const replayed = await createIsolatedDatabase();
    const provisionSql = openPostgres(provisioned.url);
    const replaySql = openPostgres(replayed.url);
    try {
      const created = planMigration({ before: catalog([]), after: plain.catalog, name: "create" });
      for (const step of created.steps) {
        await provisionSql.unsafe(step.sql);
        await replaySql.unsafe(step.sql);
      }
      await replaySql.unsafe(`alter table "pageCache" set unlogged`);
      const [provisionRow] = await provisionSql<{ persistence: string }[]>`
        select relpersistence as persistence from pg_class where relname = 'pageCache'
      `;
      const [replayRow] = await replaySql<{ persistence: string }[]>`
        select relpersistence as persistence from pg_class where relname = 'pageCache'
      `;
      expect(provisionRow?.persistence).toBe("p");
      expect(replayRow?.persistence).toBe("u");

      const provisionLive = await introspectSchema(catalogQuery(provisionSql), "public", "public");
      const provisionPlan = planMigration({
        before: provisionLive,
        after: await sealAuthored(catalogQuery(provisionSql), plain.catalog),
        name: "provision",
      });
      expect(provisionPlan.steps.map((step) => step.sql)).toEqual([]);

      const replayLive = await introspectSchema(catalogQuery(replaySql), "public", "public");
      const replayPlan = planMigration({
        before: replayLive,
        after: await sealAuthored(catalogQuery(replaySql), plain.catalog),
        name: "replay",
      });
      expect(replayPlan.steps.map((step) => step.sql)).toEqual([
        'alter table "public"."pageCache" set logged',
      ]);
      expect(replayPlan.steps[0]?.kind).toBe("set-persistence");
      expect(replayPlan.steps[0]?.weight).toBe("rewrite");
    } finally {
      await provisionSql.end({ timeout: 5 });
      await replaySql.end({ timeout: 5 });
      await provisioned.close();
      await replayed.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "storage: server refusals for a parent, a temp table, and a publication",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      const [version] = await sql<
        { v: string }[]
      >`select current_setting('server_version_num') as v`;
      const major = Number((version?.v ?? "0").slice(0, 2));
      expect(major).toBeGreaterThanOrEqual(15);

      expect(
        await fails(sql, `create unlogged table ordinary (id int primary key)`),
      ).toBeUndefined();
      expect(await fails(sql, `alter table ordinary set logged`)).toBeUndefined();
      expect(await fails(sql, `alter table ordinary set unlogged`)).toBeUndefined();
      await sql.unsafe(`drop table ordinary`);

      const parentUnlogged = await fails(
        sql,
        `create unlogged table parent (id int) partition by range (id)`,
      );
      if (major >= 18) {
        expect(parentUnlogged ?? "").toContain("unlogged");
      } else {
        expect(parentUnlogged).toBeUndefined();
        const [row] = await sql<{ persistence: string }[]>`
          select relpersistence as persistence from pg_class where relname = 'parent'
        `;
        expect(row?.persistence).toBe("u");
        await sql.unsafe(`drop table parent`);
      }

      expect(
        await fails(sql, `create table parent (id int) partition by range (id)`),
      ).toBeUndefined();
      const altered = await fails(sql, `alter table parent set unlogged`);
      if (major >= 18) {
        expect(altered ?? "").toMatch(/unlogged|UNLOGGED/i);
      } else {
        expect(altered).toBeUndefined();
        const [row] = await sql<{ persistence: string }[]>`
          select relpersistence as persistence from pg_class where relname = 'parent'
        `;
        expect(row?.persistence).toBe("p");
      }
      expect(await fails(sql, `alter table parent set (fillfactor = 70)`)).toBeDefined();
      expect(await fails(sql, `alter table parent set (autovacuum_enabled = off)`)).toBeDefined();
      expect(
        await fails(
          sql,
          `create unlogged table child partition of parent for values from (0) to (10)`,
        ),
      ).toBeUndefined();
      expect(await fails(sql, `alter table child set (fillfactor = 70)`)).toBeUndefined();
      const [child] = await sql<{ persistence: string }[]>`
        select relpersistence as persistence from pg_class where relname = 'child'
      `;
      expect(child?.persistence).toBe("u");
      await sql.unsafe(`drop table parent cascade`);

      expect(await fails(sql, `create temp unlogged table scratch (id int)`)).toBeDefined();
      expect(await fails(sql, `create temp table scratch (id int primary key)`)).toBeUndefined();
      expect(await fails(sql, `alter table scratch set (fillfactor = 70)`)).toBeUndefined();
      expect((await fails(sql, `alter table scratch set unlogged`)) ?? "").toContain("temporary");
      await sql.unsafe(`drop table scratch`);

      expect(
        await fails(
          sql,
          `create unlogged table secret (id int); create publication storage_pub for table secret`,
        ),
      ).toBeDefined();
      await sql.unsafe(`drop table if exists secret`);
      await sql.unsafe(`drop publication if exists storage_pub`);
      expect(await fails(sql, `create table published (id int)`)).toBeUndefined();
      expect(
        await fails(sql, `create publication storage_pub for table published`),
      ).toBeUndefined();
      expect((await fails(sql, `alter table published set unlogged`)) ?? "").toContain(
        "publication",
      );
      await sql.unsafe(`drop publication if exists storage_pub`);
      await sql.unsafe(`drop table published`);

      expect(
        await fails(
          sql,
          `create unlogged table wakes (id int primary key);
           create function wakes_notify() returns trigger language plpgsql as $$ begin perform pg_notify('wakes', '1'); return null; end $$;
           create trigger wakes_t after insert on wakes for each row execute function wakes_notify();
           insert into wakes values (1)`,
        ),
      ).toBeUndefined();
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

function low() {
  return {
    enabled: false,
    vacuumThreshold: 0,
    vacuumScaleFactor: 0,
    vacuumInsertThreshold: -1,
    vacuumInsertScaleFactor: 0,
    analyzeThreshold: 0,
    analyzeScaleFactor: 0,
    vacuumCostDelay: 0,
    vacuumCostLimit: 1,
    freezeMinAge: 0,
    freezeMaxAge: 100000,
    freezeTableAge: 0,
    multixactFreezeMinAge: 0,
    multixactFreezeMaxAge: 10000,
    multixactFreezeTableAge: 0,
  };
}

function high() {
  return {
    enabled: true,
    vacuumThreshold: 2147483647,
    vacuumScaleFactor: 100,
    vacuumInsertThreshold: 2147483647,
    vacuumInsertScaleFactor: 100,
    analyzeThreshold: 2147483647,
    analyzeScaleFactor: 100,
    vacuumCostDelay: 100,
    vacuumCostLimit: 10000,
    freezeMinAge: 1000000000,
    freezeMaxAge: 2000000000,
    freezeTableAge: 2000000000,
    multixactFreezeMinAge: 1000000000,
    multixactFreezeMaxAge: 2000000000,
    multixactFreezeTableAge: 2000000000,
  };
}

async function fails(sql: Sql, statement: string): Promise<string | undefined> {
  try {
    await sql.unsafe(statement);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
