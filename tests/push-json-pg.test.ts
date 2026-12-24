/**
 * `okm push --json` reports `planned`, `applied`, and `nothingApplied` next to `text`.
 *
 * Every `data` here is checked against the file under `schemas/cli-1/`, the
 * one a consumer downloads, not the generator. `--dry-run` plans and refuses
 * the same way a run does and writes nothing: no ledger table, no schema, no
 * step. A failed push keeps its error envelope and an empty `data`.
 */

import { expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { errorsSchema, schemaProblems } from "../src/tooling/cli/schema.js";
import { runOkmStreams } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const published = JSON.parse(
  readFileSync(join(root, "schemas/cli-1/push.json"), "utf8"),
) as Parameters<typeof schemaProblems>[0];

type Pushed = {
  readonly exit: number;
  readonly ok: boolean;
  readonly data: Record<string, unknown>;
  readonly errors: readonly { readonly code: string; readonly summary: string }[];
};

postgresTest(
  gate,
  "push --json: an empty database, the same push again, and a dry run",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-push-json-"));
    try {
      writeProject(cwd, database.url, "title: t.text()");

      const preview = await push(cwd, ["--dry-run"]);
      expect(dataOf(preview)).toMatchObject({
        planned: ["push-1"],
        applied: [],
        nothingApplied: true,
      });
      expect(dataOf(preview).text).toContain("would apply push-1");
      expect(await relations(database.url)).toEqual([]);

      const first = await push(cwd, []);
      expect(dataOf(first)).toEqual({
        text: "target default\napplied push-1\n",
        planned: ["push-1"],
        applied: ["push-1"],
        nothingApplied: false,
      });

      const again = await push(cwd, []);
      expect(dataOf(again)).toEqual({
        text: "target default\nno changes\n",
        planned: [],
        applied: [],
        nothingApplied: true,
      });

      const current = await push(cwd, ["--dry-run"]);
      expect(dataOf(current)).toEqual({
        text: "target default\nno changes\n",
        planned: [],
        applied: [],
        nothingApplied: true,
      });

      writeProject(cwd, database.url, "title: t.text(), note: t.text().nullable()");
      const pending = await push(cwd, ["--dry-run"]);
      expect(dataOf(pending)).toMatchObject({
        planned: ["push-2"],
        applied: [],
        nothingApplied: true,
      });
      expect(await columns(database.url)).toEqual(["id", "title"]);
      expect(await historyIds(database.url)).toEqual(["push-1"]);
      const second = await push(cwd, []);
      expect(dataOf(second)).toMatchObject({
        planned: ["push-2"],
        applied: ["push-2"],
        nothingApplied: false,
      });
      expect(await columns(database.url)).toEqual(["id", "title", "note"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "push --dry-run writes no schema when the project names a namespace",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-push-json-ns-"));
    try {
      writeProject(cwd, database.url, "title: t.text()", 'namespace: "ledgered"');
      const preview = await push(cwd, ["--dry-run"]);
      expect(dataOf(preview)).toMatchObject({
        planned: ["push-1"],
        applied: [],
        nothingApplied: true,
      });
      expect(await schemaNames(database.url)).not.toContain("ledgered");
      const applied = await push(cwd, []);
      expect(dataOf(applied)).toMatchObject({ planned: ["push-1"], applied: ["push-1"] });
      expect(await schemaNames(database.url)).toContain("ledgered");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "push --json: a refused push keeps its error envelope, and a dry run refuses the same way",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-push-json-fail-"));
    try {
      writeProject(cwd, database.url, "title: t.text()");
      expect((await push(cwd, [])).exit).toBe(0);
      const admin = openPostgres(database.url);
      try {
        await admin.unsafe("insert into notes (id, title) values (1, 'kept')");
      } finally {
        await admin.end({ timeout: 5 });
      }
      writeProject(cwd, database.url, "");
      for (const flags of [[], ["--dry-run"]]) {
        const refused = await push(cwd, flags);
        expect(refused.exit).toBe(1);
        expect(refused.ok).toBe(false);
        expect(refused.data).toEqual({});
        expect(refused.errors.map((error) => error.code)).toEqual(["OKM1898"]);
        expect(schemaProblems(errorsSchema(), refused.errors)).toEqual([]);
      }
      expect(await columns(database.url)).toEqual(["id", "title"]);
      expect(await historyIds(database.url)).toEqual(["push-1"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "push --dry-run: a step over 100,000 rows is OKM1847 like the real push, and --allow-blocking lets it plan",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-push-json-blocking-"));
    try {
      writeProject(cwd, database.url, "n: t.integer()");
      expect((await push(cwd, [])).exit).toBe(0);
      const admin = openPostgres(database.url);
      try {
        // Both pushes read pg_class.reltuples. Autovacuum can analyze this
        // insert between them and change the OKM1847 phrase.
        await admin.unsafe("alter table notes set (autovacuum_enabled = false)");
        await admin.unsafe("insert into notes select g, g from generate_series(1, 150000) g");
      } finally {
        await admin.end({ timeout: 5 });
      }
      writeProject(cwd, database.url, "n: t.bigint()");

      const real = await push(cwd, []);
      const dry = await push(cwd, ["--dry-run"]);
      for (const refused of [real, dry]) {
        expect(refused.exit).toBe(4);
        expect(refused.ok).toBe(false);
        expect(refused.data).toEqual({});
        expect(refused.errors.map((error) => error.code)).toEqual(["OKM1847"]);
      }
      expect(dry.errors).toEqual(real.errors);
      expect(await columnTypes(database.url)).toEqual(["integer", "integer"]);
      expect(await historyIds(database.url)).toEqual(["push-1"]);

      const allowed = await push(cwd, ["--dry-run", "--allow-blocking"]);
      expect(dataOf(allowed)).toMatchObject({
        planned: ["push-2"],
        applied: [],
        nothingApplied: true,
      });
      expect(await columnTypes(database.url)).toEqual(["integer", "integer"]);
      expect(await historyIds(database.url)).toEqual(["push-1"]);

      const applied = await push(cwd, ["--allow-blocking"]);
      expect(dataOf(applied)).toMatchObject({ planned: ["push-2"], applied: ["push-2"] });
      expect(await columnTypes(database.url)).toEqual(["integer", "bigint"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

function dataOf(pushed: Pushed): Record<string, unknown> & { readonly text: string } {
  expect(pushed.exit).toBe(0);
  expect(pushed.ok).toBe(true);
  expect(schemaProblems(published, pushed.data)).toEqual([]);
  return pushed.data as Record<string, unknown> & { readonly text: string };
}

async function push(cwd: string, flags: readonly string[]): Promise<Pushed> {
  const proc = await runOkmStreams(cwd, ["push", ...flags, "--json"]);
  const envelope = JSON.parse(proc.stdout) as Omit<Pushed, "exit"> & { readonly exit: number };
  expect(proc.status).toBe(envelope.exit);
  return envelope;
}

function writeProject(cwd: string, url: string, columns: string, extra = ""): void {
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, table, t } from ${pg};`,
      "export const app = schema({",
      `  tables: [table("notes", { id: t.integer().primaryKey()${columns === "" ? "" : `, ${columns}`} })],`,
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  database: ${JSON.stringify(url)},`,
      ...(extra === "" ? [] : [`  ${extra},`]),
      "});",
      "",
    ].join("\n"),
  );
}

async function query(url: string, text: string): Promise<readonly string[]> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as readonly Record<string, string>[];
    return rows.map((row) => String(Object.values(row)[0]));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function relations(url: string): Promise<readonly string[]> {
  return query(
    url,
    "select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') order by 1",
  );
}

function columns(url: string): Promise<readonly string[]> {
  return query(
    url,
    "select column_name from information_schema.columns where table_name = 'notes' order by ordinal_position",
  );
}

function columnTypes(url: string): Promise<readonly string[]> {
  return query(
    url,
    "select data_type from information_schema.columns where table_name = 'notes' order by ordinal_position",
  );
}

function historyIds(url: string): Promise<readonly string[]> {
  return query(url, "select distinct migration_id from okm_history order by 1");
}

function schemaNames(url: string): Promise<readonly string[]> {
  return query(url, "select nspname from pg_namespace order by 1");
}
