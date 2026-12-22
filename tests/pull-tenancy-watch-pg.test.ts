/**
 * `okm pull` writes `tenancy` back, from what the watch triggers hold.
 *
 * Column tenancy writes no policy and no metadata, so pull reads the tenant key and the `via()`
 * paths from the SQL of the watch functions. Each test is the closed loop, then compares the
 * `catalogHash` of the written schema with the pulled one.
 */

import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { closedLoop, linkPackage } from "./closed-loop.js";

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

// `tables` is in name order, as pull writes it: the feed tables take their provenance, which
// the hash covers, from the first fed table listed.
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
const comments = table(
  "comments",
  { id: t.integer().primaryKey(), projectId: t.integer().references("projects") },
  { tenancy: via("project.organization"), relations: { project: one("projects", "projectId") } },
);

export default schema({
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  tables: [comments, notes, organizations, plans, projects, tasks],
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
  tables: [boards, cards, labels],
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
    expect(text).toContain("tenancy: global(");
    expect(text).not.toMatch(/\btenantId: t\./);
  },
  240_000,
);

postgresTest(
  gate,
  "pull with --casing snake writes the tenant key as the field name",
  async () => {
    const program = COLUMN.replace("tables: [comments,", `casing: "snake",\n  tables: [comments,`);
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
