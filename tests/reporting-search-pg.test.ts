/**
 * The reporting role and generated columns, through the CLI on real Postgres.
 *
 * A generated `tsvector` is hidden by default. The role gets it when it holds every column the
 * expression reads, so search works on the read-only client, and does not get it otherwise: the
 * words of a column can be read from its vector. A generated column the plan drops and adds
 * loses its grants in PostgreSQL, so the same plan grants it again.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { runOkm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const PASSWORD = "reportingpw";

type Roles = { mig: string; app: string; report: string; reader: string };

type Project = {
  readonly dir: string;
  readonly url: string;
  readonly roles: Roles;
  /** Writes the schema, generates a migration, applies it, and returns its SQL. */
  readonly ship: (name: string, tables: string, ...flags: string[]) => Promise<string>;
  /** `check` and `migrate verify` exit 0. Returns what `check` printed. */
  readonly clean: () => Promise<string>;
  /** Whether `role` may select `table.column`. */
  readonly reads: (role: string, table: string, column: string) => Promise<boolean>;
};

function schemaText(tables: string): string {
  return `import { schema, sql, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};
${tables}
`;
}

async function okm(dir: string, args: readonly string[]): Promise<string> {
  const ran = await runOkm(dir, args);
  expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).toBe(0);
  return ran.out;
}

