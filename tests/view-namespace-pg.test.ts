/**
 * A view reads the declared tables, whichever schema they are in.
 *
 * Each case runs the real CLI. Sealing a view creates stand-ins of the declared tables, and a
 * table with its own `namespace` has to be found under the name the query uses.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { column, table } from "../src/contracts/catalog/object.js";
import { identityKey, staticNamespace } from "../src/contracts/catalog/identity.js";
import { viewObject } from "../src/contracts/catalog/view.js";
import type { CatalogQuery } from "../src/dialects/pg/introspect.js";
import { sealViews } from "../src/dialects/pg/view/scratch.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { seedRows, withLoopProject, withProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** A project with `parts` added to a table of the catalog schema, `kept`. */
function source(parts: { declare?: string; tables?: string; rest?: string } = {}): string {
  return `import { one, schema, sql, table, t } from "okmodel/pg";
import { fn } from "okmodel/fn";
import "okmodel/policy";
import { materializedView, view } from "okmodel/view";

const kept = table("kept", { id: t.integer().primaryKey(), label: t.text() });
${parts.declare ?? ""}
export default schema({ tables: [kept${parts.tables ?? ""}]${parts.rest ?? ""} });
`;
}

const N = (extra = "") =>
  `const n = table("n", { id: t.integer().primaryKey(), v: t.text()${extra} }, { namespace: "app" });`;

const SEEN = (kind: "view" | "materializedView", columns = `["id", "v"]`) =>
  `const seen = ${kind}("seen", { tables: [n] }, (q) => q.n.find({ select: ${columns} }));`;

