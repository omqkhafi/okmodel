/**
 * Introspection agrees with what apply wrote, on a real Postgres.
 *
 * Every case is the closed loop: `generate init`, `migrate apply`, `check`,
 * `migrate verify`, then `pull` into an empty directory and `check` on that
 * project. The text compared is text Postgres printed, never text the
 * generator wrote itself.
 */

import { expect, test } from "bun:test";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { OkmError } from "../src/contracts/error.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import {
  fragment,
  ident,
  raw,
  schema,
  sql as sqlText,
  table,
  t,
} from "../src/dialects/pg/index.js";
import { attachRoles } from "../src/dialects/pg/role/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { introspectSchema, splitTypeName } from "../src/dialects/pg/introspect.js";
import { catalogQuery, managedRoleOptions, sealAuthored } from "../src/tooling/migrate/drift.js";
import { guardExclusion } from "../src/tooling/migrate/exclusion-probe.js";
import { ensurePgvector } from "../packages/harness/src/pgvector-install.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, type LoopOptions, type LoopOutcome } from "./closed-loop.js";

const gate = await loadPostgresGate();
const root = join(import.meta.dir, "..");

/** The loop on an empty database. A failure prints the step and what the CLI said. */
async function loop(
  source: string,
  options: LoopOptions = {},
  base?: string,
): Promise<Extract<LoopOutcome, { kind: "passed" }>> {
  const database = await createIsolatedDatabase(base);
  try {
    const outcome = await closedLoop(source, database.url, options);
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    return outcome;
  } finally {
    await database.close();
  }
}

/** The refusal the loop stops at before anything is applied. */
async function refusal(
  source: string,
  code: string,
): Promise<Extract<LoopOutcome, { kind: "refused" }>> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(source, database.url, {
      documented: (found) => found === code,
    });
    if (outcome.kind !== "refused") throw new Error(JSON.stringify(outcome, null, 2));
    return outcome;
  } finally {
    await database.close();
  }
}

