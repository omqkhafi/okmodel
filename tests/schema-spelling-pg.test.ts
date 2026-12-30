/**
 * Schema spellings on PostgreSQL.
 *
 * Event triggers do not run on PGlite. This file uses the harness primary.
 * An older gin tail `using gin ("title" gin_trgm_ops)` plans as the same index
 * as `index(column.ops(trgm.ops.gin)).using("gin")`. A btree_gin tail that
 * stored `int4_ops` for every column is recreated.
 */

import { expect } from "bun:test";
import type { Sql } from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import "../src/dialects/pg/event/index.js";
import { extension } from "../src/dialects/pg/ext/index.js";
import { hstore } from "../src/dialects/pg/ext/hstore.js";
import { ltree } from "../src/dialects/pg/ext/ltree.js";
import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { eventTriggerType, fn, trigger } from "../src/dialects/pg/fn/index.js";
import { introspectSchema, type CatalogQuery } from "../src/dialects/pg/introspect.js";
import {
  index,
  manyThrough,
  morph,
  morphMany,
  schema,
  sql as sqlText,
  t,
  table,
} from "../src/dialects/pg/index.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import {
  createIsolatedDatabase,
  openPostgres,
  withPostgresSchema,
} from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { sealIndexExpressions } from "../src/tooling/migrate/drift.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();

function queryOf(sql: Sql): CatalogQuery {
  return {
    async query(text, params) {
      const rows = await sql.unsafe(text, params === undefined ? undefined : [...params]);
      return rows.map((row) => {
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) copy[key] = value;
        return copy;
      });
    },
  };
}

function indexSql(plan: { readonly steps: readonly { readonly sql: string }[] }): string {
  return plan.steps
    .map((step) => step.sql)
    .filter((sql) => sql.includes("index"))
    .join("\n");
}

postgresTest(gate, "an event trigger is created and fires on sql_drop", async () => {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    const seen = table("seen", { tag: t.text() });
    const gone = table("gone", { id: t.integer().primaryKey() });
    const note = fn("note_drop", {
      returns: eventTriggerType,
      language: "plpgsql",
      body: sqlText`begin insert into seen (tag) values ('dropped'); end`,
      dependsOn: [seen],
    });
    const app = schema({
      tables: [seen, gone],
      functions: [note],
      triggers: [
        trigger("no_drops", {
          kind: "event",
          event: "sql_drop",
          tags: ["DROP TABLE"],
          calls: note,
        }),
      ],
    });
    for (const step of planMigration({ before: catalog([]), after: app.catalog, name: "evt" })
      .steps) {
      await sql.unsafe(step.sql);
    }
    await sql.unsafe("drop table gone");
    const rows = await sql<{ tag: string }[]>`select tag from seen`;
    expect(rows.map((row) => row.tag)).toEqual(["dropped"]);
  } finally {
    await sql.unsafe("drop event trigger if exists no_drops");
    await sql.end({ timeout: 5 });
    await database.close();
  }
});

postgresTest(gate, "an old gin_trgm_ops tail plans as no index change", async () => {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    await sql.unsafe("create extension pg_trgm");
    await sql.unsafe("create table notes (title text not null)");
    await sql.unsafe("create index notes_title_idx on notes using gin (title gin_trgm_ops)");
    const live = await introspectSchema(queryOf(sql), "public", "public");
    const trgm = pgTrgm();
    const app = schema({
      extensions: [trgm],
      tables: [
        table(
          "notes",
          { title: t.text() },
          { indexes: (column) => [index(column.title.ops(trgm.ops.gin)).using("gin")] },
        ),
      ],
    });
    const plan = planMigration({ before: live, after: app.catalog, name: "keep" });
    expect(indexSql(plan)).toBe("");
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
});

