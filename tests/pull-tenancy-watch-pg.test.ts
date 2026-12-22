/**
 * `okm pull` writes `tenancy` back, from the record `apply`, `push`, `baseline`, and `resolve`
 * keep in `okm_meta`. Each closed loop compares the `catalogHash` of the written schema with the
 * pulled one. The tables are listed out of name order, so the hash may not depend on the order.
 */

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import {
  closedLoop,
  linkPackage,
  withPulledProject,
  seedRows,
  withProject,
  type Project,
} from "./closed-loop.js";
import { openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();

/** `catalogHash` of the schema a module exports by default. */
function hashOf(files: Readonly<Record<string, string>>): string {
  const home = mkdtempSync(join(tmpdir(), "okm-hash-"));
  try {
    linkPackage(home);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), text);
    }
    const entry = Object.keys(files).find((path) =>
      files[path]?.includes("export default schema("),
    );
    writeFileSync(
      join(home, "hash.ts"),
      `import { catalogHash } from ${JSON.stringify(join(import.meta.dir, "../src/contracts/catalog/document.js"))};
import app from "./${entry ?? "schema.ts"}";
console.log(catalogHash(app.catalog));
`,
    );
    const ran = spawnSync("bun", ["hash.ts"], { cwd: home, encoding: "utf8" });
    if (ran.status !== 0) throw new Error(ran.stderr);
    return ran.stdout.trim();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The closed loop, the same hash on both sides, and every pulled file as one text. */
async function roundTrip(program: string, pullArgs?: readonly string[]): Promise<string> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(
      program,
      database.url,
      pullArgs === undefined ? {} : { pullArgs },
    );
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    const text = Object.values(outcome.pulled).join("\n");
    const pulled = Object.fromEntries(
      Object.entries(outcome.pulled).filter(([path]) => path.endsWith(".ts")),
    );
    delete pulled["okmodel.config.ts"];
    expect(hashOf(pulled)).toBe(hashOf({ "schema.ts": program }));
    return text;
  } finally {
    await database.close();
  }
}

const COLUMN = `import { index, one, schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global, via } from "okmodel/tenancy";

const plans = table("plans", { id: t.integer().primaryKey() }, { tenancy: global("shared") });
const organizations = table(
  "organizations",
  {
    id: t.integer().primaryKey(),
    slug: t.text().unique(),
    code: t.text().unique({ global: "one code across tenants" }),
    planId: t.integer().references("plans"),
  },
  { watch: watch() },
);
const projects = table(
  "projects",
  {
    id: t.integer().primaryKey(),
    organizationId: t.integer().references("organizations", { onDelete: "cascade" }),
    name: t.text(),
  },
  {
    tenancy: via("organization"),
    relations: { organization: one("organizations", "organizationId") },
    watch: watch({ feed: { keep: "7d" } }),
  },
);
const tasks = table(
  "tasks",
  { id: t.integer().primaryKey(), projectId: t.integer().references("projects", { onDelete: "cascade" }) },
  {
    tenancy: via("project.organization"),
    relations: { project: one("projects", "projectId") },
    watch: watch(),
  },
);
const notes = table(
  "notes",
  { id: t.integer().primaryKey(), body: t.text(), author: t.text() },
  {
    indexes: (columns) => [
      index(columns.author),
      index(columns.body).global("searched across tenants"),
    ],
    watch: watch({ notify: false, feed: { keep: "1d" } }),
  },
);
const audit = table("audit", { id: t.integer().primaryKey(), line: t.text() });
const comments = table(
  "comments",
  { id: t.integer().primaryKey(), projectId: t.integer().references("projects") },
  { tenancy: via("project.organization"), relations: { project: one("projects", "projectId") } },
);

export default schema({
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  tables: [tasks, projects, plans, organizations, notes, comments, audit],
});
`;

const COMPOSITE = `import { one, schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { compositeTenancy, via } from "okmodel/tenancy";

const boards = table(
  "boards",
  { id: t.integer().primaryKey(), slug: t.text().unique() },
  { watch: watch({ feed: { keep: "7d" } }) },
);
const cards = table(
  "cards",
  { id: t.integer().primaryKey(), boardId: t.integer().references("boards", { onDelete: "cascade" }) },
  {
    tenancy: via("board"),
    relations: { board: one("boards", "boardId") },
    watch: watch({ feed: { keep: "7d" } }),
  },
);
const labels = table("labels", { id: t.integer().primaryKey(), name: t.text() });

export default schema({
  tenancy: compositeTenancy({ key: ["orgId", "region"], type: "uuid" }),
  tables: [labels, cards, boards],
});
`;

