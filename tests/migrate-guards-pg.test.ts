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
import { createFileDatabase, createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { applyTarget, ensureMigrationTables } from "../src/tooling/migrate/apply.js";
import type { MigrateConfig } from "../src/tooling/migrate/config.js";
import type { StoredMigration } from "../src/tooling/migrate/files.js";
import { actedClass } from "../src/tooling/migrate/acted-class.js";
import { parsePlan, type PlanStep } from "../src/tooling/migrate/plan.js";
import { lockDatabase } from "../src/tooling/migrate/database-lock.js";
import { maintainPartitions } from "../src/tooling/migrate/partition-maintain.js";
import { checkProject } from "../src/tooling/migrate/project.js";
import { applyRoles } from "../src/tooling/migrate/roles-cmd.js";
import { seedProject } from "../src/tooling/migrate/seed.js";
import { readTargetStatus, statusProjectRows, statusText } from "../src/tooling/migrate/status.js";
import { driverUrl } from "../src/tooling/migrate/driver-url.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const { url, withPostgresSchema } = await createFileDatabase(gate);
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
  "a column drop in an action list or without COLUMN is refused on a protected target",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const table = `${q(schemaName)}.notes`;
      await applyTo(schemaName, [
        migration("0001_init", [step(`create table ${table} (id integer, note text)`)]),
      ]);
      await sql.unsafe(`insert into ${table} values (1, 'keep'), (2, 'me')`);
      const shapes = [
        `alter table ${table} add column "x" integer, drop column "note"`,
        `alter table ${table} drop "note"`,
        `alter table ${table} drop column "note"`,
        `alter table ${table} drop column "note", add column "x" integer`,
        `alter table ${table} drop column if exists "note"`,
        `alter table only ${table} drop if exists "note" cascade`,
        `alter table ${table} add column "x" integer; alter table ${table} drop "note"`,
      ];
      let index = 1;
      for (const shape of shapes) {
        for (const kind of [undefined, "raw-sql", "add-column"] as const) {
          index += 1;
          const refused = await catchError(() =>
            applyTo(
              schemaName,
              [migration(`${String(index).padStart(4, "0")}_drop`, [labelled(shape, kind)])],
              { protected: true },
            ),
          );
          expect([shape, kind, codeOf(refused), messageOf(refused)]).toEqual([
            shape,
            kind,
            "OKM1850",
            expect.stringContaining("contract is blocked"),
          ]);
        }
      }
      for (const verb of [`delete from ${table}`, `truncate table ${table}`]) {
        const refused = await catchError(() =>
          applyTo(schemaName, [migration("0099_rows", [labelled(verb, "raw-sql")])], {
            protected: true,
          }),
        );
        expect([verb, codeOf(refused), messageOf(refused)]).toEqual([
          verb,
          "OKM1850",
          expect.stringContaining("unclassified is blocked"),
        ]);
      }
      expect(await columnNames(sql, schemaName)).toEqual(["id", "note"]);
      expect(await sql`select note from ${sql(schemaName)}.notes order by id`).toHaveLength(2);
      const history = await sql<{ migration_id: string }[]>`select migration_id from okm_history`;
      expect(history.map((row) => row.migration_id)).toEqual(["0001_init"]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a column drop is refused on a protected target however the table name is spelled",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const table = `${q(schemaName)}.notes`;
      await applyTo(schemaName, [
        migration("0001_init", [step(`create table ${table} (id integer, note text)`)]),
      ]);
      await sql.unsafe(`insert into ${table} values (1, 'keep'), (2, 'me')`);
      const spelled = q(schemaName);
      // The five spellings QA found: spaces around the dot, no space before the action, U&,
      // a newline before the dot, and a block comment between the parts. The U& name is
      // unqualified: the target's search path holds the schema.
      const heads = [
        [`${spelled} . "notes"`, " "],
        [`${spelled}."notes"`, ""],
        ['U&"notes"', " "],
        [`${spelled}\n."notes"`, " "],
        [`${spelled}/* c */."notes"`, " "],
      ] as const;
      const drops = heads.map(([name, gap]) => `alter table ${name}${gap}drop column "note"`);
      let index = 1;
      for (const drop of drops) {
        index += 1;
        const refused = await catchError(() =>
          applyTo(
            schemaName,
            [migration(`${String(index).padStart(4, "0")}_drop`, [labelled(drop, "drop-column")])],
            { protected: true },
          ),
        );
        expect([drop, codeOf(refused), messageOf(refused)]).toEqual([
          drop,
          "OKM1850",
          expect.stringContaining("contract is blocked"),
        ]);
      }
      expect(await columnNames(sql, schemaName)).toEqual(["id", "note"]);
      expect(await sql`select note from ${sql(schemaName)}.notes order by id`).toHaveLength(2);
      // The reader parses the same odd names: an add column applies as expand.
      const adds = heads.map(
        ([name, gap], at) =>
          `alter table ${name}${gap}add column ${q(String.fromCharCode(97 + at))} integer`,
      );
      await applyTo(
        schemaName,
        [
          migration(
            "0100_adds",
            adds.map((add) => labelled(add, "add-column")),
          ),
        ],
        { protected: true },
      );
      expect(await columnNames(sql, schemaName)).toEqual(["id", "note", "a", "b", "c", "d", "e"]);
      // A head the reader cannot split is unclassified, and refused, not applied.
      const unreadable = await catchError(() =>
        applyTo(
          schemaName,
          [migration("0101_odd", [labelled(`alter table ${spelled}. . drop column "note"`)])],
          { protected: true },
        ),
      );
      expect(codeOf(unreadable)).toBe("OKM1850");
      expect(messageOf(unreadable)).toContain("unclassified is blocked");
      expect(await sql`select note from ${sql(schemaName)}.notes order by id`).toHaveLength(2);
      const history = await sql<{ migration_id: string }[]>`select migration_id from okm_history`;
      expect([...new Set(history.map((row) => row.migration_id))]).toEqual([
        "0001_init",
        "0100_adds",
      ]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "status shows the apply note for a column drop spelled with spaces around the dot",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await applyTo(schemaName, [
        migration("0001_init", [
          step(`create table ${q(schemaName)}.notes (id integer, name text)`),
        ]),
      ]);
      const cwd = project(schemaName, true);
      try {
        writeMigration(
          cwd,
          "0001_init.sql",
          [
            "-- class: expand",
            "-- name: init",
            "",
            "-- class: expand",
            "-- kind: create-table",
            "-- action: ddl",
            "-- lock: ACCESS EXCLUSIVE",
            `create table ${q(schemaName)}.notes (id integer, name text);`,
            "",
          ].join("\n"),
        );
        writeMigration(
          cwd,
          "0002_drop.sql",
          [
            "-- class: expand",
            "-- name: drop",
            "",
            "-- class: expand",
            "-- kind: drop-column",
            "-- action: ddl",
            "-- lock: ACCESS EXCLUSIVE",
            `alter table ${q(schemaName)} . "notes" drop column "name";`,
            "",
          ].join("\n"),
        );
        const status = await okm(cwd, ["migrate", "status"]);
        expect(status.code).toBe(0);
        const note = status.stdout.split("\n").find((line) => line.startsWith("note:"));
        expect(note).toContain("note: apply is refused here: contract is blocked");
        expect(await columnNames(sql, schemaName)).toContain("name");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "the same statements apply on an unprotected target, and a harmless list applies on a protected one",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const table = `${q(schemaName)}.notes`;
      await applyTo(schemaName, [
        migration("0001_init", [
          step(
            `create table ${table} (id integer, note text, other text, constraint c check (id > 0))`,
          ),
        ]),
      ]);
      await applyTo(
        schemaName,
        [
          migration("0002_harmless", [
            labelled(
              `alter table ${table} add column x integer, alter column id set default 1`,
              "raw-sql",
            ),
            labelled(
              `alter table ${table} drop constraint c, alter column other drop not null`,
              "raw-sql",
            ),
          ]),
        ],
        { protected: true },
      );
      expect(await columnNames(sql, schemaName)).toEqual(["id", "note", "other", "x"]);
      await applyTo(
        schemaName,
        [migration("0003_drop", [labelled(`alter table ${table} drop "note"`, "raw-sql")])],
        { protected: false },
      );
      expect(await columnNames(sql, schemaName)).toEqual(["id", "other", "x"]);
      await applyTo(
        schemaName,
        [
          migration("0004_drop", [
            labelled(`alter table ${table} add column y integer, drop column other`, "raw-sql"),
          ]),
        ],
        { protected: false },
      );
      expect(await columnNames(sql, schemaName)).toEqual(["id", "x", "y"]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "an unknown drop is refused on a protected target and applies on an unprotected one",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const victim = `${schemaName}_victim`;
      await applyTo(schemaName, [
        migration("0001_init", [step(`create table ${q(schemaName)}.notes (id integer)`)]),
      ]);
      try {
        await sql.unsafe(`create schema ${q(victim)}`);
        await sql.unsafe(`create table ${q(victim)}.rows (id integer)`);
        await sql.unsafe(`insert into ${q(victim)}.rows values (1), (2)`);
        const drop = labelled(`drop schema ${q(victim)} cascade`, "raw-sql");
        const refused = await catchError(() =>
          applyTo(schemaName, [migration("0002_drop", [drop])], { protected: true }),
        );
        expect([codeOf(refused), messageOf(refused)]).toEqual([
          "OKM1850",
          expect.stringContaining("unclassified is blocked"),
        ]);
        expect(await sql.unsafe(`select id from ${q(victim)}.rows order by id`)).toHaveLength(2);
        const history = await sql<{ migration_id: string }[]>`select migration_id from okm_history`;
        expect(history.map((row) => row.migration_id)).toEqual(["0001_init"]);
        await applyTo(schemaName, [migration("0002_drop", [drop])], { protected: false });
        const left = await sql<{ schema_name: string }[]>`
          select schema_name from information_schema.schemata where schema_name = ${victim}
        `;
        expect(left).toHaveLength(0);
      } finally {
        await sql.unsafe(`drop schema if exists ${q(victim)} cascade`);
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "check and status stay read-only on a protected target and say what apply refuses",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await applyTo(schemaName, [
        migration("0001_init", [
          step(`create table ${q(schemaName)}.notes (id integer, name text)`),
        ]),
      ]);
      const cwd = project(schemaName, true);
      try {
        writeMigration(
          cwd,
          "0001_init.sql",
          [
            "-- class: expand",
            "-- name: init",
            "",
            "-- class: expand",
            "-- kind: create-table",
            "-- action: ddl",
            "-- lock: ACCESS EXCLUSIVE",
            `create table ${q(schemaName)}.notes (id integer, name text);`,
            "",
          ].join("\n"),
        );
        const cases: readonly (readonly [string, string | undefined])[] = [
          ["relabelled", dropText("-- class: expand", schemaName)],
          ["unclassified", dropText(undefined, schemaName)],
          ["contract", dropText("-- class: contract", schemaName)],
        ];
        for (const [label, text] of cases) {
          if (text === undefined) throw new Error("missing text");
          writeMigration(cwd, "0002_drop.sql", text);
          const wanted =
            label === "unclassified" ? "unclassified is blocked" : "contract is blocked";
          const rows = await statusProjectRows(cwd, { allowProtected: false, allowPooler: false });
          expect(rows[0]?.applyRefusal?.code).toBe("OKM1850");
          expect(rows[0]?.applyRefusal?.message).toContain(wanted);
          expect(rows[0]?.kind).toBe("contract");
          expect(statusText(rows[0] as NonNullable<(typeof rows)[0]>)).toContain(
            "behind by contract",
          );
          const status = await okm(cwd, ["migrate", "status"]);
          expect(status.code).toBe(0);
          expect(status.stdout).toContain("behind by contract");
          const statusNote = status.stdout.split("\n").find((line) => line.startsWith("note:"));
          expect(statusNote).toContain(`note: apply is refused here: ${wanted.split(" ")[0]}`);
          const json = await okm(cwd, ["migrate", "status", "--json"]);
          expect(json.code).toBe(0);
          const body = JSON.parse(json.stdout) as {
            ok: boolean;
            data: { applyRefusals?: { target: string; code: string; message: string }[] };
          };
          expect(body.ok).toBe(true);
          expect(body.data.applyRefusals?.[0]?.code).toBe("OKM1850");
          expect(body.data.applyRefusals?.[0]?.message).toContain(wanted);
          if (label === "relabelled") {
            // The table still differs from the schema, as it did in 0.11.2: check fails with
            // the drift (OKM1520, exit 1), and the note that apply is refused follows.
            const drifted = await okm(cwd, ["check"]);
            expect(drifted.code).toBe(1);
            expect(drifted.stderr).toContain("OKM1520");
            expect(drifted.stderr).toContain(statusNote ?? "missing");
            await sql.unsafe(
              `alter table ${q(schemaName)}.notes alter column id set not null, alter column name set not null`,
            );
          }
          const checked = await checkProject(cwd, { allowProtected: false, allowPooler: false });
          expect(checked.applyNote).toBe(
            `note: apply is refused here: ${rows[0]?.applyRefusal?.message}`,
          );
          expect(checked.applyNote).toBe(statusNote);
          const check = await okm(cwd, ["check"]);
          expect(check.code).toBe(0);
          expect(check.stdout).toContain(statusNote ?? "missing");
          if (label === "unclassified") {
            const checkJson = await okm(cwd, ["check", "--json"]);
            expect(checkJson.code).toBe(0);
            const checkBody = JSON.parse(checkJson.stdout) as {
              ok: boolean;
              data: { applyRefusals?: { target: string; code: string; message: string }[] };
            };
            expect(checkBody.ok).toBe(true);
            expect(checkBody.data.applyRefusals).toEqual(body.data.applyRefusals);
          }
          const cliApply = await okm(cwd, ["migrate", "apply"]);
          expect(cliApply.code).toBe(4);
          expect(cliApply.stderr).toContain("OKM1850");
          expect(cliApply.stderr).toContain(rows[0]?.applyRefusal?.message ?? "missing");
        }
        writeMigration(
          cwd,
          "0002_drop.sql",
          [
            "-- class: expand",
            "-- name: add",
            "",
            "-- class: expand",
            "-- kind: add-column",
            "-- action: ddl",
            "-- lock: ACCESS EXCLUSIVE",
            `alter table ${q(schemaName)}.notes add column extra integer;`,
            "",
          ].join("\n"),
        );
        const plain = await okm(cwd, ["migrate", "status"]);
        expect(plain.code).toBe(0);
        expect(plain.stdout).not.toContain("note:");
        const rows = await statusProjectRows(cwd, { allowProtected: false, allowPooler: false });
        expect(rows[0]?.applyRefusal).toBeUndefined();
        const open = await statusProjectRows(cwd, { allowProtected: true, allowPooler: false });
        expect(open[0]?.applyRefusal).toBeUndefined();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  120_000,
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
        `select pg_cancel_backend(pid) from pg_stat_activity where datname = current_database() and application_name = 'okm apply' and query like '%pg_sleep(30)%' and pid <> pg_backend_pid()`,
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
  "OKM1522 does not name a command that holds the lock of another database",
  async () => {
    const elsewhere = await createIsolatedDatabase();
    const holder = postgres(driverUrl(elsewhere.url, "okm roles apply"), { max: 1 });
    const here = postgres(url, { max: 1 });
    try {
      await holder.unsafe("select pg_try_advisory_lock(hashtext($1))", ["okm"]);
      // The lock reads as taken and nothing in this database holds it, which is also what a
      // writer sees when the holder here releases between the two statements.
      const refused = await catchError(() =>
        lockDatabase(async (text, params) =>
          text.includes("pg_try_advisory_lock") ? [[false]] : here.unsafe(text, [...params]),
        ),
      );
      expect(codeOf(refused)).toBe("OKM1522");
      expect(messageOf(refused)).toContain("Another command holds the apply lock");
    } finally {
      await here.end({ timeout: 5 });
      await holder.end({ timeout: 5 });
      await elsewhere.close();
    }
  },
  20_000,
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

function dropText(stepClass: string | undefined, schemaName: string): string {
  return [
    "-- class: contract",
    "-- name: drop",
    "",
    ...(stepClass === undefined ? [] : [stepClass, "-- kind: drop-column"]),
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

/** A step the file labels `expand`, with a kind line when `kind` is set. */
function labelled(sql: string, kind?: PlanStep["kind"]): PlanStep {
  return { ...step(sql, "expand"), ...(kind === undefined ? {} : { kind }) };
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
