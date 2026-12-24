/**
 * A new or validated foreign key and check count the stored rows they would reject.
 *
 * Plan and generate print the count and sample keys. Generate refuses with OKM1560
 * and writes nothing. Apply counts again before its first step and changes
 * nothing while rows remain. A constraint no row fails needs no acknowledgement.
 * A count that does not finish falls back to the acknowledgement.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };

const HEADER = `import { schema, table, t, sql } from ${pg};\n`;
const CUSTOMERS = `table("customers", { id: t.integer().primaryKey() })`;
const BEFORE_FK = `${HEADER}export const app = schema({ tables: [${CUSTOMERS}, table("orders", { id: t.integer().primaryKey(), customerId: t.integer().nullable() })] });\n`;
const AFTER_FK = `${HEADER}export const app = schema({ tables: [${CUSTOMERS}, table("orders", { id: t.integer().primaryKey(), customerId: t.integer().nullable().references("customers") })] });\n`;
const BEFORE_CHECK = `${HEADER}export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), n: t.integer() })] });\n`;
const AFTER_CHECK = `${HEADER}export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), n: t.integer() }, { checks: { n_positive: (c) => sql\`\${c.n} >= 0\` } })] });\n`;

/** Three orders point at customers 41 (twice) and 42; two point at customer 1, which exists. */
const ORPHANS =
  'insert into customers (id) values (1); insert into orders (id, "customerId") values (1, 1), (2, 1), (3, 41), (4, 41), (5, 42)';
const NO_ORPHANS =
  'insert into customers (id) values (1); insert into orders (id, "customerId") values (1, 1), (2, 1), (3, null)';
const FAILING_ROWS = "insert into tasks (id, n) values (1, 5), (7, -1), (9, -2), (12, -3)";

type Scratch = {
  readonly dir: string;
  readonly url: string;
  readonly close: () => Promise<void>;
};