postgresTest(gate, "a live btree_gin index omits the default operator class", async () => {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    await sql.unsafe("create extension btree_gin");
    await sql.unsafe("create table nums (n integer not null)");
    await sql.unsafe("create index nums_n_idx on nums using gin (n int4_ops)");
    const live = await introspectSchema(queryOf(sql), "public", "public");
    const app = schema({
      extensions: [extension("btree_gin")],
      tables: [
        table("nums", { n: t.integer() }, { indexes: (column) => [index(column.n).using("gin")] }),
      ],
    });
    const plan = planMigration({ before: live, after: app.catalog, name: "recreate" });
    expect(indexSql(plan)).toBe("");
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
});

postgresTest(gate, "extension indexes round-trip with an empty plan", async () => {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    const trgm = pgTrgm();
    const store = hstore();
    const tree = ltree();
    const docs = table(
      "docs",
      {
        title: t.text(),
        body: t.text(),
        n: t.integer(),
        m: t.integer(),
        attrs: t.custom<string>({
          sqlType: "hstore",
          encode: (value) => value,
          decode: (wire) => (typeof wire === "string" ? wire : ""),
          extension: "hstore",
        }),
        path: t.ltree(),
      },
      {
        indexes: (column) => [
          index(column.title.ops(trgm.ops.gin)).using("gin"),
          index(column.body.ops(trgm.ops.gist)).using("gist"),
          index(column.n).using("gin"),
          index(column.m).using("gist"),
          index(column.attrs.ops(store.ops.gin)).using("gin"),
          index(column.path.ops(tree.ops.gist)).using("gist"),
        ],
      },
    );
    const app = schema({
      tables: [docs],
      extensions: [trgm, store, tree, extension("btree_gin"), extension("btree_gist")],
    });
    for (const step of planMigration({ before: catalog([]), after: app.catalog, name: "idx" })
      .steps) {
      await sql.unsafe(step.sql);
    }
    const live = await introspectSchema(queryOf(sql), "public", "public");
    const sealed = await sealIndexExpressions(queryOf(sql), app.catalog);
    const again = planMigration({ before: live, after: sealed, name: "again" });
    expect(indexSql(again)).toBe("");
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
});

postgresTest(gate, "manyThrough and morph read with the new shapes", async () => {
  const teams = table("teams", { id: t.identity(), name: t.text() });
  const memberships = table("memberships", {
    id: t.identity(),
    authorId: t.bigint().references("authors"),
    teamId: t.bigint().references("teams"),
  });
  const authors = table(
    "authors",
    { id: t.identity(), name: t.text() },
    {
      relations: {
        teams: manyThrough("teams", "memberships", { owner: "authorId", target: "teamId" }),
      },
    },
  );
  const tasks = table(
    "tasks",
    { id: t.identity(), title: t.text() },
    { relations: { comments: morphMany("comments", "commentable") } },
  );
  const comments = table(
    "comments",
    {
      id: t.identity(),
      body: t.text(),
      commentableType: t.text(),
      commentableId: t.bigint(),
    },
    { relations: { commentable: morph(["tasks"]) } },
  );
  const app = schema({ tables: [authors, teams, memberships, tasks, comments] });
  await withPostgresSchema(async (sql, schemaName) => {
    for (const statement of renderCatalog(app.catalog, schemaName)) await sql.unsafe(statement);
    const db = connect(primaryUrl(), { schema: app, searchPath: schemaName, max: 1 });
    try {
      await db.connected;
      const ada = await db.authors.insert({ name: "Ada" });
      const editors = await db.teams.insert({ name: "Editors" });
      await db.memberships.insert({ authorId: ada.id, teamId: editors.id });
      const found = await db.authors.find({
        limit: 5,
        orderBy: { id: "asc" },
        include: { teams: { limit: 5 } },
      });
      expect(found.map((row) => row.teams.map((team) => team.name).join(","))).toEqual(["Editors"]);
      const task = await db.tasks.insert({ title: "Ship" });
      await db.comments.insert({
        body: "ok",
        commentableType: "tasks",
        commentableId: task.id,
      });
      const rows = await db.tasks.find({
        limit: 5,
        orderBy: { id: "asc" },
        include: { comments: { limit: 5 } },
      });
      expect(rows[0]?.comments.map((comment) => comment.body)).toEqual(["ok"]);
    } finally {
      await db.close();
    }
  });
});
