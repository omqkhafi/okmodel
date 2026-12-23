/**
 * `NOT VALID` and `VALIDATE` are two journaled steps, so a writer is not held
 * for the validation scan and a failed validate leaves the constraint behind.
 */

import { expect } from "bun:test";
import postgres, { type Sql } from "postgres";

import { OkmError } from "../src/contracts/error.js";
import { schema, sql as sqlTag, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createFileDatabase } from "../packages/harness/src/postgres.js";
import { applyTarget } from "../src/tooling/migrate/apply.js";
import type { StoredMigration } from "../src/tooling/migrate/files.js";
import { planMigration, type PlanStep } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();
const { url, withPostgresSchema } = await createFileDatabase(gate);

/** Rows the slow check visits, and the pause per row: the scan takes about two seconds. */
const ROWS = 400;
const PAUSE_SECONDS = 0.005;

/** What the planner marks for the add and the validate of a new check on an existing table. */
function plannedPair(): readonly [PlanStep, PlanStep] {
  const open = table("tasks", { id: t.identity(), n: t.integer() });
  const checked = table(
    "tasks",
    { id: t.identity(), n: t.integer() },
    {
      checks: { n_positive: (c) => sqlTag`${c.n} > 0` },
    },
  );
  const plan = planMigration({
    before: schema({ tables: [open] }).catalog,
    after: schema({ tables: [checked] }).catalog,
    name: "check",
  });
  const [add, validate] = plan.steps;
  if (add === undefined || validate === undefined)
    throw new Error("expected an add and a validate");
  return [add, validate];
}

/** Runs the pair while an insert races it, and times that insert. */
async function raceWriter(
  pair: readonly [boolean, boolean],
): Promise<{ readonly writerMs: number; readonly applyMs: number }> {
  return withPostgresSchema(async (sql, schemaName) => {
    await sql.unsafe(`create table ${q(schemaName)}.items (id integer, n integer)`);
    await sql.unsafe(
      `insert into ${q(schemaName)}.items select g, g from generate_series(1, ${String(ROWS)}) g`,
    );
    await sql.unsafe(
      `create function ${q(schemaName)}.okm_slow(v integer) returns integer language plpgsql immutable as $$ begin perform pg_sleep(${String(PAUSE_SECONDS)}); return v; end $$`,
    );
    const migrationFile: StoredMigration = {
      id: "0001_check",
      catalogHash: "hash-check",
      steps: [
        step(
          `alter table ${q(schemaName)}.items add constraint items_n_check check (${q(schemaName)}.okm_slow(n) > 0) not valid`,
          pair[0],
        ),
        step(`alter table ${q(schemaName)}.items validate constraint items_n_check`, pair[1]),
      ],
    };
    const writer = postgres(url, {
      max: 1,
      connect_timeout: 5,
      onnotice: () => {},
      connection: { search_path: schemaName },
    });
    try {
      const started = performance.now();
      const applying = applyTo(schemaName, migrationFile);
      // The scan is running once the validate statement is active.
      const deadline = Date.now() + 20_000;
      for (;;) {
        const active = await sql<{ n: string }[]>`
          select count(*)::text as n from pg_stat_activity
          where datname = current_database() and state = 'active' and query ilike '%validate constraint items_n_check%'
            and pid <> pg_backend_pid()`;
        if (active[0]?.n !== "0") break;
        if (Date.now() > deadline) throw new Error("the validate never started");
        await Bun.sleep(20);
      }
      const wrote = performance.now();
      await writer.unsafe("insert into items values (100000, 1)");
      const writerMs = performance.now() - wrote;
      await applying;
      return { writerMs, applyMs: performance.now() - started };
    } finally {
      await writer.end({ timeout: 5 });
    }
  });
}

postgresTest(
  gate,
  "a writer is not held for the validate scan when the planner's pair is applied",
  async () => {
    const [add, validate] = plannedPair();
    expect([add.transactional, validate.transactional]).toEqual([true, false]);
    const { writerMs, applyMs } = await raceWriter([add.transactional, validate.transactional]);
    // The scan takes about two seconds. An insert is not held for it.
    expect(applyMs).toBeGreaterThan(1_500);
    expect(writerMs).toBeLessThan(500);
  },
  60_000,
);

postgresTest(
  gate,
  "in one transaction the same pair holds a writer for the whole scan",
  async () => {
    const { writerMs, applyMs } = await raceWriter([true, true]);
    expect(applyMs).toBeGreaterThan(1_500);
    expect(writerMs).toBeGreaterThan(1_000);
  },
  60_000,
);

