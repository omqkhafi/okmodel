/**
 * Protected class, one database lock, and applied-history gaps on Postgres.
 */

import { expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

import { OkmError } from "../src/contracts/error.js";
import { partition } from "../src/dialects/pg/partition.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { repoRoot } from "../scripts/root.js";
import { applyTarget, ensureMigrationTables } from "../src/tooling/migrate/apply.js";
import type { MigrateConfig } from "../src/tooling/migrate/config.js";
import type { StoredMigration } from "../src/tooling/migrate/files.js";
import { actedClass } from "../src/tooling/migrate/acted-class.js";
import { parsePlan, type PlanStep } from "../src/tooling/migrate/plan.js";
import { maintainPartitions } from "../src/tooling/migrate/partition-maintain.js";
import { checkProject } from "../src/tooling/migrate/project.js";
import { applyRoles } from "../src/tooling/migrate/roles-cmd.js";
import { seedProject } from "../src/tooling/migrate/seed.js";
import { readTargetStatus, statusProjectRows, statusText } from "../src/tooling/migrate/status.js";
import { driverUrl } from "../src/tooling/migrate/driver-url.js";

const gate = await loadPostgresGate();
const url = primaryUrl();
const root = repoRoot();

postgresTest(
  gate,
  "a relabelled or misspelled class does not drop the column",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await applyTo(schemaName, [
        migration("0001_init", [
          step(`create table ${q(schemaName)}.notes (id integer, name text)`),
        ]),
      ]);
      const honest = dropPlan("-- class: contract", "-- kind: drop-column");
      const blocked = await catchError(() =>
        applyTo(schemaName, [migration("0002_drop", honest)], { protected: true }),
      );
      expect(codeOf(blocked)).toBe("OKM1850");
      expect(messageOf(blocked)).toContain("contract is blocked");
      const relabelled = dropPlan("-- class: expand", "-- kind: drop-column");
      expect(relabelled[0]?.class).toBe("expand");
      const relabelledStep = relabelled[0];
      if (relabelledStep === undefined) throw new Error("missing step");
      expect(actedClass(relabelledStep)).toBe("contract");
      const again = await catchError(() =>
        applyTo(schemaName, [migration("0002_drop", relabelled)], { protected: true }),
      );
      expect(codeOf(again)).toBe("OKM1850");
      const misspelled = catchPlan(
        dropText("-- class: contarct", schemaName),
        `${schemaName}/0002_drop.sql`,
      );
      expect(codeOf(misspelled)).toBe("OKM1953");
      expect(messageOf(misspelled)).toContain("expand, contract, or unclassified");
      const stepLine = catchPlan(
        [
          "-- class: contract",
          "-- name: drop",
          "",
          "-- class: contarct",
          `alter table ${q(schemaName)}.notes drop column name;`,
          "",
        ].join("\n"),
        "0002_drop.sql",
      );
      expect(codeOf(stepLine)).toBe("OKM1953");
      expect(messageOf(stepLine)).toContain("line 4");
      const open = catchPlan(dropText("-- class: contarct", schemaName), "0002_drop.sql");
      expect(codeOf(open)).toBe("OKM1953");
      expect(await columnNames(sql, schemaName)).toContain("name");
      const history = await sql<{ migration_id: string }[]>`select migration_id from okm_history`;
      expect(history.map((row) => row.migration_id)).toEqual(["0001_init"]);
    });
  },
  30_000,
);

postgresTest(
  gate,
  "an explicit raw-sql kind does not let a drop through on a protected target",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await applyTo(schemaName, [
        migration("0001_init", [
          step(`create table ${q(schemaName)}.notes (id integer, name text)`),
        ]),
      ]);
      const disguised = dropPlan("-- class: expand", "-- kind: raw-sql");
      const blocked = await catchError(() =>
        applyTo(schemaName, [migration("0002_drop", disguised)], { protected: true }),
      );
      expect(codeOf(blocked)).toBe("OKM1850");
      expect(messageOf(blocked)).toContain("contract is blocked");
      expect(await columnNames(sql, schemaName)).toContain("name");
    });
  },
  30_000,
);

