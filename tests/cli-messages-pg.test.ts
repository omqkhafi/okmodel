/**
 * What `okm` prints and writes for a required column, a backfill, and a failed check.
 *
 * Real Postgres through the `okm` bin. A4: the plan for a volatile default labels its last step
 * `set-not-null`, the way the `--fill` plan and the manual plan do. A5: backfill progress. A6:
 * what `data.needs.suggest` offers for a required column. A10: `okm migrate verify` prints each
 * code once and indents what follows.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

type Project = {
  readonly dir: string;
  readonly url: string;
  readonly close: () => Promise<void>;
};

function schemaText(columns: string): string {
  return `import { schema, sql, table, t } from ${pg};\nexport const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), title: t.text().nullable()${columns} })] });\n`;
}

async function project(rows: number): Promise<Project> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-cli-messages-"));
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", database: ${JSON.stringify(database.url)} });\n`,
  );
  writeFileSync(join(dir, "schema.ts"), schemaText(""));
  expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
  expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
  const sql = openPostgres(database.url);
  try {
    await sql.unsafe(
      `insert into tasks select g, 't' || g from generate_series(1, ${String(rows)}) g`,
    );
  } finally {
    await sql.end();
  }
  return {
    dir,
    url: database.url,
    close: async () => {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    },
  };
}

function lastMigration(dir: string): string {
  const files = readdirSync(join(dir, "migrations")).filter((name) => name.endsWith(".sql"));
  const last = files.sort().at(-1) ?? "";
  return readFileSync(join(dir, "migrations", last), "utf8");
}

/** `kind` and the `class` above it, per step, in file order. */
function headers(text: string): readonly string[] {
  const out: string[] = [];
  let stepClass = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("-- class: ")) stepClass = line.slice("-- class: ".length);
    if (line.startsWith("-- kind: ")) out.push(`${line.slice("-- kind: ".length)}/${stepClass}`);
  }
  return out;
}

const CLOSING = [
  "add-not-null-check/contract",
  "validate-constraint/expand",
  "set-not-null/contract",
  "drop-not-null-check/expand",
];

