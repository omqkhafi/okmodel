/**
 * Apply, resume, locks, protection, status, and the startup check on Postgres.
 */

import { expect } from "bun:test";
import postgres, { type Sql } from "postgres";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { applyTarget, ensureMigrationTables, pushProject } from "../src/tooling/migrate/apply.js";
import type { StoredMigration } from "../src/tooling/migrate/files.js";
import { planMigration, type PlanStep } from "../src/tooling/migrate/plan.js";
import { Compat } from "../src/runtime/compat-words.js";
import { formatStatus, readTargetStatus, statusText } from "../src/tooling/migrate/status.js";
import { stepSqlHash } from "../src/tooling/migrate/step-engine.js";

const gate = await loadPostgresGate();
const url = primaryUrl();

postgresTest(
  gate,
  "apply commits finished steps and a raw committed failure needs a human",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const tableSql = `create table ${q(schemaName)}.items (id integer primary key)`;
      const failing: StoredMigration = {
        id: "0001_items",
        catalogHash: "hash-items",
        steps: [
          step(tableSql),
          step(`insert into ${q(schemaName)}.items values (1)`),
          step(`insert into ${q(schemaName)}.missing values (1)`, false),
        ],
      };
      const failed = await catchError(() => applyTo(schemaName, [failing]));
      expect(messageOf(failed)).toContain("failed at step 3");
      const present = await sql<{ id: number }[]>`select id from items`;
      expect(present.map((row) => row.id)).toEqual([1]);
      const again = await catchError(() => applyTo(schemaName, [failing]));
      expect(again).toBeInstanceOf(OkmError);
      if (again instanceof OkmError) expect(again.code).toBe("OKM1553");
      expect(await sql<{ id: number }[]>`select id from items`).toHaveLength(1);
    });
  },
  20_000,
);

postgresTest(
  gate,
  "a second apply fails at once with OKM1522",
  async () => {
    await withPostgresSchema(async (_sql, schemaName) => {
      let release: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = applyTo(
        schemaName,
        [migration("0001_sleep", "hash-sleep", [step("select pg_sleep(0.4)")])],
        {
          onLocked: release,
        },
      );
      await locked;
      const started = performance.now();
      const raced = await catchError(() =>
        applyTo(schemaName, [migration("0002_other", "hash-other", [step("select 1")])]),
      );
      expect(raced).toBeInstanceOf(OkmError);
      if (raced instanceof OkmError) expect(raced.code).toBe("OKM1522");
      expect(performance.now() - started).toBeLessThan(500);
      await first;
    });
  },
  20_000,
);