const PLAIN = `import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";

const notes = table(
  "notes",
  { id: t.integer().primaryKey(), tenant_id: t.text() },
  { watch: watch({ feed: { keep: "7d" } }) },
);

export default schema({ tables: [notes] });
`;

postgresTest(
  gate,
  "pull writes columnTenancy, global(), and one and two step via() paths with the same catalogHash",
  async () => {
    const text = await roundTrip(COLUMN);
    expect(text).toContain(`tenancy: columnTenancy({ key: "tenantId", type: "text" })`);
    expect(text).toContain(`tenancy: via("organization")`);
    expect(text.split(`tenancy: via("project.organization")`).length - 1).toBe(2);
    expect(text).toContain(`organization: one("organizations", "organizationId")`);
    expect(text).toContain(`tenancy: global("shared")`);
    expect(text).not.toMatch(/\btenantId: t\./);
  },
  240_000,
);

postgresTest(
  gate,
  "pull with --casing snake writes the tenant key as the field name",
  async () => {
    const program = COLUMN.replace("tables: [tasks,", `casing: "snake",\n  tables: [tasks,`);
    const text = await roundTrip(program, ["--casing", "snake"]);
    expect(text).toContain(`tenancy: columnTenancy({ key: "tenantId", type: "text" })`);
    expect(text).toContain(`organization: one("organizations", "organizationId")`);
  },
  240_000,
);

postgresTest(
  gate,
  "pull writes compositeTenancy with its key order and the same catalogHash",
  async () => {
    const text = await roundTrip(COMPOSITE);
    expect(text).toContain(`tenancy: compositeTenancy({ key: ["orgId", "region"], type: "uuid" })`);
    expect(text).toContain(`tenancy: via("board")`);
  },
  240_000,
);

postgresTest(
  gate,
  "pull writes no tenancy for tables that have none",
  async () => {
    const text = await roundTrip(PLAIN);
    expect(text).not.toContain("tenancy");
    expect(text).toContain("tenant_id: t.text()");
  },
  240_000,
);

test("catalogHash is the same for any table order, with watch.feed", () => {
  const listed = "tables: [tasks, projects, plans, organizations, notes, comments, audit],";
  const reversed = "tables: [audit, comments, notes, organizations, plans, projects, tasks],";
  expect(COLUMN).toContain(listed);
  expect(hashOf({ "schema.ts": COLUMN.replace(listed, reversed) })).toBe(
    hashOf({ "schema.ts": COLUMN }),
  );
});

const UNWATCHED = `import { one, schema, table, t } from "okmodel/pg";
import { columnTenancy, global, via } from "okmodel/tenancy";

const rates = table("rates", { id: t.integer().primaryKey() }, { tenancy: global("one price list") });
const accounts = table("accounts", { id: t.integer().primaryKey(), name: t.text() });
const entries = table(
  "entries",
  { id: t.integer().primaryKey(), accountId: t.integer().references("accounts") },
  { tenancy: via("account"), relations: { account: one("accounts", "accountId") } },
);

export default schema({
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [rates, entries, accounts],
});
`;

postgresTest(
  gate,
  "pull writes the tenancy of a schema that watches nothing",
  async () => {
    const text = await roundTrip(UNWATCHED);
    expect(text).toContain(`tenancy: columnTenancy({ key: "tenantId", type: "uuid" })`);
    expect(text).toContain(`tenancy: global("one price list")`);
    expect(text).toContain(`tenancy: via("account")`);
  },
  240_000,
);

// A pulled view is the server's text, so its hash differs and only `check` is compared.
const VIEWS = `import { view } from "okmodel/view";
${UNWATCHED.replace(
  "export default schema({",
  `const names = view("account_names", { tables: [accounts] }, (q) =>
  q.accounts.find({ select: ["id", "name", "tenantId"] }),
);
const totals = view("account_totals", { tables: [accounts], tenancy: global("a count") }, (q) =>
  q.accounts.aggregate({ select: { n: { count: true } } }),
);
const all = view("account_all", { tables: [accounts], tenancy: global("support reads all") }, (q) =>
  q.accounts.find({ select: ["id", "tenantId"] }),
);

export default schema({
  views: [names, totals, all],`,
)}`;

postgresTest(
  gate,
  "a pulled view keeps its own global() reason, and check passes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(VIEWS, database.url);
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const schemaFile = outcome.pulled["schema.ts"] ?? "";
      expect(schemaFile).toContain("columnTenancy, global }");
      expect(schemaFile).toContain(`tenancy: global("a count")`);
      expect(schemaFile).toContain(`tenancy: global("support reads all")`);
      expect(schemaFile).not.toContain("pulled: the view");
    } finally {
      await database.close();
    }
  },
  240_000,
);