postgresTest(
  gate,
  "check and status print the same protected-class refusal",
  async () => {
    await withPostgresSchema(async (_sql, schemaName) => {
      const cwd = project(schemaName, true);
      try {
        writeMigration(cwd, "0002_drop.sql", dropText("-- class: expand", schemaName));
        const checked = await catchError(() =>
          checkProject(cwd, { allowProtected: false, allowPooler: false }),
        );
        const status = await catchError(() =>
          statusProjectRows(cwd, { allowProtected: false, allowPooler: false }),
        );
        expect(codeOf(checked)).toBe("OKM1850");
        expect(codeOf(status)).toBe("OKM1850");
        expect(messageOf(checked)).toBe(messageOf(status));
        expect(messageOf(checked)).toContain("contract is blocked");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  40_000,
);

postgresTest(
  gate,
  "one lock covers two target names, and writers refuse while it is held",
  async () => {
    await withPostgresSchema(async (_sql, schemaName) => {
      let release: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = applyTarget({
        url,
        target: "alpha",
        protected: false,
        searchPath: schemaName,
        migrations: [migration("0001_sleep", [step("select pg_sleep(30)")])],
        onLocked: release,
      });
      await locked;
      const other = await catchError(() =>
        applyTarget({
          url,
          target: "beta",
          protected: false,
          searchPath: schemaName,
          migrations: [migration("0002_other", [step("select 1")])],
        }),
      );
      expect(codeOf(other)).toBe("OKM1522");
      expect(messageOf(other)).toContain("okm migrate apply holds the apply lock");
      expect(messageOf(other)).not.toContain("alpha");
      expect(messageOf(other)).not.toContain("beta");
      const cwd = project(schemaName, false);
      const adminEnv = "OKM_GUARDS_ADMIN";
      const previous = process.env[adminEnv];
      process.env[adminEnv] = url;
      try {
        const seeded = await catchError(() =>
          seedProject(cwd, "seed.ts", { allowProtected: false, allowPooler: false }),
        );
        expect(codeOf(seeded)).toBe("OKM1522");
        const roles = await catchError(() =>
          applyRoles(rolesConfig(adminEnv), adminEnv, {}, false),
        );
        expect(codeOf(roles)).toBe("OKM1522");
        const app = partitioned();
        const tableObject = app.catalog.objects.find((object) => object.kind === "table");
        if (tableObject?.kind !== "table") throw new Error("missing table");
        const maintained = await catchError(() =>
          maintainPartitions({
            url,
            schema: schemaName,
            catalog: app.catalog,
            table: tableObject,
            dryRun: true,
            allowProtected: false,
            lockTimeoutMs: 1000,
            lockWaitMs: 1000,
          }),
        );
        expect(codeOf(maintained)).toBe("OKM1522");
      } finally {
        if (previous === undefined) delete process.env[adminEnv];
        else process.env[adminEnv] = previous;
        rmSync(cwd, { recursive: true, force: true });
      }
      holder.catch(() => undefined);
      const cancel = postgres(url, { max: 1 });
      await cancel.unsafe(
        `select pg_cancel_backend(pid) from pg_stat_activity where application_name = 'okm apply' and pid <> pg_backend_pid()`,
      );
      await cancel.end({ timeout: 5 });
      await holder.catch(() => undefined);
      const probe = postgres(driverUrl(url), { max: 1 });
      try {
        const taken = await probe.unsafe("select pg_try_advisory_lock(hashtext($1)) as ok", [
          "okm",
        ]);
        expect(taken[0]?.ok).toBe(true);
        await probe.unsafe("select pg_advisory_unlock(hashtext($1))", ["okm"]);
      } finally {
        await probe.end({ timeout: 5 });
      }
    });
  },
  40_000,
);

postgresTest(
  gate,
  "the lock is gone after the holder disconnects",
  async () => {
    const holder = postgres(driverUrl(url, "okm migrate apply"), { max: 1 });
    await holder.unsafe("select pg_try_advisory_lock(hashtext($1))", ["okm"]);
    await holder.end({ timeout: 5 });
    const next = postgres(url, { max: 1 });
    try {
      const taken = await next.unsafe("select pg_try_advisory_lock(hashtext($1)) as ok", ["okm"]);
      expect(taken[0]?.ok).toBe(true);
      await next.unsafe("select pg_advisory_unlock(hashtext($1))", ["okm"]);
    } finally {
      await next.end({ timeout: 5 });
    }
  },
  20_000,
);

postgresTest(
  gate,
  "a missing middle file and an early pending file are refused, and an edited file is not",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await applyTo(schemaName, [
        migration("0001_init", [step(`create table ${q(schemaName)}.items (id integer)`)]),
      ]);
      await applyTarget({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        directoryComplete: true,
        migrations: [
          migration("0001_init", [step(`insert into ${q(schemaName)}.items values (1)`)]),
        ],
      });
      expect(await sql<{ id: number }[]>`select id from items`).toHaveLength(0);
      await ensureMigrationTables((text) => sql.unsafe(text), schemaName);
      await sql.unsafe(
        `insert into okm_history (migration_id, step_index, class, catalog_hash) values ('0002_add', 0, 'expand', 'h')`,
      );
      const missing = await catchError(() =>
        applyTo(
          schemaName,
          [
            migration("0001_init", [step("select 1")]),
            migration("0003_next", [step(`create table ${q(schemaName)}.later (id integer)`)]),
          ],
          { directoryComplete: true },
        ),
      );
      expect(codeOf(missing)).toBe("OKM1954");
      expect(messageOf(missing)).toContain("0002_add");
      const early = migration("0001b_early", [
        step(`create table ${q(schemaName)}.early (id integer)`),
      ]);
      const ordered = await catchError(() =>
        applyTo(
          schemaName,
          [
            migration("0001_init", [step("select 1")]),
            early,
            migration("0002_add", [step("select 1")]),
          ],
          { directoryComplete: true },
        ),
      );
      expect(codeOf(ordered)).toBe("OKM1955");
      expect(messageOf(ordered)).toContain("0001b_early");
      const state = await readTargetStatus({
        url,
        target: schemaName,
        protected: false,
        searchPath: schemaName,
        migrations: [
          migration("0001_init", [step("select 1")]),
          early,
          migration("0002_add", [step("select 1")]),
        ],
      });
      expect(statusText(state)).toContain("OKM1955");
      const present = await sql<{ reg: string | null }[]>`select to_regclass('early') as reg`;
      expect(present[0]?.reg ?? null).toBeNull();
    });
  },
  30_000,
);

function dropText(stepClass: string, schemaName: string): string {
  return [
    "-- class: contract",
    "-- name: drop",
    "",
    stepClass,
    "-- kind: drop-column",
    "-- action: ddl",
    "-- lock: ACCESS EXCLUSIVE",
    "-- okm-allow OKM1512: drop the old column",
    `alter table ${q(schemaName)}.notes drop column name;`,
    "",
  ].join("\n");
}

function dropPlan(stepClass: string, kindLine: string): readonly PlanStep[] {
  return parsePlan(
    [
      "-- class: contract",
      "-- name: drop",
      "",
      stepClass,
      kindLine,
      "-- action: ddl",
      "-- lock: ACCESS EXCLUSIVE",
      `alter table notes drop column name;`,
      "",
    ].join("\n"),
    "0002_drop.sql",
  ).steps;
}

function project(schemaName: string, protectedTarget: boolean): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-guards-"));
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, t, table } from ${pg};`,
      "export const app = schema({",
      '  tables: [table("notes", { id: t.integer(), name: t.text() })],',
      "});",
      "",
    ].join("\n"),
  );
  const database = protectedTarget
    ? `{ url: ${JSON.stringify(url)}, protected: true }`
    : JSON.stringify(url);
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  namespace: ${JSON.stringify(schemaName)},`,
      `  database: ${database},`,
      "});",
      "",
    ].join("\n"),
  );
  mkdirSync(join(cwd, "migrations"));
  writeFileSync(join(cwd, "seed.ts"), "export default async function seed(): Promise<void> {}\n");
  return cwd;
}