async function ensureRole(name: string): Promise<void> {
  const sql = openPostgres();
  try {
    await sql.unsafe(
      `do $$ begin if not exists (select 1 from pg_roles where rolname = '${name}') then create role ${name}; end if; end $$`,
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const SPANS = `import { schema, table, t } from "okmodel/pg";
import { range } from "okmodel/expr";

const spans = table(
  "spans",
  { id: t.integer().primaryKey(), resourceId: t.integer(), startsAt: t.timestamptz(), endsAt: t.timestamptz() },
  { exclusions: (c) => ({ one: { on: [[c.resourceId, "eq"], [range(c.startsAt, c.endsAt), "overlaps"]] } }) },
);

export default schema({ tables: [spans] });
`;

postgresTest(
  gate,
  "an exclusion with range() passes check, migrate verify, and pull after apply",
  async () => {
    const done = await loop(SPANS);
    expect(done.outputs["check"]).toContain("ok");
  },
  120_000,
);

postgresTest(
  gate,
  "an exclusion with range() and snake casing passes the closed loop",
  async () => {
    await loop(
      SPANS.replace("schema({ tables: [spans] })", 'schema({ casing: "snake", tables: [spans] })'),
    );
  },
  120_000,
);

postgresTest(
  gate,
  "an exclusion element and where with parentheses, commas, and quotes read from pg_get_constraintdef",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe("create extension if not exists btree_gist");
      await sql.unsafe(`create table qa_scan (
        id int primary key,
        "a(b" int4range,
        "c,d" int4range,
        "e""f" text
      )`);
      await sql.unsafe(`alter table qa_scan add constraint qa_scan_x exclude using gist (
        "a(b" with &&,
        int4range(lower("c,d"), upper("c,d"), '[)') with &&,
        (("e""f" || 'x,(y')) with =
      ) where ("e""f" <> '''(' and "e""f" <> ')')`);
      const live = await introspectSchema(
        catalogQuery(sql as Parameters<typeof catalogQuery>[0]),
        "public",
        "public",
        {},
      );
      const made = live.objects.find(
        (object) =>
          object.kind === "constraint" && object.definition.constraintKind === "exclusion",
      );
      if (made === undefined || made.kind !== "constraint") throw new Error("no exclusion read");
      const elements = made.definition.exclusion ?? [];
      expect(elements).toHaveLength(3);
      expect(elements[0]).toEqual({ column: "a(b", operator: "overlaps" });
      expect(elements[1]?.expression).toContain("'[)'");
      expect(elements[1]?.operator).toBe("overlaps");
      expect(elements[2]?.expression).toContain("'x,(y'");
      expect(elements[2]?.operator).toBe("eq");
      expect(made.definition.columns).toEqual(["a(b"]);
      expect(made.definition.expression).toContain("')'");
      expect(made.definition.expression).toContain("'''('");
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "the overlap probe reads a range() element and refuses rows that already overlap",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(`create extension if not exists btree_gist`);
      await sql.unsafe(
        `create table "spans" ("id" int, "resourceId" int, "startsAt" timestamptz, "endsAt" timestamptz)`,
      );
      await sql.unsafe(`insert into spans values
        (1, 1, '2026-01-01', '2026-01-10'), (2, 1, '2026-01-05', '2026-01-20')`);
      const add = `alter table "public"."spans" add constraint "spans_one_excl" exclude using gist ("resourceId" with =, tstzrange("startsAt", "endsAt", '[)') with &&)`;
      const connection = {
        execute: async (text: string, params?: readonly (string | null)[]) => {
          const rows = await sql.unsafe(text, params === undefined ? undefined : [...params]);
          return {
            rows: [...rows].map((row) => Object.values(row as Record<string, unknown>).map(String)),
            count: rows.length,
            notices: [],
          };
        },
        batch: () => Promise.resolve([]),
        release: () => Promise.resolve(),
      };
      const error = await guardExclusion(connection as never, add).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(OkmError);
      expect((error as OkmError).code).toBe("OKM1922");
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a citext column and its check pass the closed loop",
  async () => {
    await loop(`import { schema, sql, table, t } from "okmodel/pg";
import { extension } from "okmodel/ext";

const ci = extension("citext");
const users = table(
  "users",
  { id: t.identity(), email: t.citext().unique() },
  { checks: { has_at: (c) => sql\`\${c.email} like '%@%'\` } },
);

export default schema({ tables: [users], extensions: [ci] });
`);
  },
  120_000,
);

test("the extension type name is read without its modifier, array suffix, quotes, or schema", () => {
  expect(splitTypeName("vector(3)").name).toBe("vector");
  expect(splitTypeName("halfvec(3)").name).toBe("halfvec");
  expect(splitTypeName("sparsevec(5)").name).toBe("sparsevec");
  expect(splitTypeName("vector(3)[]")).toEqual({ name: "vector", modifier: "(3)", tail: "[]" });
  expect(splitTypeName('"public"."vector"(3)').name).toBe("vector");
  expect(splitTypeName('"my ""odd"" type"(2)').name).toBe('my "odd" type');
  expect(splitTypeName("public.citext")).toEqual({ name: "citext", modifier: "", tail: "" });
  expect(splitTypeName("citext").name).toBe("citext");
});

const vector = await ensurePgvector();

const VECTOR = `import { schema, table, t } from "okmodel/pg";
import { pgvector } from "okmodel/pg/pgvector";

const vec = pgvector();
const docs = table(
  "docs",
  { id: t.id(), body: t.text(), embedding: vec.vector(3), half: vec.halfvec(3).nullable() },
  {
    indexes: (c) => [
      vec.hnsw(c.embedding, { metric: "cosine" }),
      vec.ivfflat(c.half, { metric: "l2", lists: 10 }),
    ],
  },
);

export default schema({ tables: [docs], extensions: [vec] });
`;

postgresTest(
  gate,
  "pgvector vector(3) and halfvec(3) columns with hnsw and ivfflat indexes pass check after apply",
  async () => {
    if (!vector.ok) return;
    await loop(VECTOR, {}, vector.url);
  },
  180_000,
);

const POLICIES = `import { schema, sql, table, t } from "okmodel/pg";
import "okmodel/policy";

const notes = table(
  "notes",
  { id: t.identity(), title: t.text(), body: t.text(), owner: t.text() },
  {
    policies: () => ({
      titled: { to: "okm_qa_app", using: { title: "kept" } },
      nonempty: { to: "okm_qa_app", as: "restrictive", for: "select", using: sql\`length(body) > 0\` },
      reading: { to: ["okm_qa_app", "okm_qa_reader"], for: "select", using: sql\`owner = current_user\` },
      adding: { to: "okm_qa_app", for: "insert", check: sql\`length(title) < 100\` },
      changing: { to: "okm_qa_app", for: "update", using: { owner: "ada" }, check: sql\`length(title) < 100\` },
      removing: { to: "okm_qa_app", for: "delete", using: { owner: "ada" } },
    }),
  },
);

export default schema({ tables: [notes] });
`;

postgresTest(
  gate,
  "a policy passes check, migrate verify, and push right after apply for each command, role list, using, and with check",
  async () => {
    await ensureRole("okm_qa_app");
    await ensureRole("okm_qa_reader");
    const done = await loop(POLICIES, { extra: [["push"]] });
    expect(done.outputs["push"]).not.toContain("OKM1550");
  },
  180_000,
);

postgresTest(
  gate,
  "a tenancy policy and a user policy on the same table pass the closed loop",
  async () => {
    await ensureRole("okm_qa_app");
    await loop(
      `import { rlsTenancy } from "okmodel/tenancy";
import { schema, sql, table, t } from "okmodel/pg";
import "okmodel/policy";

const notes = table(
  "notes",
  { id: t.identity(), title: t.text() },
  { policies: () => ({ kept: { to: "okm_qa_app", as: "restrictive", for: "select", using: sql\`title <> ''\` } }) },
);

export default schema({ tables: [notes], tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }) });
`,
      { extra: [["push"]] },
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a policy that names a role the server does not have is OKM1940 and names the role",
  async () => {
    const refused = await refusal(
      `import { schema, table, t } from "okmodel/pg";
import "okmodel/policy";

const notes = table("notes", { id: t.identity(), title: t.text() }, {
  policies: () => ({ titled: { to: "okm_qa_missing_role", using: { title: "kept" } } }),
});

export default schema({ tables: [notes] });
`,
      "OKM1940",
    );
    expect(refused.detail).toContain("okm_qa_missing_role");
    expect(refused.detail).toContain("okm roles apply");
  },
  120_000,
);

postgresTest(
  gate,
  "btree_gist and btree_gin indexes on integer and text pass the closed loop",
  async () => {
    await loop(`import { index, schema, table, t } from "okmodel/pg";
import { extension } from "okmodel/ext";

const nums = table(
  "nums",
  { id: t.identity(), n: t.integer(), m: t.integer() },
  { indexes: (c) => [index(c.n).using("gist"), index(c.m).using("gin")] },
);

export default schema({
  tables: [nums],
  extensions: [extension("btree_gist"), extension("btree_gin")],
});
`);
  },
  120_000,
);

postgresTest(
  gate,
  "a gin index with gin_trgm_ops passes the closed loop next to btree_gist",
  async () => {
    await loop(`import { index, schema, table, t } from "okmodel/pg";
import { extension } from "okmodel/ext";
import { pgTrgm } from "okmodel/pg/pg_trgm";

const trgm = pgTrgm();
const words = table(
  "words",
  { id: t.identity(), n: t.integer(), body: t.text() },
  { indexes: (c) => [index(c.n).using("gist"), index(c.body.ops(trgm.ops.gin)).using("gin")] },
);

export default schema({
  tables: [words],
  extensions: [extension("btree_gist"), trgm],
});
`);
  },
  120_000,
);

postgresTest(
  gate,
  "a function and a procedure in a non-public schema are created there, granted, called, and read back",
  async () => {
    for (const name of ["okm_qa_mig", "okm_qa_app", "okm_qa_caller"]) await ensureRole(name);
    const answer = fn("answer", {
      returns: t.integer(),
      language: "sql",
      namespace: "qa_app",
      body: sqlText`select 1`,
      grants: { caller: ["execute"] },
    });
    const touch = fn("touch", {
      kind: "procedure",
      language: "sql",
      namespace: "qa_app",
      body: sqlText`select 1`,
    });
    const things = table("things", { id: t.identity() });
    const built = schema({ tables: [things], functions: [answer, touch] });
    const roles = {
      migration: { name: "okm_qa_mig" },
      app: { name: "okm_qa_app" },
      caller: { name: "okm_qa_caller" },
    };
    const after = attachRoles(built.catalog, roles);
    const database = await createIsolatedDatabase();
    const sqlClient = openPostgres(database.url);
    try {
      for (const step of planMigration({ before: catalog([]), after, name: "init" }).steps) {
        await sqlClient.unsafe(step.sql);
      }
      const homes = await sqlClient<{ schema: string; name: string }[]>`
        select n.nspname as schema, p.proname as name from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where p.proname in ('answer', 'touch') order by p.proname`;
      expect([...homes]).toEqual([
        { schema: "qa_app", name: "answer" },
        { schema: "qa_app", name: "touch" },
      ]);
      const granted = await sqlClient<{ ok: boolean }[]>`
        select has_function_privilege('okm_qa_caller', 'qa_app.answer()', 'execute') as ok`;
      expect(granted[0]?.ok).toBe(true);
      const live = await introspectSchema(
        catalogQuery(sqlClient as Parameters<typeof catalogQuery>[0]),
        "public",
        "public",
        {
          ...managedRoleOptions(roles),
          routineSchemas: new Map([["qa_app", "qa_app"]]),
        },
      );
      const sealed = await sealAuthored(
        catalogQuery(sqlClient as Parameters<typeof catalogQuery>[0]),
        after,
      );
      expect(
        planMigration({ before: live, after: sealed, name: "again" }).steps.map((step) => step.sql),
      ).toEqual([]);
      const db = connect(database.url, { schema: built, max: 1 });
      try {
        await db.connected;
        expect(await touch.run(db, {})).toBeUndefined();
        expect(answer.schema).toBe("qa_app");
      } finally {
        await db.close();
      }
    } finally {
      await sqlClient.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "a function and a procedure in the app schema pass the full closed loop and are called from a query",
  async () => {
    const answer = fn("answer", {
      returns: t.integer(),
      language: "sql",
      namespace: "qa_loop",
      body: sqlText`select 7`,
    });
    const touch = fn("touch", {
      kind: "procedure",
      language: "sql",
      namespace: "qa_loop",
      body: sqlText`select 1`,
    });
    const things = table("things", { id: t.identity() });
    const built = schema({ tables: [things], functions: [answer, touch] });
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(
        `import { fn } from "okmodel/fn";
import { schema, sql, table, t } from "okmodel/pg";

const answer = fn("answer", { returns: t.integer(), language: "sql", namespace: "qa_loop", body: sql\`select 7\` });
const touch = fn("touch", { kind: "procedure", language: "sql", namespace: "qa_loop", body: sql\`select 1\` });
const things = table("things", { id: t.identity() });

export default schema({ tables: [things], functions: [answer, touch] });
`,
        database.url,
        { pullArgs: ["--namespace", "public", "--namespace", "qa_loop"] },
      );
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(outcome.outputs["pull"]).toContain("2 functions");
      const db = connect(database.url, { schema: built, max: 1 });
      try {
        await db.connected;
        expect(await touch.run(db, {})).toBeUndefined();
        await db.things.insert({});
        class Row {
          id = "";
          n = 0;
        }
        const rows = await raw(
          db.things,
          Row,
          "read",
          fragment`select ${ident("id")}, qa_loop.answer() as n from things`,
        );
        expect(rows[0]?.n).toBe(7);
        const viaCall = await db.things.find({
          where: { id: fragment`${answer()} = ${7}` },
          limit: 5,
        });
        expect(viaCall).toHaveLength(1);
      } finally {
        await db.close();
      }
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "a generated column next to an enum passes the closed loop",
  async () => {
    await loop(`import { schema, sql, table, t } from "okmodel/pg";

const status = t.enum("qa_status", ["open", "paid"]);
const things = table("things", {
  id: t.identity(),
  status: status.default("open"),
  total: t.integer(),
  doubled: t.integer().generated((c) => sql\`\${c.total} * 2\`),
});

export default schema({ tables: [things] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "a generated column next to a composite passes the closed loop",
  async () => {
    await loop(`import { schema, sql, table, t } from "okmodel/pg";
import { composite } from "okmodel/pg/composite";

const address = composite("qa_address", { street: t.text(), zip: t.text().nullable() });
const things = table("things", {
  id: t.identity(),
  home: address.nullable(),
  total: t.integer(),
  doubled: t.integer().generated((c) => sql\`\${c.total} * 2\`),
});

export default schema({ tables: [things] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "a generated column next to a range passes the closed loop",
  async () => {
    await loop(`import { schema, sql, table, t } from "okmodel/pg";
import { rangeType } from "okmodel/pg/range";

const span = rangeType("qa_span", { subtype: t.integer() });
const things = table("things", {
  id: t.identity(),
  during: span.nullable(),
  total: t.integer(),
  doubled: t.integer().generated((c) => sql\`\${c.total} * 2\`),
});

export default schema({ tables: [things] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "a generated column next to a domain passes the closed loop",
  async () => {
    await loop(`import { schema, sql, table, t } from "okmodel/pg";

const slug = t.domain("qa_slug", t.text(), sql\`VALUE ~ '^[a-z]+$'\`);
const things = table("things", {
  id: t.identity(),
  slug: slug,
  total: t.integer(),
  doubled: t.integer().generated((c) => sql\`\${c.total} * 2\`),
});

export default schema({ tables: [things] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "a generated column next to a citext column passes the closed loop",
  async () => {
    await loop(`import { schema, sql, table, t } from "okmodel/pg";
import { extension } from "okmodel/ext";

const ci = extension("citext");
const things = table("things", {
  id: t.identity(),
  email: t.citext(),
  total: t.integer(),
  doubled: t.integer().generated((c) => sql\`\${c.total} * 2\`),
});

export default schema({ tables: [things], extensions: [ci] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "an expression index on a citext column passes the closed loop",
  async () => {
    await loop(`import { index, schema, sql, table, t } from "okmodel/pg";
import { extension } from "okmodel/ext";

const ci = extension("citext");
const users = table(
  "users",
  { id: t.identity(), email: t.citext() },
  { indexes: (c) => [index(sql\`lower(\${c.email}::text)\`)] },
);

export default schema({ tables: [users], extensions: [ci] });
`);
  },
  120_000,
);

postgresTest(
  gate,
  "a generated column next to a pgvector column passes the closed loop",
  async () => {
    if (!vector.ok) return;
    await loop(
      `import { schema, sql, table, t } from "okmodel/pg";
import { pgvector } from "okmodel/pg/pgvector";

const vec = pgvector();
const docs = table("docs", {
  id: t.identity(),
  embedding: vec.vector(3),
  total: t.integer(),
  doubled: t.integer().generated((c) => sql\`\${c.total} * 2\`),
});

export default schema({ tables: [docs], extensions: [vec] });
`,
      {},
      vector.url,
    );
  },
  180_000,
);

postgresTest(
  gate,
  "a rlsTenancy table keeps no second unique index next to its primary key",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(
        `import { rlsTenancy } from "okmodel/tenancy";
import { schema, table, t } from "okmodel/pg";

const orgs = table("orgs", { id: t.identity(), name: t.text() });
const notes = table(
  "notes",
  { id: t.identity(), title: t.text(), orgId: t.bigint().references("orgs") },
  { unique: { byTitle: ["orgId", "title"] } },
);

export default schema({ tables: [orgs, notes], tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }) });
`,
        database.url,
      );
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const sql = openPostgres(database.url);
      try {
        const rows = await sql<{ indexdef: string }[]>`
          select indexdef from pg_indexes where tablename = 'notes' order by indexname`;
        const onKey = rows.filter((row) => row.indexdef.includes('(id, "tenantId")'));
        expect(onKey).toHaveLength(1);
        expect(onKey[0]?.indexdef).toContain("notes_pkey");
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  120_000,
);

void root;