postgresTest(
  gate,
  "lock timeout retries until the lock is released",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await sql.unsafe(`create table ${q(schemaName)}.held (id integer)`);
      await sql.unsafe("begin");
      await sql.unsafe(`lock table ${q(schemaName)}.held in access exclusive mode`);
      const applying = applyTo(
        schemaName,
        [
          migration("0001_alter", "hash-alter", [
            step(`alter table ${q(schemaName)}.held add column note integer`),
          ]),
        ],
        { lockTimeoutMs: 80, lockWaitMs: 10_000 },
      );
      await Bun.sleep(250);
      await sql.unsafe("commit");
      await applying;
      const columns = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_schema = ${schemaName} and table_name = 'held'
    `;
      expect(columns.map((row) => row.column_name)).toContain("note");
    });
  },
  20_000,
);

postgresTest(
  gate,
  "add value runs outside the transaction that uses it",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const before = schema({
        tables: [table("items", { id: t.integer(), status: t.enum("color", ["red"]) })],
      });
      const after = schema({
        tables: [table("items", { id: t.integer(), status: t.enum("color", ["red", "blue"]) })],
      });
      const init = planMigration({
        before: catalog([]),
        after: before.catalog,
        schema: schemaName,
        name: "init",
      });
      const added = planMigration({
        before: before.catalog,
        after: after.catalog,
        schema: schemaName,
        name: "add",
      });
      expect(added.steps.some((item) => item.transactional === false)).toBe(true);
      await applyTo(schemaName, [
        migration("0001_init", catalogHash(before.catalog), init.steps),
        migration("0002_add", catalogHash(after.catalog), [
          ...added.steps,
          step(`insert into ${q(schemaName)}.items (id, status) values (1, 'blue')`),
        ]),
      ]);
      const rows = await sql<{ status: string }[]>`select status::text as status from items`;
      expect(rows.map((row) => row.status)).toEqual(["blue"]);
    });
  },
  20_000,
);

postgresTest(
  gate,
  "a failed concurrent index is dropped and rebuilt on resume",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await sql.unsafe(`create table ${q(schemaName)}.items (id integer)`);
      await sql.unsafe(`insert into ${q(schemaName)}.items values (1), (1)`);
      const create = `create unique index concurrently items_id_idx on ${q(schemaName)}.items (id)`;
      const failed = await catchError(() =>
        applyTo(schemaName, [migration("0001_idx", "hash-idx", [step(create, false)])]),
      );
      expect(messageOf(failed)).toContain("failed at step 1");
      expect(await invalidIndexes(sql, schemaName, "items_id_idx")).toEqual([]);
      await sql.unsafe(
        `delete from ${q(schemaName)}.items where ctid <> (select min(ctid) from ${q(schemaName)}.items)`,
      );
      await applyTo(schemaName, [migration("0001_idx", "hash-idx", [step(create, false)])]);
      const valid = await sql<{ indisvalid: boolean }[]>`
        select i.indisvalid
        from pg_index i
        join pg_class c on c.oid = i.indexrelid
        join pg_namespace n on n.oid = c.relnamespace
        where c.relname = 'items_id_idx' and n.nspname = ${schemaName}
      `;
      expect(valid).toHaveLength(1);
      expect(valid[0]?.indisvalid).toBe(true);
    });
  },
  20_000,
);

postgresTest(
  gate,
  "a concurrent index that timed out on an old snapshot is dropped before the retry",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await sql.unsafe(`create table ${q(schemaName)}.items (id integer)`);
      await sql.unsafe(`insert into ${q(schemaName)}.items values (1), (2)`);
      const create = `create index concurrently items_id_idx on ${q(schemaName)}.items (id)`;
      // A session in another schema keeps an old snapshot. `create index concurrently`
      // waits for it, hits `lock_timeout`, and leaves an INVALID index behind.
      const holder = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
      try {
        await holder.unsafe("begin isolation level repeatable read");
        await holder.unsafe("select 1");
        const release = setTimeout(() => {
          void holder.unsafe("rollback").catch(() => undefined);
        }, 700);
        try {
          await applyTo(schemaName, [migration("0001_idx", "hash-idx", [step(create, false)])], {
            lockTimeoutMs: 300,
            lockWaitMs: 5_000,
          });
        } finally {
          clearTimeout(release);
        }
      } finally {
        await holder.end({ timeout: 5 });
      }
      expect(await invalidIndexes(sql, schemaName, "items_id_idx")).toEqual([]);
      const valid = await sql<{ indisvalid: boolean }[]>`
        select i.indisvalid
        from pg_index i
        join pg_class c on c.oid = i.indexrelid
        join pg_namespace n on n.oid = c.relnamespace
        where c.relname = 'items_id_idx' and n.nspname = ${schemaName}
      `;
      expect(valid.map((row) => row.indisvalid)).toEqual([true]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a clean concurrent unique index stays valid",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await sql.unsafe(`create table ${q(schemaName)}.items (id integer)`);
      await sql.unsafe(`insert into ${q(schemaName)}.items values (1), (2)`);
      const create = `create unique index concurrently items_id_idx on ${q(schemaName)}.items (id)`;
      await applyTo(schemaName, [migration("0001_idx", "hash-idx", [step(create, false)])]);
      const rows = await sql<{ indisvalid: boolean }[]>`
        select i.indisvalid
        from pg_index i
        join pg_class c on c.oid = i.indexrelid
        join pg_namespace n on n.oid = c.relnamespace
        where c.relname = 'items_id_idx' and n.nspname = ${schemaName}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.indisvalid).toBe(true);
    });
  },
  20_000,
);

