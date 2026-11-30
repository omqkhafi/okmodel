/**
 * Handbook output fences on How it works run on a
 * real Postgres. Each `text` or `sql` fence is the output of the fence above
 * it, so a change in the library or the page that moves the output fails here.
 */

import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { Catalog } from "../src/contracts/catalog/types.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const root = join(import.meta.dir, "..");
const cli = join(root, "src/tooling/cli.ts");
const docs = join(root, "site/content/docs");

const imports: readonly (readonly [string, string])[] = [
  ["okmodel/pg/postgresjs", join(root, "src/runtime/pg/postgresjs.ts")],
  ["okmodel/pg", join(root, "src/dialects/pg/index.ts")],
  ["okmodel/tenancy", join(root, "src/runtime/tenancy/index.ts")],
  ["okmodel/migrate", join(root, "src/tooling/migrate/index.ts")],
];

const gate = await loadPostgresGate();

type Example = { readonly app?: { readonly catalog: Catalog } } & Record<string, unknown>;

postgresTest(
  gate,
  "How it works prints the types, the migration, and the drift",
  async () => {
    const page = readFileSync(join(docs, "concepts/how-okmodel-works.mdx"), "utf8");
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-how-"));
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = database.url;
    try {
      writeFileSync(join(cwd, "schema.ts"), rewrite(body(page, "ts", "schema.ts")));
      writeFileSync(join(cwd, "okmodel.config.ts"), rewrite(body(page, "ts", "okmodel.config.ts")));

      const generated = cliProc(cwd, ["generate", "init"]);
      expect(generated.status, generated.stderr).toBe(0);
      expect(readFileSync(join(cwd, "migrations", "0001_init.sql"), "utf8")).toBe(
        body(page, "sql", "0001_init.sql"),
      );
      expect(readFileSync(join(cwd, ".okm", "types.d.ts"), "utf8")).toStartWith(
        body(page, "ts", ".okm/types.d.ts"),
      );

      const applied = cliProc(cwd, ["migrate", "apply"]);
      expect(applied.status, applied.stderr).toBe(0);
      expect(applied.stdout).toBe(body(page, "text", "apply.out"));

      const checked = cliProc(cwd, ["check"]);
      expect(checked.status, checked.stderr).toBe(0);
      expect(checked.stdout).toBe(body(page, "text", "check.out"));

      const sql = openPostgres(database.url);
      try {
        await sql.unsafe(`insert into notes (title) values ('Hello')`);
        writeFileSync(join(cwd, "find.ts"), rewrite(body(page, "ts", "find.ts")));
        const found = (await import(pathToFileURL(join(cwd, "find.ts")).href)) as Example;
        expect(`${Bun.inspect(await call(found, "sample", database.url))}\n`).toBe(
          body(page, "text", "find.out"),
        );
        await sql.unsafe(`alter table notes add column body text`);
      } finally {
        await sql.end({ timeout: 5 });
      }

      const drifted = cliProc(cwd, ["check"]);
      expect(drifted.status).toBe(1);
      expect(withoutConfig(drifted.stderr)).toBe(body(page, "text", "check-drift.err"));
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  90_000,
);

function withoutConfig(text: string): string {
  return text.replace(/^config:.*\n/gm, "");
}

async function call(example: Example, name: string, url: string): Promise<unknown> {
  const fn = example[name];
  if (typeof fn !== "function") throw new Error(`example exports no ${name}`);
  return (fn as (url: string) => Promise<unknown>)(url);
}

function cliProc(
  cwd: string,
  argv: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const proc = spawnSync("bun", [cli, ...argv], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr };
}

function rewrite(source: string): string {
  let next = source;
  for (const [specifier, path] of imports) {
    next = next.replaceAll(`from "${specifier}"`, `from ${JSON.stringify(path)}`);
  }
  return next.endsWith("\n") ? next : `${next}\n`;
}

function body(text: string, lang: string, title: string): string {
  const pattern = /```(\w+)[^\n]*?\btitle="([^"]+)"[^\n]*\n([\s\S]*?)```/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1] === lang && match[2] === title) return match[3] ?? "";
  }
  throw new Error(`missing ${lang} fence ${title}`);
}