const CONFIG = `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  migrations: "./migrations",
  database: process.env.DATABASE_URL!,
});
`;

async function ok(project: Project, ...argv: string[]): Promise<string> {
  const ran = await project.run(argv);
  if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

/** Runs statements on `url`, and returns the stored tenancy record, when there is one. */
async function recorded(url: string, ...statements: string[]): Promise<string | undefined> {
  const sql = openPostgres(url);
  try {
    for (const statement of statements) await sql.unsafe(statement);
    const rows = await sql<
      { value: string }[]
    >`select catalog_hash as value from okm_meta where id = 'tenancy'`;
    return rows[0]?.value;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const FORGET = "delete from okm_meta where id = 'tenancy'";

postgresTest(
  gate,
  "a database with no record is pulled without tenancy, check says so, and apply adds it",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withProject(
        database.url,
        { "schema.ts": UNWATCHED, "okmodel.config.ts": CONFIG },
        async (project) => {
          await ok(project, "generate", "init");
          await ok(project, "migrate", "apply");
          const written = await recorded(database.url);
          expect(written).toContain('"factory":"columnTenancy"');
          await recorded(database.url, FORGET);

          const bare = await ok(project, "pull", "--out", "old");
          expect(bare.split("no tenancy record").length - 1).toBe(1);
          expect(bare).toMatch(/without tenancy: .*accounts.*entries.*rates/);
          expect(project.files()["old/schema.ts"]).not.toContain("tenancy");
          expect(await ok(project, "check")).toContain("tenancy record in okm_meta is missing");

          await ok(project, "migrate", "apply");
          expect(await recorded(database.url)).toBe(written);
          expect(await ok(project, "check")).not.toContain("tenancy record");
          const full = await ok(project, "pull", "--out", "new");
          expect(full).not.toContain("no tenancy record");
          expect(project.files()["new/schema.ts"]).toContain("columnTenancy(");
        },
      );
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "push, baseline, and resolve write the record",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withProject(
        database.url,
        { "schema.ts": UNWATCHED, "okmodel.config.ts": CONFIG },
        async (project) => {
          await ok(project, "push");
          const pushed = await recorded(database.url);
          expect(pushed).toContain('"reason":"one price list"');
          await recorded(database.url, FORGET);
          await ok(project, "push");
          expect(await recorded(database.url)).toBe(pushed);

          await ok(project, "generate", "init");
          await recorded(
            database.url,
            FORGET,
            "drop table okm_meta, okm_history, okm_backfill, okm_steps",
          ).catch(() => undefined);
          await ok(project, "migrate", "baseline");
          expect(await recorded(database.url)).toBe(pushed);

          writeFileSync(
            join(project.dir, "schema.ts"),
            UNWATCHED.replace("name: t.text() }", "name: t.text(), note: t.text().nullable() }"),
          );
          await ok(project, "generate", "note");
          await recorded(database.url, FORGET, "alter table accounts add column note text");
          await ok(project, "migrate", "resolve", "0002_note:0", "applied");
          expect(await recorded(database.url)).toBe(pushed);
        },
      );
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a role that cannot select okm_meta gets an OKM1825 notice naming the grant",
  async () => {
    const database = await createIsolatedDatabase();
    const role = `okm_puller_${String(process.pid)}`;
    try {
      await withProject(
        database.url,
        { "schema.ts": UNWATCHED, "okmodel.config.ts": CONFIG },
        async (project) => {
          await ok(project, "push");
          await seedRows(database.url, [
            `create role ${role} login password 'okm'`,
            `grant usage on schema public to ${role}`,
            `grant select on accounts, entries, rates to ${role}`,
          ]);
        },
      );
      const url = new URL(database.url);
      url.username = role;
      url.password = "okm";
      const pulled = await withPulledProject(url.href, (project) => Promise.resolve(project.pull));
      expect(pulled.status).toBe(0);
      expect(pulled.out).toContain("OKM1825");
      expect(pulled.out).toContain(`GRANT SELECT ON "public"."okm_meta" TO "${role}"`);
      expect(pulled.out).not.toContain("permission denied");
    } finally {
      await seedRows(database.url, [`drop owned by ${role}`, `drop role ${role}`]).catch(
        () => undefined,
      );
      await database.close();
    }
  },
  240_000,
);