postgresTest(
  gate,
  "a backfill step runs as the statement the plan wrote",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await applyTo(schemaName, [
        migration("0001_fill", "hash-fill", [
          step(`create table ${q(schemaName)}.items (id integer)`),
          step(`insert into ${q(schemaName)}.items values (1)`),
          {
            sql: `update ${q(schemaName)}.items set id = 2`,
            class: "expand",
            action: "backfill",
            lock: "ROW EXCLUSIVE",
            transactional: true,
          },
        ]),
      ]);
      const rows = await sql<{ id: number }[]>`select id from items`;
      expect(rows.map((row) => row.id)).toEqual([2]);
      const refused = await catchError(() =>
        applyTo(
          schemaName,
          [
            migration("0002_more", "hash-more", [
              {
                sql: `update ${q(schemaName)}.items set id = 3`,
                class: "expand",
                action: "backfill",
                lock: "ROW EXCLUSIVE",
                transactional: true,
              },
            ]),
          ],
          { protected: true },
        ),
      );
      expect(refused).toBeInstanceOf(OkmError);
      if (refused instanceof OkmError) expect(refused.code).toBe("OKM1850");
      const kept = await sql<{ id: number }[]>`select id from items`;
      expect(kept.map((row) => row.id)).toEqual([2]);
    });
  },
  20_000,
);

postgresTest(
  gate,
  "a protected target refuses contract and allows expand",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const refused = await catchError(() =>
        applyTo(
          schemaName,
          [
            migration("0001_contract", "hash-c", [
              step(`create table ${q(schemaName)}.blocked (id integer)`, true, "contract"),
            ]),
          ],
          { protected: true },
        ),
      );
      expect(refused).toBeInstanceOf(OkmError);
      if (refused instanceof OkmError) expect(refused.code).toBe("OKM1850");
      const blocked = await sql<{ name: string | null }[]>`
      select to_regclass('blocked')::text as name
    `;
      expect(blocked[0]?.name ?? null).toBeNull();
      await applyTo(
        schemaName,
        [
          migration("0002_expand", "hash-e", [
            step(`create table ${q(schemaName)}.opened (id integer)`),
          ]),
        ],
        { protected: true },
      );
      const opened = await sql<{ name: string }[]>`select to_regclass('opened')::text as name`;
      expect(opened[0]?.name).toContain("opened");
    });
  },
  20_000,
);

postgresTest(gate, "push is refused on a protected target", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "okm-push-"));
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    `export default { schema: "./schema.ts", database: { url: ${JSON.stringify(url)}, protected: true } };\n`,
  );
  const refused = await catchError(() =>
    pushProject(cwd, { allowProtected: false, allowPooler: false }),
  );
  expect(refused).toBeInstanceOf(OkmError);
  if (refused instanceof OkmError) expect(refused.code).toBe("OKM1850");
});

postgresTest(
  gate,
  "status reports current, behind, ahead, and failed",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const expand = migration("0001_init", "hash-init", [
        step(`create table ${q(schemaName)}.items (id integer)`),
      ]);
      const contract = migration("0002_drop", "hash-drop", [
        step(`alter table ${q(schemaName)}.items add column note text`, true, "contract"),
      ]);
      const behind = await readTargetStatus({
        url,
        target: schemaName,
        protected: true,
        searchPath: schemaName,
        migrations: [expand],
      });
      expect(statusText(behind)).toBe("behind by expand");
      expect(behind.protected).toBe(true);
      const byContract = await readTargetStatus({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        migrations: [expand, contract],
      });
      expect(statusText(byContract)).toBe("behind by contract");
      await applyTo(schemaName, [expand]);
      const current = await readTargetStatus({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        migrations: [expand],
      });
      expect(statusText(current)).toBe("current");
      expect(current.version).toBe("0001_init");
      await sql.unsafe(
        `insert into okm_history (migration_id, step_index, class, catalog_hash) values ('0009_future', 0, 'expand', 'future')`,
      );
      await sql.unsafe(`update okm_meta set catalog_hash = 'future', migration_id = '0009_future'`);
      const ahead = await readTargetStatus({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        migrations: [expand],
      });
      expect(statusText(ahead)).toBe("ahead by expand");
      await sql.unsafe(`delete from okm_history where migration_id = '0009_future'`);
      await sql.unsafe(`delete from okm_meta`);
      const partial = migration("0003_two", "hash-two", [
        step("select 1"),
        step("insert into missing values (1)", false),
      ]);
      const failedApply = await catchError(() => applyTo(schemaName, [partial]));
      expect(messageOf(failedApply)).toContain("failed at step 2");
      const failed = await readTargetStatus({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        migrations: [expand, partial],
      });
      expect(statusText(failed)).toBe(
        "resumes at step 2; the last recorded step is 1 (resume with okm migrate apply)",
      );
    });
  },
  20_000,
);

