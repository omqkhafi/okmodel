/**
 * A number read refuses a value a double cannot hold, the same way `bigint({ as: "number" })` does.
 *
 * `raw()` decodes a `bigint` result with the schema's mode. `count()`, the aggregate `count` and
 * `countDistinct`, and a computed count read one helper, so a count past 2^53 is OKM1210 with
 * "read as a string" and never a rounded number. Real Postgres, for the statements and the lock.
 */

import { afterAll, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { raw, schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { decodeCount } from "../src/dialects/pg/misuse.js";
import { runRawSync } from "../src/tooling/describe/command.js";
import { repoRoot } from "../scripts/root.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";

const root = repoRoot();
const gate = await loadPostgresGate();

const PAST = "9007199254740993";
const BIG = `select ${PAST}::bigint as "n!"`;
const EXACT = 'select 42::bigint as "n!"';
const COUNTED = 'select count(*) as "n!" from tasks';

const numbers = schema({
  casing: "snake",
  codecs: { bigint: "number" },
  tables: [table("tasks", { id: t.integer().primaryKey(), title: t.text() })],
});

const run = raw as unknown as (
  db: object,
  sql: string,
  params: unknown,
) => Promise<readonly Record<string, unknown>[]>;

type Fixture = { readonly url: string; readonly dir: string; readonly close: () => Promise<void> };

let shared: Promise<Fixture> | undefined;

function fixture(): Promise<Fixture> {
  shared ??= build();
  return shared;
}

async function build(): Promise<Fixture> {
  const database = await createIsolatedDatabase();
  const pool = openPostgres({ url: database.url, max: 1 });
  const cwd = mkdtempSync(join(tmpdir(), "okm-number-reads-"));
  try {
    await pool.execute("create table tasks (id integer primary key, title text not null)");
    writeFileSync(
      join(cwd, "schema.ts"),
      [
        `import { integer, schema, table, text } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
        'export default schema({ codecs: { bigint: "number" }, tables: [table("tasks", { id: integer().primaryKey(), title: text() })] });',
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "okmodel.config.ts"),
      [
        `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
        `export default defineConfig({ schema: "./schema.ts", database: ${JSON.stringify(database.url)} });`,
        "",
      ].join("\n"),
    );
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "src", "app.ts"),
      [
        'import { raw } from "okmodel/pg";',
        ...[BIG, EXACT, COUNTED].map(
          (sql, index) => `export const a${String(index)} = raw(db, ${JSON.stringify(sql)}, []);`,
        ),
        "",
      ].join("\n"),
    );
    await runRawSync(cwd, false, { allowProtected: false, allowPooler: false });
  } finally {
    await pool.close();
  }
  return { url: database.url, dir: join(cwd, ".okm"), close: () => database.close() };
}

afterAll(async () => {
  if (shared !== undefined) await (await shared).close();
});

async function thrown(work: () => Promise<unknown>): Promise<OkmError> {
  try {
    await work();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    if (error instanceof OkmError) return error;
  }
  throw new Error("expected OkmError");
}

postgresTest(
  gate,
  "raw() refuses a bigint past 2^53 in number mode and reads a safe one",
  async () => {
    const { url, dir } = await fixture();
    const db = connect(url, { schema: numbers, catalogDir: dir, max: 1 });
    try {
      await db.connected;
      expect(await run(db, EXACT, [])).toEqual([{ n: 42 }]);
      expect(await run(db, COUNTED, [])).toEqual([{ n: 0 }]);
      const error = await thrown(() => run(db, BIG, []));
      expect(error.code).toBe("OKM1210");
      expect(error.message).toContain(PAST);
      expect(error.message).toContain("when as is number");
      expect(error.message).toContain("Read it as a string");
    } finally {
      await db.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "count, countDistinct, and a computed count read through one safe helper",
  async () => {
    expect(decodeCount("0")).toBe(0);
    expect(decodeCount(null)).toBe(0);
    expect(decodeCount(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    for (const wire of [PAST, "18446744073709551615"]) {
      let caught: unknown;
      try {
        decodeCount(wire);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OkmError);
      expect((caught as OkmError).code).toBe("OKM1210");
      expect((caught as OkmError).message).toContain(wire);
      expect((caught as OkmError).message).toContain("as a string");
    }
    const { url, dir } = await fixture();
    const db = connect(url, { schema: numbers, catalogDir: dir, max: 1 });
    try {
      await db.connected;
      await db.tasks.insert({ id: 1, title: "a" });
      await db.tasks.insert({ id: 2, title: "a" });
      expect(await db.tasks.count()).toBe(2);
      const grouped = await db.tasks.aggregate({ count: true, countDistinct: ["title"] });
      expect(grouped).toEqual([{ count: 2, countDistinct: { title: 1 } }]);
    } finally {
      await db.close();
    }
  },
  60_000,
);