async function must(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

/**
 * Applies each program in turn as its own migration. After each one, `check` and
 * `migrate verify` pass and `generate` finds nothing left to write.
 */
async function evolve(project: LoopProject, programs: readonly string[]): Promise<void> {
  for (const [at, program] of programs.entries()) {
    project.write(program);
    await must(project, "generate", `step_${String(at)}`);
    await must(project, "migrate", "apply");
    await must(project, "check");
    await must(project, "migrate", "verify");
    await must(project, "migrate", "verify", "--provision");
    expect(await must(project, "generate")).toContain("no changes");
  }
}

/** The stored catalog of the last migration. */
function stored(project: LoopProject): string {
  const directory = join(project.dir, "migrations");
  const last = readdirSync(directory)
    .filter((name) => name.endsWith(".catalog.json"))
    .sort()
    .at(-1);
  return readFileSync(join(directory, last ?? ""), "utf8");
}

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe<Record<string, unknown>[]>(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function onProject(
  programs: readonly string[],
  then?: (project: LoopProject, url: string) => Promise<void>,
  config?: string,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(
      database.url,
      programs[0] ?? "",
      async (project) => {
        await evolve(project, programs);
        await then?.(project, database.url);
      },
      config,
    );
    const left = await query(
      database.url,
      `select nspname from pg_namespace where starts_with(nspname, 'okm_view_seal')`,
    );
    expect(left.length).toBe(0);
  } finally {
    await database.close();
  }
}

for (const kind of ["view", "materializedView"] as const) {
  const views = ", views: [seen]";
  const both = source({ declare: `${N()}\n${SEEN(kind)}`, tables: ", n", rest: views });

  postgresTest(
    gate,
    `a ${kind} and its table in another schema are added in one migration`,
    () =>
      onProject([source(), both], async (project) => {
        const text = stored(project);
        expect(text).toContain(`from \\"app\\".\\"n\\" t`);
        expect(text).not.toContain("okm_");
      }),
    240_000,
  );

  postgresTest(
    gate,
    `a ${kind} is added over a table that exists in another schema`,
    () => onProject([source({ declare: N(), tables: ", n" }), both]),
    240_000,
  );

  postgresTest(
    gate,
    `a ${kind} reads a column added in the same migration as the view`,
    () =>
      onProject([
        source({ declare: N(), tables: ", n" }),
        source({
          declare: `${N(`, added: t.text().nullable()`)}\n${SEEN(kind, `["id", "added"]`)}`,
          tables: ", n",
          rest: views,
        }),
      ]),
    240_000,
  );
}

postgresTest(
  gate,
  "a join across schemas, a view over it, an atomic body, and q.sql name the declared schemas",
  () => {
    const declare = `const n = table("n", { id: t.integer().primaryKey(), v: t.text(), keptId: t.integer().references("kept") }, { namespace: "app", relations: { kept: one("kept") } });
const joined = view("joined", { tables: [n, kept] }, (q) => q.n.find({ select: ["id", "v", "kept.label"] }));
const over = view("over", { tables: [joined] }, (q) => q.joined.find({ select: ["id", "v"] }));
const written = view("written", { tables: [n, kept] }, (q) =>
  q.sql({
    columns: [{ name: "id", type: t.integer() }, { name: "note", type: t.text() }],
    query: sql\`select app.n.id, 'from app.n'::text as note from app.n join public.kept k on k.id = app.n."keptId"\`,
  }),
);
const count = fn("count_n", { returns: t.bigint(), language: "sql", security: "invoker", volatility: "stable", body: sql\`begin atomic select count(*) from app.n; end\` });`;
    return onProject(
      [
        source(),
        source({
          declare,
          tables: ", n",
          rest: ", views: [joined, over, written], functions: [count]",
        }),
      ],
      async (project, url) => {
        const text = stored(project);
        expect(text).not.toContain("okm_");
        await query(url, "insert into kept (id, label) values (1, 'k')");
        await query(url, `insert into app.n (id, v, "keptId") values (2, 'live', 1)`);
        // The string in the query keeps its words, and the rows are the live tables' rows.
        expect([...(await query(url, "select * from written"))]).toEqual([
          { id: 2, note: "from app.n" },
        ]);
        expect([...(await query(url, "select * from over"))]).toEqual([{ id: 2, v: "live" }]);
        expect(await must(project, "check")).toContain("ok");
      },
    );
  },
  240_000,
);

postgresTest(
  gate,
  "with a configured namespace and a function in it, a view joins a table there with one in app",
  () => {
    const declare = `${N()}
const joined = view("joined", { tables: [n, kept] }, (q) =>
  q.sql({
    columns: [{ name: "id", type: t.integer() }, { name: "label", type: t.text() }],
    query: sql\`select a.id, k.label from app.n a join oke.kept k on k.id = a.id\`,
  }),
);
const one_ = fn("one_", { namespace: "oke", returns: t.integer(), language: "sql", security: "invoker", volatility: "immutable", body: sql\`select 1\` });`;
    return onProject(
      [source(), source({ declare, tables: ", n", rest: ", views: [joined], functions: [one_]" })],
      async (project) => {
        expect(stored(project)).not.toContain("okm_");
      },
      `namespace: "oke"`,
    );
  },
  240_000,
);

postgresTest(
  gate,
  "a policy that reads a table in another schema verifies after it is added",
  () => {
    const members = `const members = table("members", { id: t.integer().primaryKey() }, { namespace: "app" });`;
    const docs = (policy: string) =>
      `const docs = table("docs", { id: t.integer().primaryKey() }${policy});`;
    const policies = `, { policies: () => ({ read: { for: "select", to: "public", using: sql\`exists (select 1 from app.members m where m.id = docs.id)\` } }) }`;
    return onProject([
      source({ declare: `${members}\n${docs("")}`, tables: ", members, docs" }),
      source({ declare: `${members}\n${docs(policies)}`, tables: ", members, docs" }),
    ]);
  },
  240_000,
);

postgresTest(
  gate,
  "two tables with one name in two schemas stay two tables in a sealed view",
  async () => {
    // `schema()` refuses two tables with one SQL name (OKM1023), so this catalog is built by hand.
    const provenance = { origin: "file", name: "n" } as const;
    const tables = ["public", "app"].flatMap((name) => {
      const parent = { namespace: staticNamespace(name), name: "n" };
      const own = name === "app" ? "theirs" : "mine";
      return [
        table({ ...parent, provenance }),
        column({ parent, name: own, dataType: "integer", nullable: true, provenance }),
      ];
    });
    const source = catalog([
      ...tables,
      viewObject({
        name: "both_n",
        columns: [
          { name: "mine", dataType: "integer" },
          { name: "theirs", dataType: "integer" },
        ],
        query: `select n.mine, a.theirs from n, app.n a`,
        provenance: { origin: "file", name: "both_n" },
      }),
    ]);
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      const runner: CatalogQuery = {
        query: async (text, params) => [...(await sql.unsafe(text, [...(params ?? [])] as never))],
      };
      const sealed = await sealViews(runner, source);
      const seen = sealed.objects.find((object) => object.kind === "view");
      expect(seen?.definition.query.replace(/\s+/g, " ")).toBe(
        "SELECT n.mine, a.theirs FROM n, app.n a",
      );
      expect(seen?.dependencies.map((edge) => identityKey(edge.target)).sort()).toEqual(
        source.objects
          .filter((object) => object.kind === "column")
          .map((object) => identityKey(object.identity))
          .sort(),
      );
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

/** A view and a select call the signed getters in the config's schema. It was `public`. */
const SIGNED = `import { schema, table, t } from "okmodel/pg";
import { coalesce } from "okmodel/expr";
import { view } from "okmodel/view";
import { sessionSettings } from "okmodel/session";
import { rlsTenancy } from "okmodel/tenancy";

export const session = sessionSettings(
  { principal: { type: "text" } },
  { signed: { keys: ["view-namespace-signing-key-0123456789abcdef"] } },
);
const tenancy = rlsTenancy({ key: "tenantId", type: "text" });
const notes = table("notes", { id: t.integer().primaryKey(), owner: t.text() });
const mine = view("mine", { tables: [notes] }, (q) =>
  q.notes.find({ select: ["id", "tenantId" as never], where: { owner: coalesce(session.handles.principal, "") } }),
);
const ours = view("ours", { tables: [notes] }, (q) =>
  q.notes.find({ select: ["id", "tenantId" as never], where: { tenantId: tenancy.tenant } as never }),
);
export default schema({ tenancy, session, tables: [notes], views: [mine, ours] });
`;

const READ = `import { connect } from "okmodel/pg/postgresjs";
import app, { session } from "./schema.ts";

await using db = connect("READER", { schema: app, searchPath: "app" });
const signed = db.with({ principal: "ada" }).for({ tenantId: "one" });
const ids = async (name: "mine" | "ours") =>
  (await signed.views[name].find({ orderBy: { id: "asc" }, limit: 10 })).map((row) => row.id);
// A handle in \`select\` is not typed yet, so the client is called without its types.
const picked = await (signed.notes as any).find({
  select: [session.handles.principal.as("who")],
  limit: 1,
});
console.log("OUT " + JSON.stringify([await ids("mine"), await ids("ours"), picked]));
`;

postgresTest(
  gate,
  "a view and a select with signed handles read through the getters of the config's schema",
  async () => {
    const database = await createIsolatedDatabase();
    const config = `import { defineConfig } from "okmodel/migrate";

export default defineConfig({ schema: "./schema.ts", database: process.env.DATABASE_URL!, namespace: "app" });
`;
    try {
      await withProject(
        database.url,
        { "okmodel.config.ts": config, "schema.ts": SIGNED },
        async (project) => {
          const run = async (...argv: string[]): Promise<string> => {
            const ran = await project.run(argv);
            expect(ran.status, ran.out).toBe(0);
            return ran.out;
          };
          await run("generate", "init");
          await run("migrate", "apply");
          expect(await run("check")).toContain("ok");
          await run("migrate", "verify");
          expect(await run("generate")).toContain("no changes");

          // Row-level security refuses a superuser, so the client is a role that owns nothing.
          await seedRows(database.url, [
            `insert into app.notes (id, "tenantId", owner) values (1, 'one', 'ada'), (2, 'one', 'bob'), (3, 'two', 'ada')`,
            `do $$ begin create role okm_view_reader login password 'reader'; exception when duplicate_object or unique_violation then null; end $$`,
            "grant usage on schema app to okm_view_reader",
            "grant select on app.notes, app.mine, app.ours, app.okm_meta to okm_view_reader",
          ]);
          const reader = new URL(database.url);
          reader.username = "okm_view_reader";
          reader.password = "reader";
          const read = await project.script(READ.replace("READER", reader.toString()));
          expect(read.status, read.out).toBe(0);
          const [mine, ours, picked] = JSON.parse(/^OUT (.*)$/m.exec(read.out)?.[1] ?? "[]");
          // Row 2 is another principal's, row 3 another tenant's.
          expect(mine).toEqual([1]);
          expect(ours).toEqual([1, 2]);
          expect(picked).toEqual([{ who: "ada" }]);
        },
      );
    } finally {
      await database.close();
    }
  },
  240_000,
);