postgresTest(
  gate,
  "startup check uses the hash fast path and fails closed on a bad mismatch",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const app = schema({ tables: [table("items", { id: t.integer() })] });
      const hash = catalogHash(app.catalog);
      const empty = mkdtempSync(join(tmpdir(), "okm-catalog-"));
      writeFileSync(join(empty, "namespace"), `${schemaName}\n`);
      await sql.unsafe(
        `create table okm_meta (id text primary key, catalog_hash text not null, migration_id text not null)`,
      );
      await sql.unsafe(`insert into okm_meta values ('head', '${hash}', '0001')`);
      const fast = connect(url, {
        schema: app,
        searchPath: schemaName,
        max: 1,
        catalogDir: empty,
      });
      await fast.connected;
      await fast.close();

      const artifact = mkdtempSync(join(tmpdir(), "okm-artifact-"));
      writeFileSync(join(artifact, "namespace"), `${schemaName}\n`);
      writeFileSync(join(artifact, "catalog.hash"), `${hash}\n`);
      writeFileSync(join(artifact, "catalog.json"), "not-json");
      const trustedFast = connect(url, {
        schema: app,
        searchPath: schemaName,
        max: 1,
        catalogDir: artifact,
      });
      await trustedFast.connected;
      await trustedFast.close();

      await sql.unsafe(`update okm_meta set catalog_hash = 'other'`);
      const mismatch = connect(url, {
        schema: app,
        searchPath: schemaName,
        max: 1,
        catalogDir: artifact,
      });
      const drifted = await catchError(() => mismatch.connected);
      expect(drifted).toBeInstanceOf(OkmError);
      if (drifted instanceof OkmError) expect(drifted.code).toBe("OKM1027");
      await mismatch.close();

      await sql.unsafe(`drop table okm_meta`);
      await sql.unsafe(
        `create table okm_meta (id text primary key, catalog_hash text not null, migration_id text not null)`,
      );
      await sql.unsafe(
        `create table okm_history (migration_id text not null, step_index integer not null, class text not null, catalog_hash text not null, primary key (migration_id, step_index))`,
      );
      await sql.unsafe(`insert into okm_history values ('0001_old', 0, 'expand', '${hash}')`);
      await sql.unsafe(`insert into okm_history values ('0002_new', 0, 'expand', 'newer')`);
      await sql.unsafe(`insert into okm_meta values ('head', 'newer', '0002_new')`);
      const ahead = connect(url, {
        schema: app,
        searchPath: schemaName,
        max: 1,
        catalogDir: empty,
      });
      await ahead.connected;
      await ahead.close();

      await sql.unsafe(`update okm_history set class = 'contract' where migration_id = '0002_new'`);
      const contracted = connect(url, {
        schema: app,
        searchPath: schemaName,
        max: 1,
        catalogDir: empty,
      });
      const contractedError = await catchError(() => contracted.connected);
      expect(contractedError).toBeInstanceOf(OkmError);
      if (contractedError instanceof OkmError) expect(contractedError.code).toBe("OKM1520");
      await contracted.close();

      await sql.unsafe(`delete from okm_history`);
      await sql.unsafe(`insert into okm_history values ('0001_old', 0, 'expand', 'older')`);
      await sql.unsafe(`update okm_meta set catalog_hash = 'older', migration_id = '0001_old'`);
      const behind = connect(url, {
        schema: app,
        searchPath: schemaName,
        max: 1,
        catalogDir: empty,
      });
      const behindError = await catchError(() => behind.connected);
      expect(behindError).toBeInstanceOf(OkmError);
      if (behindError instanceof OkmError) expect(behindError.code).toBe("OKM1520");
      await behind.close();
    });
  },
  20_000,
);