postgresTest(
  gate,
  "A4: the volatile-default plan and the --fill plan end in set-not-null, class contract",
  async () => {
    const p = await project(5);
    try {
      writeFileSync(
        join(p.dir, "schema.ts"),
        schemaText(", prio: t.integer().default(sql`(random() * 10)::int`)"),
      );
      expect((await okm(p.dir, ["generate", "volatile"], ENV)).code).toBe(0);
      expect(headers(lastMigration(p.dir))).toEqual([
        "add-column/expand",
        "set-default/expand",
        "backfill-expand/expand",
        ...CLOSING,
      ]);
      expect((await okm(p.dir, ["migrate", "apply"], ENV)).code).toBe(0);

      writeFileSync(
        join(p.dir, "schema.ts"),
        schemaText(", prio: t.integer().default(sql`(random() * 10)::int`), rank: t.integer()"),
      );
      expect((await okm(p.dir, ["generate", "filled", "--fill", "tasks.rank=0"], ENV)).code).toBe(
        0,
      );
      expect(headers(lastMigration(p.dir))).toEqual([
        "add-column/expand",
        "backfill-contract/contract",
        "add-not-null-check/contract",
        "backfill-contract/contract",
        "validate-constraint/expand",
        "set-not-null/contract",
        "drop-not-null-check/expand",
      ]);
    } finally {
      await p.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "A5: the last batch prints its real key, the count says so far, and a second fill is skipped",
  async () => {
    const p = await project(2500);
    try {
      writeFileSync(join(p.dir, "schema.ts"), schemaText(", rank: t.integer()"));
      expect((await okm(p.dir, ["generate", "filled", "--fill", "tasks.rank=0"], ENV)).code).toBe(
        0,
      );
      const applied = await okm(p.dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(0);
      const lines = applied.stdout
        .split("\n")
        .concat(applied.stderr.split("\n"))
        .filter((line) => line.startsWith("backfill "));
      expect(lines).toEqual([
        "backfill 0002_filled step 2 batch 1 rows so far 1000 key 1000",
        "backfill 0002_filled step 2 batch 2 rows so far 2000 key 2000",
        "backfill 0002_filled step 2 batch 3 rows so far 2500 key 2500",
        "backfill 0002_filled step 4 no row to fill, so the walk is skipped",
      ]);
      const sql = openPostgres(p.url);
      try {
        const rows = await sql.unsafe(
          "select count(*)::int as n from okm_history where migration_id = '0002_filled'",
        );
        expect(rows[0]?.n).toBe(7);
        const left = await sql.unsafe("select count(*)::int as n from tasks where rank is null");
        expect(left[0]?.n).toBe(0);
      } finally {
        await sql.end();
      }
    } finally {
      await p.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "A5: a fill on an empty table prints no key, not a stale one",
  async () => {
    const p = await project(0);
    try {
      writeFileSync(join(p.dir, "schema.ts"), schemaText(", rank: t.integer()"));
      expect((await okm(p.dir, ["generate", "filled", "--fill", "tasks.rank=0"], ENV)).code).toBe(
        0,
      );
      const applied = await okm(p.dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(0);
      const text = `${applied.stdout}\n${applied.stderr}`;
      expect(text).not.toContain(" key ");
      expect(text).toContain("no row to fill, so the walk is skipped");
    } finally {
      await p.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "A6: the suggestions for a required column are constants and functions, never another column",
  async () => {
    const p = await project(3);
    try {
      writeFileSync(
        join(p.dir, "schema.ts"),
        schemaText(
          ', note: t.text().default("x"), label: t.text(), qty: t.integer(), ok: t.boolean(), seen: t.timestamptz()',
        ),
      );
      const refused = await okm(p.dir, ["generate", "required", "--json"], ENV);
      expect(refused.code).toBe(1);
      const document = JSON.parse(refused.stdout) as {
        readonly data: { readonly needs: { readonly target: string; readonly suggest: string[] } };
      };
      const needs = document.data.needs;
      expect(needs.target).toBe("tasks.label");
      expect(needs.suggest).toEqual(["''"]);
      for (const entry of needs.suggest) {
        expect(entry).not.toMatch(/^"[a-z]+"$/);
      }
    } finally {
      await p.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "A10: okm migrate verify prints each code once and indents the findings under the first",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-check-once-"));
    const branch = mkdtempSync(join(tmpdir(), "okm-check-once-b-"));
    const users = (extra: string): string =>
      `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("users", { id: t.integer().primaryKey(), name: t.text()${extra} })] });\n`;
    try {
      writeFileSync(
        join(dir, "okmodel.config.ts"),
        `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", database: ${JSON.stringify(database.url)} });\n`,
      );
      writeFileSync(join(dir, "schema.ts"), users(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      writeFileSync(join(dir, "schema.ts"), users(", locale: t.text().nullable()"));
      expect((await okm(dir, ["generate", "b_locale"], ENV)).code).toBe(0);
      for (const file of readdirSync(join(dir, "migrations"))) {
        if (!file.startsWith("0002_b_locale")) continue;
        writeFileSync(join(branch, file), readFileSync(join(dir, "migrations", file)));
        rmSync(join(dir, "migrations", file));
      }
      writeFileSync(join(dir, "schema.ts"), users(", avatar: t.text().nullable()"));
      expect((await okm(dir, ["generate", "a_avatar"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      for (const file of readdirSync(branch)) {
        writeFileSync(join(dir, "migrations", file), readFileSync(join(branch, file)));
      }
      writeFileSync(
        join(dir, "schema.ts"),
        users(", avatar: t.text().nullable(), locale: t.text().nullable()"),
      );
      const checked = await okm(dir, ["migrate", "verify"], ENV);
      expect(checked.code).toBe(1);
      const lines = checked.stderr.split("\n");
      expect(lines[0]?.startsWith("error OKM1548: 0002_a_avatar and 0002_b_locale")).toBe(true);
      const findings = lines.slice(1).filter((line) => line.startsWith("  "));
      expect(findings.length).toBeGreaterThanOrEqual(2);
      expect(findings.some((line) => line.startsWith("  OKM1547 "))).toBe(true);
      // The first code is the header. A later finding of the same code does not repeat it.
      expect(findings.some((line) => line.startsWith("  OKM1548"))).toBe(false);
      expect(lines.filter((line) => /^OKM15\d\d /.test(line))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(branch, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);
