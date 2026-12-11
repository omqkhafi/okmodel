/**
 * A column may be named `select`, `order`, `user`, or `table`.
 *
 * Every statement quotes a column, and an expression prints it with the
 * server's spelling, so the reserved-word refusal on a column name only made
 * `okm pull` leave the column out and `okm migrate baseline` fail OKM1122.
 * Each test runs a real server and reads the pulled files, not only `okm check`.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, withProject, withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const SCHEMA = `import { index, not, schema, sql, t, table } from "okmodel/pg";
import { view } from "okmodel/view";

export const members = table(
  "members",
  { id: t.identity(), user: t.text(), group: t.text().nullable() },
  { unique: { members_user_key: ["user"] } },
);

export const orders = table(
  "orders",
  {
    id: t.identity(),
    select: t.text(),
    order: t.integer(),
    table: t.integer().nullable(),
    user: t.text().references("members", { columns: ["user"] }),
    doubled: t.integer().generated((columns) => sql\`\${columns.order} * 2\`),
  },
  {
    unique: { orders_order_key: ["order"] },
    checks: { order_positive: (columns) => sql\`\${columns.order} > 0\` },
    indexes: (columns) => [index(columns.select, columns.table)],
  },
);

const picked = view("picked", { tables: [orders] }, (q) =>
  q.orders.find({ select: ["id", "select", "order"], where: { select: not(null) } }),
);

export default schema({ tables: [members, orders], views: [picked] });
`;

postgresTest(
  gate,
  "columns named select, order, user, and table pass generate, apply, check, migrate verify, pull, and check on the pulled project",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(SCHEMA, database.url);
      expect(outcome.kind, outcome.kind === "failed" ? outcome.detail : "").toBe("passed");
      if (outcome.kind !== "passed") return;
      const pulled = outcome.pulled["tables/orders.ts"] ?? "";
      for (const name of ["select", "order", "user"]) {
        expect(pulled).toMatch(new RegExp(`\\n\\s+${name}: t\\.`));
      }
      expect(pulled).toContain('.sqlName("table")');
      expect(pulled).toContain("generated(");
      expect(pulled).toContain("unique: {");
      expect(outcome.outputs["pull"]).not.toContain("reserved word");
      expect(outcome.pulled["schema.ts"]).toMatch(/view\(\s*"picked"/);
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a read, an update, and a filter on columns named select and order run against the server",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withProject(
        database.url,
        {
          "okmodel.config.ts": `import { defineConfig } from "okmodel/migrate";

export default defineConfig({ schema: "./schema.ts", database: process.env.DATABASE_URL! });
`,
          "schema.ts": SCHEMA,
        },
        async (project) => {
          for (const argv of [
            ["generate", "init"],
            ["migrate", "apply"],
          ]) {
            const ran = await project.run(argv);
            expect(ran.status, ran.out).toBe(0);
          }
          const ran = await project.script(`import { inList } from "okmodel/pg";
import { connect } from "okmodel/pg/postgresjs";
import app from "./schema.ts";

await using db = connect(process.env.DATABASE_URL!, { schema: app });
await db.connected;
await db.members.insert({ user: "ada" });
await db.orders.insert({ select: "a", order: 2, user: "ada" });
await db.orders.insert({ select: "b", order: 1, user: "ada", table: 7 });
await db.orders.update({ where: { order: 2 }, set: { select: "a2" } });
const rows = await db.orders.find({ where: { select: inList(["a2", "b"]) }, orderBy: { order: "asc" }, limit: 10 });
console.log(JSON.stringify({ rows }));
`);
          expect(ran.status, ran.out).toBe(0);
          const out = JSON.parse(ran.out.split("\n").at(-1) ?? "{}") as {
            rows: { select: string; order: number; doubled: number; table: number | null }[];
          };
          expect(out.rows.map((row) => [row.select, row.order, row.doubled, row.table])).toEqual([
            ["b", 1, 2, 7],
            ["a2", 2, 4, null],
          ]);
          const client = openPostgres(database.url);
          try {
            const view = await client.unsafe('select "select" from picked order by "order" desc');
            expect(view.map((row) => row["select"])).toEqual(["a2", "b"]);
          } finally {
            await client.end({ timeout: 5 });
          }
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
  "a v2 column named group and an index on select migrate rows that exist, and the pulled project checks ok",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withProject(
        database.url,
        {
          "okmodel.config.ts": `import { defineConfig } from "okmodel/migrate";

export default defineConfig({ schema: "./schema.ts", database: process.env.DATABASE_URL! });
`,
          "schema.ts": SCHEMA.replace("group: t.text().nullable() },", "},"),
        },
        async (project) => {
          for (const argv of [["generate", "init"], ["migrate", "apply"], ["check"]]) {
            const ran = await project.run(argv);
            expect(ran.status, ran.out).toBe(0);
          }
          const seeded = await project.script(`import { connect } from "okmodel/pg/postgresjs";
import app from "./schema.ts";

await using db = connect(process.env.DATABASE_URL!, { schema: app });
await db.connected;
await db.members.insert({ user: "ada" });
await db.orders.insert({ select: "a", order: 2, user: "ada" });
`);
          expect(seeded.status, seeded.out).toBe(0);
          // v2: a new reserved column and an index on a reserved column, with a row present.
          await project.script(`import { readFileSync, writeFileSync } from "node:fs";
const text = readFileSync("schema.ts", "utf8")
  .replace("user: t.text(), }", "user: t.text(), group: t.text().nullable() }")
  .replace("{ id: t.identity(), user: t.text() }", "{ id: t.identity(), user: t.text(), group: t.text().nullable() }")
  .replace("indexes: (columns) => [index(columns.select, columns.table)],", "indexes: (columns) => [index(columns.select, columns.table), index(columns.select).name('orders_select_idx')],");
writeFileSync("schema.ts", text);
`);
          for (const argv of [
            ["generate"],
            ["migrate", "apply"],
            ["check"],
            ["migrate", "verify"],
          ]) {
            const ran = await project.run(argv);
            expect(ran.status, `${argv.join(" ")}: ${ran.out}`).toBe(0);
          }
        },
      );
      await withPulledProject(database.url, async (pulled) => {
        expect(pulled.pull.status).toBe(0);
        expect(pulled.pull.files["tables/members.ts"]).toContain("group:");
        expect(pulled.pull.files["tables/orders.ts"]).toContain("index(columns.select),");
        const check = await pulled.run(["check"]);
        expect(check.status, check.out).toBe(0);
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);

postgresTest(
  gate,
  "pull keeps a select column, and baseline and generate agree on a database that already has it",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(`
        create table o (id integer generated by default as identity primary key, note text);
        create table orders (
          id bigint generated by default as identity primary key,
          o_id integer references o (id),
          "select" text,
          total numeric(12, 2) default 0
        );
        insert into o (note) values ('one');
        insert into orders (o_id, "select", total) values (1, 'pick', 3.5);
      `);
      await withPulledProject(database.url, async (project) => {
        expect(project.pull.status).toBe(0);
        expect(project.pull.out).not.toContain("select — table() rejects a reserved word");
        expect(project.pull.files["tables/orders.ts"]).toContain("select: t.text().nullable()");
        for (const argv of [["check"], ["generate", "init"], ["migrate", "baseline"]]) {
          const ran = await project.run(argv);
          expect(ran.status, `${argv.join(" ")}: ${ran.out}`).toBe(0);
        }
        const again = await project.run(["generate"]);
        expect(again.out).toContain("no changes");
      });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  240_000,
);