postgresTest(
  gate,
  "a failed validate keeps the NOT VALID constraint and a resume runs only the validate",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await sql.unsafe(`create table ${q(schemaName)}.owners (id integer primary key)`);
      await sql.unsafe(`create table ${q(schemaName)}.tasks (id integer, owner_id integer)`);
      await sql.unsafe(`insert into ${q(schemaName)}.owners values (1)`);
      await sql.unsafe(`insert into ${q(schemaName)}.tasks values (1, 1), (2, 7)`);
      const file: StoredMigration = {
        id: "0001_fk",
        catalogHash: "hash-fk",
        steps: [
          step(
            `alter table ${q(schemaName)}.tasks add constraint tasks_owner_fk foreign key (owner_id) references ${q(schemaName)}.owners (id) not valid`,
            true,
          ),
          step(`alter table ${q(schemaName)}.tasks validate constraint tasks_owner_fk`, false),
        ],
      };
      const failed = await catchError(() => applyTo(schemaName, file));
      expect(failed).toBeInstanceOf(OkmError);
      const message = failed instanceof Error ? failed.message : "";
      expect(message).toContain("failed at step 2");
      // The server's DETAIL says which row.
      expect(message).toContain('Key (owner_id)=(7) is not present in table "owners".');
      const left = await constraintState(sql, schemaName);
      expect(left).toHaveLength(1);
      expect(left[0]?.validated).toBe(false);
      const history = await sql<{ step_index: number }[]>`
        select step_index from okm_history where migration_id = '0001_fk' order by step_index`;
      expect(history.map((row) => row.step_index)).toEqual([0]);

      await sql.unsafe(`delete from ${q(schemaName)}.tasks where id = 2`);
      await applyTo(schemaName, file);
      const after = await constraintState(sql, schemaName);
      // The same constraint, validated now. A rerun of the add would have failed on its name.
      expect(after[0]?.oid).toBe(left[0]?.oid);
      expect(after[0]?.validated).toBe(true);
      const done = await sql<{ step_index: number }[]>`
        select step_index from okm_history where migration_id = '0001_fk' order by step_index`;
      expect(done.map((row) => row.step_index)).toEqual([0, 1]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a failed unique build keeps the server's DETAIL",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await sql.unsafe(`create table ${q(schemaName)}.items (id integer)`);
      await sql.unsafe(`insert into ${q(schemaName)}.items values (1), (1)`);
      const inTransaction: StoredMigration = {
        id: "0001_unique",
        catalogHash: "hash-unique",
        steps: [step(`alter table ${q(schemaName)}.items add constraint items_id_key unique (id)`)],
      };
      const concurrent: StoredMigration = {
        id: "0002_unique",
        catalogHash: "hash-unique-2",
        steps: [
          step(
            `create unique index concurrently items_id_idx on ${q(schemaName)}.items (id)`,
            false,
          ),
        ],
      };
      for (const file of [inTransaction, concurrent]) {
        const failed = await catchError(() => applyTo(schemaName, file));
        const message = failed instanceof Error ? failed.message : "";
        expect(message).toContain("could not create unique index");
        expect(message).toContain("Key (id)=(1) is duplicated.");
      }
    });
  },
  60_000,
);

function applyTo(schemaName: string, file: StoredMigration) {
  return applyTarget({
    url,
    target: schemaName,
    protected: false,
    searchPath: schemaName,
    migrations: [file],
  });
}

/** A step as the planner writes it: the kind comes from the statement. */
function step(sqlText: string, transactional = true): PlanStep {
  const kind = /\bvalidate constraint\b/i.test(sqlText)
    ? "validate-constraint"
    : /\badd constraint\b/i.test(sqlText)
      ? "add-constraint"
      : "create-index";
  return {
    sql: sqlText,
    class: "expand",
    kind,
    action: "ddl",
    lock: "ACCESS EXCLUSIVE",
    transactional,
  };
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

async function constraintState(
  sql: Sql,
  schemaName: string,
): Promise<readonly { readonly oid: string; readonly validated: boolean }[]> {
  return sql<{ oid: string; validated: boolean }[]>`
    select c.oid::text as oid, c.convalidated as validated
    from pg_constraint c
    join pg_class r on r.oid = c.conrelid
    join pg_namespace n on n.oid = r.relnamespace
    where c.conname = 'tasks_owner_fk' and n.nspname = ${schemaName}`;
}