postgresTest(
  gate,
  "status names the resume step after a not-null validate rolls its group back",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await sql.unsafe(`create table ${q(schemaName)}.notes (id integer primary key, title text)`);
      await sql.unsafe(`create index notes_title_idx on ${q(schemaName)}.notes (title)`);
      await sql.unsafe(`insert into ${q(schemaName)}.notes (id, title) values (1, null)`);
      const file = migration("0003_v3", "hash-v3", [
        step(`drop index concurrently ${q(schemaName)}.notes_title_idx`, false),
        step(`update ${q(schemaName)}.notes set "title" = "title" where "title" is null`),
        step(
          `alter table ${q(schemaName)}.notes add constraint notes_title_notnull check (title is not null) not valid`,
        ),
        step(`alter table ${q(schemaName)}.notes validate constraint notes_title_notnull`),
        step(`alter table ${q(schemaName)}.notes alter column title set not null`),
        step(`alter table ${q(schemaName)}.notes drop constraint notes_title_notnull`),
      ]);
      const failed = await catchError(() => applyTo(schemaName, [file]));
      expect(messageOf(failed)).toContain(
        'Migration 0003_v3 failed at step 4: check constraint "notes_title_notnull" of relation "notes" is violated by some row',
      );
      const history = await sql<{ step_index: number }[]>`
        select step_index from okm_history where migration_id = '0003_v3' order by step_index
      `;
      expect(history.map((row) => row.step_index)).toEqual([0]);
      const during = await readTargetStatus({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        migrations: [file],
      });
      expect(statusText(during)).toBe(
        "resumes at step 2; the last recorded step is 1 (resume with okm migrate apply)",
      );
      expect(during.state).toBe(Compat.behind);
      expect(during.resume).toEqual({ step: 2, recorded: 1 });
      await sql.unsafe(`update ${q(schemaName)}.notes set title = 'kept' where title is null`);
      await applyTo(schemaName, [file]);
      const clean = await readTargetStatus({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        migrations: [file],
      });
      expect(statusText(clean)).toBe("current");
      expect(clean.pending).toEqual([]);
      const done = await sql<{ step_index: number }[]>`
        select step_index from okm_history where migration_id = '0003_v3' order by step_index
      `;
      expect(done.map((row) => row.step_index)).toEqual([0, 1, 2, 3, 4, 5]);
    });
  },
  20_000,
);

postgresTest(
  gate,
  "an interrupted 0007_v7:0 step keeps its stored id",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await ensureMigrationTables((text) => sql.unsafe(text), schemaName);
      const statement = "select 1";
      await sql.unsafe(
        `insert into okm_steps (migration_id, step_index, kind, sql_hash, state, attempt, started_at, runner)
         values ('0007_v7', 0, 'raw-sql', '${stepSqlHash(statement)}', 'failed', 1, now(), '1 test')`,
      );
      const only = migration("0007_v7", "hash-v7", [step(statement, false)]);
      const open = await readTargetStatus({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        migrations: [only],
      });
      expect(statusText(open)).toBe("behind by expand");
      expect(open.pending).toEqual(["0007_v7:0"]);
      expect(open.steps.map((item) => item.id)).toEqual(["0007_v7:0"]);
      expect(formatStatus([open])).toContain("0007_v7:0");
    });
  },
  20_000,
);

function applyTo(
  schemaName: string,
  migrations: readonly StoredMigration[],
  options?: {
    readonly protected?: boolean;
    readonly onLocked?: () => void;
    readonly lockTimeoutMs?: number;
    readonly lockWaitMs?: number;
  },
) {
  return applyTarget({
    url,
    target: schemaName,
    protected: options?.protected === true,
    searchPath: schemaName,
    migrations,
    ...(options?.onLocked !== undefined ? { onLocked: options.onLocked } : {}),
    ...(options?.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {}),
    ...(options?.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {}),
  });
}

function migration(
  id: string,
  catalogHashValue: string,
  steps: readonly PlanStep[],
): StoredMigration {
  return { id, catalogHash: catalogHashValue, steps };
}

function step(
  sql: string,
  transactional = true,
  stepClass: PlanStep["class"] = "expand",
): PlanStep {
  return { sql, class: stepClass, action: "ddl", lock: "ACCESS EXCLUSIVE", transactional };
}

function q(name: string): string {
  return `"${name}"`;
}

async function catchError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

async function invalidIndexes(
  sql: Sql,
  schemaName: string,
  indexName: string,
): Promise<readonly { readonly indisvalid: boolean }[]> {
  return sql<{ indisvalid: boolean }[]>`
    select i.indisvalid
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join pg_namespace n on n.oid = c.relnamespace
    where c.relname = ${indexName} and n.nspname = ${schemaName} and i.indisvalid = false
  `;
}