async function scratch(before: string, after: string, seed: string): Promise<Scratch> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-stored-rows-"));
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });\n`,
  );
  writeFileSync(join(dir, "schema.ts"), before);
  expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
  expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
  await query(database.url, seed);
  writeFileSync(join(dir, "schema.ts"), after);
  return {
    dir,
    url: database.url,
    close: async () => {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    },
  };
}

async function query(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return Object.values(rows[0] ?? {})[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function files(dir: string): string[] {
  const folder = join(dir, "migrations");
  return existsSync(folder) ? readdirSync(folder).sort() : [];
}

function written(dir: string): string {
  const name = files(dir).find((file) => file.startsWith("0002_") && file.endsWith(".sql"));
  if (name === undefined) throw new Error("generate wrote no 0002 file");
  return readFileSync(join(dir, "migrations", name), "utf8");
}

const constraints = (url: string, table: string): Promise<string> =>
  query(
    url,
    `select count(*)::text from pg_constraint where conrelid = '${table}'::regclass and contype in ('f', 'c')`,
  );

postgresTest(
  gate,
  "a foreign key with 3 orphans over 2 keys: plan and generate show count 3 and both keys",
  async () => {
    const env = await scratch(BEFORE_FK, AFTER_FK, ORPHANS);
    try {
      const plan = await okm(env.dir, ["migrate", "plan"], ENV);
      const text = plan.stdout + plan.stderr;
      expect(text).toContain("3 rows in orders point at no customers row");
      expect(text).toContain("customerId=41 (2 rows)");
      expect(text).toContain("customerId=42 (1 row)");
      // The orders that point at customer 1, a row that exists, are not listed.
      expect(text).not.toContain("customerId=1 ");

      const before = files(env.dir);
      const refused = await okm(env.dir, ["generate", "next"], ENV);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("OKM1560");
      expect(refused.stderr).toContain("3 rows in orders point at no customers row");
      expect(refused.stderr).toContain("customerId=41 (2 rows)");
      expect(refused.stderr).toContain("customerId=42 (1 row)");
      expect(refused.stderr).toContain("Nothing was written.");
      expect(refused.stderr).toContain('--ack OKM1532="<reason>"');
      expect(files(env.dir)).toEqual(before);
    } finally {
      await env.close();
    }
  },
);

postgresTest(
  gate,
  "apply stops before any step with the orphans listed, and runs once they are cleaned",
  async () => {
    const env = await scratch(BEFORE_FK, AFTER_FK, ORPHANS);
    try {
      const made = await okm(
        env.dir,
        ["generate", "next", "--ack", "OKM1532=I will clean the orders before apply"],
        ENV,
      );
      expect(made.code).toBe(0);
      expect(made.stderr).toContain("3 rows in orders point at no customers row");
      expect(written(env.dir)).toContain("-- okm-allow OKM1532: I will clean the orders");

      const stopped = await okm(env.dir, ["migrate", "apply"], ENV);
      expect(stopped.code).toBe(1);
      const text = stopped.stderr + stopped.stdout;
      expect(text).toContain("OKM1560");
      expect(text).toContain("customerId=41 (2 rows)");
      expect(text).toContain("customerId=42 (1 row)");
      expect(text).toContain("Nothing was changed.");
      expect(await constraints(env.url, "orders")).toBe("0");
      expect(await query(env.url, "select count(*)::text from okm_history")).toBe("1");

      await query(env.url, 'delete from orders where "customerId" in (41, 42)');
      const applied = await okm(env.dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(0);
      expect(await constraints(env.url, "orders")).toBe("1");
      expect(
        await query(env.url, "select convalidated::text from pg_constraint where contype = 'f'"),
      ).toBe("true");
    } finally {
      await env.close();
    }
  },
);

postgresTest(
  gate,
  "after the orphans are cleaned, generate needs no acknowledgement and apply runs",
  async () => {
    const env = await scratch(BEFORE_FK, AFTER_FK, ORPHANS);
    try {
      expect((await okm(env.dir, ["generate", "next"], ENV)).code).toBe(1);
      await query(env.url, 'delete from orders where "customerId" in (41, 42)');
      const made = await okm(env.dir, ["generate", "next"], ENV);
      expect(made.code).toBe(0);
      expect(written(env.dir)).toContain("-- okm-allow OKM1532: checked at okm generate");
      expect((await okm(env.dir, ["migrate", "apply"], ENV)).code).toBe(0);
    } finally {
      await env.close();
    }
  },
);

postgresTest(gate, "a foreign key with 0 orphans needs no acknowledgement", async () => {
  const env = await scratch(BEFORE_FK, AFTER_FK, NO_ORPHANS);
  try {
    const plan = await okm(env.dir, ["migrate", "plan"], ENV);
    expect(plan.stdout + plan.stderr).toContain("0 rows in orders point at no customers row");
    const made = await okm(env.dir, ["generate", "next"], ENV);
    expect(made.code).toBe(0);
    const file = written(env.dir);
    expect(file).toContain("-- okm-allow OKM1532: checked at okm generate: no stored row fails it");
    // Generate prints no lock text, and the lock line names both tables.
    expect(file).toContain(
      'SHARE ROW EXCLUSIVE on "public"."orders"; SHARE ROW EXCLUSIVE on "public"."customers"',
    );
    expect((await okm(env.dir, ["migrate", "apply"], ENV)).code).toBe(0);
  } finally {
    await env.close();
  }
});

postgresTest(
  gate,
  "a count that does not finish says so, and the acknowledgement still works",
  async () => {
    const env = await scratch(BEFORE_FK, AFTER_FK, ORPHANS);
    const holder = openPostgres(env.url);
    try {
      await holder.begin(async (tx) => {
        await tx.unsafe("lock table orders in access exclusive mode");
        const plan = await okm(env.dir, ["migrate", "plan"], ENV);
        expect(plan.stdout + plan.stderr).toContain(
          "I could not count rows in orders that point at no customers row in 2 s",
        );
        // Unknown is not a refusal of its own: today's acknowledgement is asked for.
        const refused = await okm(env.dir, ["generate", "next"], ENV);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("OKM1510");
        expect(refused.stderr).not.toContain("OKM1560");
        const made = await okm(
          env.dir,
          ["generate", "next", "--ack", "OKM1532=count timed out"],
          ENV,
        );
        expect(made.code).toBe(0);
        expect(written(env.dir)).toContain("-- okm-allow OKM1532: count timed out");
      });
    } finally {
      await holder.end({ timeout: 5 });
      await env.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a new check with failing rows: plan and generate show the count and keys, apply stops",
  async () => {
    const env = await scratch(BEFORE_CHECK, AFTER_CHECK, FAILING_ROWS);
    try {
      const plan = await okm(env.dir, ["migrate", "plan"], ENV);
      const text = plan.stdout + plan.stderr;
      expect(text).toContain('3 rows in tasks fail check "tasks_n_positive_check"');
      expect(text).toContain("id=7, id=9, id=12");
      // Only the primary key is printed, never the failing values.
      // The scratch directory's random name can hold "-3", so its path is left out.
      expect(text.replaceAll(env.dir, "")).not.toContain("-3");

      const before = files(env.dir);
      const refused = await okm(env.dir, ["generate", "next"], ENV);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("OKM1560");
      expect(refused.stderr).toContain("id=7, id=9, id=12");
      expect(refused.stderr).toContain('--ack OKM1531="<reason>"');
      expect(files(env.dir)).toEqual(before);

      const made = await okm(
        env.dir,
        ["generate", "next", "--ack", "OKM1531=fixing the rows later"],
        ENV,
      );
      expect(made.code).toBe(0);
      const stopped = await okm(env.dir, ["migrate", "apply"], ENV);
      expect(stopped.code).toBe(1);
      expect(stopped.stderr + stopped.stdout).toContain("3 rows in tasks fail check");
      expect(stopped.stderr + stopped.stdout).toContain("Nothing was changed.");
      expect(await constraints(env.url, "tasks")).toBe("0");

      await query(env.url, "update tasks set n = 0 where n < 0");
      expect((await okm(env.dir, ["migrate", "apply"], ENV)).code).toBe(0);
      expect(await constraints(env.url, "tasks")).toBe("1");
    } finally {
      await env.close();
    }
  },
);

postgresTest(gate, "a new check no row fails needs no acknowledgement", async () => {
  const env = await scratch(BEFORE_CHECK, AFTER_CHECK, "insert into tasks (id, n) values (1, 5)");
  try {
    const made = await okm(env.dir, ["generate", "next"], ENV);
    expect(made.code).toBe(0);
    expect(written(env.dir)).toContain("-- okm-allow OKM1531: checked at okm generate");
    expect((await okm(env.dir, ["migrate", "apply"], ENV)).code).toBe(0);
  } finally {
    await env.close();
  }
});