function writeMigration(cwd: string, file: string, text: string): void {
  const id = file.slice(0, -".sql".length);
  writeFileSync(join(cwd, "migrations", file), text);
  writeFileSync(
    join(cwd, "migrations", `${id}.catalog.json`),
    JSON.stringify({ version: 1, objects: [] }),
  );
}

function rolesConfig(env: string): MigrateConfig {
  return {
    schema: "./schema.ts",
    roles: { migration: { name: "okm_guard_mig" }, app: { name: "okm_guard_app", env } },
  };
}

function partitioned() {
  return schema({
    tables: [
      table(
        "events",
        { id: t.integer(), occurredAt: t.timestamptz() },
        {
          primaryKey: ["id", "occurredAt"],
          partition: partition({
            by: "range",
            key: "occurredAt",
            width: "month",
            timeZone: "UTC",
            origin: "2026-01-01",
            ahead: 1,
          }),
        },
      ),
    ],
  });
}

function applyTo(
  schemaName: string,
  migrations: readonly StoredMigration[],
  options?: { readonly protected?: boolean; readonly directoryComplete?: boolean },
) {
  return applyTarget({
    url,
    target: schemaName,
    protected: options?.protected === true,
    searchPath: schemaName,
    migrations,
    ...(options?.directoryComplete === true ? { directoryComplete: true } : {}),
  });
}

function migration(id: string, steps: readonly PlanStep[]): StoredMigration {
  return { id, catalogHash: "hash", steps };
}

function step(sql: string, stepClass: PlanStep["class"] = "expand"): PlanStep {
  return { sql, class: stepClass, action: "ddl", lock: "ACCESS EXCLUSIVE", transactional: true };
}

function q(name: string): string {
  return `"${name}"`;
}

async function columnNames(
  sql: ReturnType<typeof postgres>,
  schemaName: string,
): Promise<readonly string[]> {
  const rows = await sql<{ column_name: string }[]>`
    select column_name from information_schema.columns
    where table_schema = ${schemaName} and table_name = 'notes'
  `;
  return rows.map((row) => row.column_name);
}

function catchPlan(text: string, file: string): unknown {
  try {
    parsePlan(text, file);
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
}

async function catchError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
}

function codeOf(error: unknown): string | undefined {
  return error instanceof OkmError ? error.code : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "";
}
