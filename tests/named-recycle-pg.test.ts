/**
 * The named client is recycled after a migration that runs in the same process.
 *
 * Bun.sql keeps a prepared statement per connection. A migration that changes
 * a column's type makes the server refuse that statement ("cached plan must
 * not change result type"), so `apply()` closes the named clients of the
 * process and the next named call opens a new one.
 */

import { expect } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/bun.js";
import { named } from "../src/runtime/pg/named.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { apply } from "../src/tooling/migrate/api.js";
import { run } from "../src/tooling/migrate/commands.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pages = table("pages", { id: t.text().primaryKey(), title: t.text() });
const app = schema({ tables: [pages] });

async function withWarmClient(
  body: (context: {
    cwd: string;
    admin: ReturnType<typeof openPostgres>;
    db: ReturnType<typeof openApp>;
    namedConnections: (expected: number) => Promise<number>;
  }) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "okm-recycle-"));
  const admin = openPostgres(database.url);
  // The server ends a backend after the client's socket closes, so a count read at once can still
  // include it. The count is read until it equals `expected` or five seconds pass.
  const namedConnections = async (expected: number): Promise<number> => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const rows = await admin<
        { n: string }[]
      >`select count(*)::text as n from pg_stat_activity where application_name = 'okmodel-named' and datname = current_database()`;
      const count = Number(rows[0]?.n);
      if (count === expected || Date.now() >= deadline) return count;
      await sleep(25);
    }
  };
  const db = openApp(database.url);
  try {
    writeConfig(cwd, database.url);
    writeSchema(cwd);
    await cli(cwd, ["generate", "init"]);
    await apply({ cwd });
    await db.connected;
    for (let index = 0; index < 3; index += 1) {
      await db.pages.insert({ id: `w${String(index)}`, title: "t" });
    }
    await db.pages.one({ where: { id: "w0" } });
    await db.pages.one({ where: { id: "w0" } });
    expect((await db.statements()).routed.named).toBeGreaterThan(0);
    expect(await namedConnections(1)).toBe(1);
    await body({ cwd, admin, db, namedConnections });
  } finally {
    await db.close().catch(() => undefined);
    await admin.end({ timeout: 5 });
    rmSync(cwd, { recursive: true, force: true });
    await database.close();
  }
}

function openApp(url: string) {
  return connect(url, { schema: app, max: 1, prepared: named({ max: 1 }) });
}

postgresTest(
  gate,
  "a type change outside this process leaves a warm named statement: the read falls back and the write fails",
  () =>
    withWarmClient(async ({ admin, db }) => {
      await admin.unsafe("alter table pages alter column title type varchar(100)");
      const before = (await db.statements()).routed.fallback;
      expect((await db.pages.one({ where: { id: "w0" } }))?.title).toBe("t");
      expect((await db.statements()).routed.fallback).toBe(before + 1);
      const failure = await Promise.resolve(db.pages.insert({ id: "x1", title: "t" })).catch(
        (error: unknown) => error as OkmError,
      );
      expect((failure as OkmError).code).toBe("OKM1120");
    }),
  90_000,
);

postgresTest(
  gate,
  "apply() in the same process closes the named client, and the next named call opens a new one",
  () =>
    withWarmClient(async ({ cwd, db, namedConnections }) => {
      copyFileSync(
        join(cwd, "migrations", `${sqlStem(cwd)}.catalog.json`),
        join(cwd, "migrations", "0002_retype.catalog.json"),
      );
      writeFileSync(
        join(cwd, "migrations", "0002_retype.sql"),
        [
          "-- class: expand",
          "-- name: retype",
          "",
          "-- class: expand",
          "-- action: ddl",
          "-- lock: ACCESS EXCLUSIVE",
          "alter table pages add column note text;",
          "",
        ].join("\n"),
      );
      await apply({ cwd });
      // The named client is closed. Its connection and every plan on it are gone.
      expect(await namedConnections(0)).toBe(0);
      const named_ = (await db.statements()).routed.named;
      expect((await db.pages.one({ where: { id: "w0" } }))?.title).toBe("t");
      expect((await db.statements()).routed.named).toBe(named_ + 1);
      expect(await namedConnections(1)).toBe(1);
    }),
  90_000,
);

function sqlStem(cwd: string): string {
  const found = readdirSync(join(cwd, "migrations")).find((file) => file.endsWith(".sql"));
  if (found === undefined) throw new Error("no migration sql");
  return found.slice(0, -".sql".length);
}

async function cli(cwd: string, argv: readonly string[]): Promise<string> {
  const lines: string[] = [];
  await run(argv, { cwd, stdout: (text) => lines.push(text) });
  return lines.join("");
}

function writeSchema(cwd: string): void {
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from ${pg};`,
      `export const app = schema({ tables: [table("pages", { id: t.text().primaryKey(), title: t.text() })] });`,
      "",
    ].join("\n"),
  );
}

function writeConfig(cwd: string, url: string): void {
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  database: ${JSON.stringify(url)},`,
      "});",
      "",
    ].join("\n"),
  );
}