async function withProject(body: (project: Project) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const roles = { mig: `mig_${id}`, app: `app_${id}`, report: `rep_${id}`, reader: `rdr_${id}` };
  const dir = mkdtempSync(join(tmpdir(), "okm-reporting-search-"));
  const admin = openPostgres(database.url);
  try {
    for (const role of Object.values(roles)) {
      await admin.unsafe(`create role ${role} login password '${PASSWORD}'`);
    }
    await admin.unsafe(`alter schema public owner to ${roles.mig}`);
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)}, roles: { migration: { name: "${roles.mig}" }, app: { name: "${roles.app}" }, reporting: { name: "${roles.report}" }, reader: { name: "${roles.reader}" } } });
`,
    );
    mkdirSync(join(dir, "migrations"));
    let first = true;
    await body({
      dir,
      url: database.url,
      roles,
      async ship(name, tables, ...flags) {
        writeFileSync(join(dir, "schema.ts"), schemaText(tables));
        await okm(dir, ["generate", first ? "init" : name, ...flags]);
        first = false;
        const file = readdirSync(join(dir, "migrations"))
          .filter((entry) => entry.endsWith(".sql"))
          .sort()
          .at(-1)!;
        const text = readFileSync(join(dir, "migrations", file), "utf8");
        await okm(dir, ["migrate", "apply"]);
        return text;
      },
      async clean() {
        const checked = await okm(dir, ["check"]);
        await okm(dir, ["migrate", "verify"]);
        return checked;
      },
      async reads(role, table, column) {
        const [row] =
          await admin`select has_column_privilege(${role}, ${table}, ${column}, 'select') as ok`;
        return row?.ok === true;
      },
    });
  } finally {
    await admin.end({ timeout: 5 });
    rmSync(dir, { recursive: true, force: true });
    await database.close();
    const owner = openPostgres();
    try {
      for (const role of Object.values(roles)) await owner.unsafe(`drop role if exists ${role}`);
    } finally {
      await owner.end({ timeout: 5 });
    }
  }
}

/** The `server_version_num` of the server at `url`. */
async function serverVersion(url: string): Promise<number> {
  const admin = openPostgres(url);
  try {
    const [row] = await admin`select current_setting('server_version_num')::int as version`;
    return Number(row?.version);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** The statements of a migration, without its comment headers. */
function statements(text: string): string[] {
  return text.split("\n").filter((line) => line !== "" && !line.startsWith("--"));
}

const SEARCH = `const docs = table("docs", {
  id: t.integer().primaryKey(),
  title: t.text(),
  tsv: t.tsvector().nullable().generated((c) => sql\`to_tsvector('english', \${c.title})\`),
});
const notes = table("notes", {
  id: t.integer().primaryKey(),
  title: t.text(),
  secret: t.text().hidden(),
  tsv: t.tsvector().nullable().generated((c) => sql\`to_tsvector('english', \${c.title} || ' ' || \${c.secret})\`),
});
export default schema({ tables: [docs, notes] });`;

postgresTest(
  gate,
  "search on the read-only client returns what the app client returns, and a vector over a hidden column stays closed",
  async () => {
    await withProject(async ({ dir, url, roles, ship, clean, reads }) => {
      await ship("init", SEARCH);
      const admin = openPostgres(url);
      try {
        await admin`insert into docs (id, title) values (1, 'hello world'), (2, 'goodbye'), (3, 'hello again')`;
      } finally {
        await admin.end({ timeout: 5 });
      }
      const { default: built } = (await import(join(dir, "schema.ts"))) as { default: any };
      const as = (role: string): string => {
        const next = new URL(url);
        next.username = role;
        next.password = PASSWORD;
        return next.href;
      };
      const session = sessionSettings({ principal: { name: "app.principal", type: "text" } });
      const attach = connect as unknown as (url: string, options: object) => any;
      const app = attach(as(roles.app), { schema: built, session });
      const inspect = attach(as(roles.report), { schema: built, session, readOnly: true });
      try {
        const found = async (db: any) =>
          (await db.docs.find({ search: "hello", limit: 10 })).map((row: any) => row.id).sort();
        expect(await found(app)).toEqual([1, 3]);
        expect(await found(inspect)).toEqual([1, 3]);
        expect(await inspect.docs.count({ search: "hello" })).toBe(2);
      } finally {
        await inspect.close();
        await app.close();
      }
      const checked = await clean();
      expect(checked).toContain("OKM2134");
      expect(checked).toContain(
        `${roles.report} cannot search notes.tsv: it reads secret, which is .hidden().`,
      );
      expect(checked).not.toContain("docs.tsv");
      expect(await reads(roles.report, "docs", "tsv")).toBe(true);
      expect(await reads(roles.report, "notes", "title")).toBe(true);
      expect(await reads(roles.report, "notes", "tsv")).toBe(false);
      expect(await reads(roles.report, "notes", "secret")).toBe(false);
    });
  },
  180_000,
);

function changing(label: string, title: "A" | "B", body: "A" | "B"): string {
  return `const people = table("people", {
  id: t.integer().primaryKey(),
  name: t.text(),
  secret: t.text().nullable().hidden(),
  label: t.text().nullable().generated((c) => sql\`${label}(\${c.name})\`),
});
const staff = table("staff", {
  id: t.integer().primaryKey(),
  name: t.text(),
  label: t.text().nullable().generated((c) => sql\`${label}(\${c.name})\`),
}, { grants: {
  app: { select: ["id", "name", "label"], update: ["name", "label"], references: ["label"] },
  reader: { select: ["id", "label"] },
  reporting: { select: ["id", "label"] },
} });
const docs = table("docs", {
  id: t.integer().primaryKey(),
  title: t.text(),
  body: t.text(),
  tsv: t.tsvector().nullable().generated((c) => sql\`setweight(to_tsvector('english', \${c.title}), '${title}') || setweight(to_tsvector('english', coalesce(\${c.body}, '')), '${body}')\`),
});
export default schema({ tables: [people, staff, docs] });`;
}

postgresTest(
  gate,
  "a generated column that changes keeps its column grants, for every role and privilege",
  async () => {
    await withProject(async ({ url, roles, ship, clean, reads }) => {
      await ship("init", changing("lower", "A", "B"));
      await clean();
      // From 17 on the expression is set in place. 15 and 16 drop the column and add it again.
      const inPlace = (await serverVersion(url)) >= 170_000;
      const migration = await ship(
        "change",
        changing("upper", "B", "A"),
        ...(inPlace ? [] : ["--ack", "OKM1512=the columns are generated"]),
      );
      await clean();
      expect(migration.includes("set expression")).toBe(inPlace);
      // A column set in place keeps its grants. A recreated one gets only what it lost back: no
      // revoke, and no wider list.
      const granted = statements(migration).filter((item) => /^(grant|revoke)/.test(item));
      expect(granted.length === 0, migration).toBe(inPlace);
      for (const line of granted) {
        expect(line).toMatch(/^grant \w+ \("(label|tsv)"\) on /);
      }
      for (const table of ["people", "staff"]) {
        expect(await reads(roles.report, table, "label")).toBe(true);
      }
      expect(await reads(roles.report, "docs", "tsv")).toBe(true);
      expect(await reads(roles.reader, "staff", "label")).toBe(true);
      expect(await reads(roles.reader, "staff", "name")).toBe(false);
      expect(await reads(roles.report, "people", "secret")).toBe(false);
      const admin = openPostgres(url);
      try {
        for (const privilege of ["select", "update", "references"]) {
          const [row] =
            await admin`select has_column_privilege(${roles.app}, 'staff', 'label', ${privilege}) as ok`;
          expect(row?.ok, privilege).toBe(true);
        }
      } finally {
        await admin.end({ timeout: 5 });
      }
    });
  },
  180_000,
);

/**
 * `.hidden({ filterable: true })` written by the author keeps the vector ungranted, and builds
 * the catalog and the database that the default did before the reporting role could search.
 */
function upgrading(mark: string): string {
  return `const docs = table("docs", {
  id: t.integer().primaryKey(),
  title: t.text(),
  tsv: t.tsvector().nullable()${mark}.generated((c) => sql\`to_tsvector('english', \${c.title})\`),
});
export default schema({ tables: [docs] });`;
}

postgresTest(
  gate,
  "an existing database gets one grant in its next migration",
  async () => {
    await withProject(async ({ roles, ship, clean, reads }) => {
      await ship("init", upgrading(".hidden({ filterable: true })"));
      await clean();
      expect(await reads(roles.report, "docs", "tsv")).toBe(false);
      const migration = await ship("search", upgrading(""));
      expect(statements(migration)).toEqual([
        `grant select ("tsv") on table "public"."docs" to "${roles.report}";`,
      ]);
      expect(await clean()).not.toContain("OKM2134");
      expect(await reads(roles.report, "docs", "tsv")).toBe(true);
    });
  },
  180_000,
);
