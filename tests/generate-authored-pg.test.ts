/**
 * `okm generate` writes the schema's own text whether or not a target answers.
 *
 * Each case generates the same change twice in one project, first with no `DATABASE_URL` and then
 * with the database, and compares the two files. The one written with the database is applied, and
 * `check` and `migrate verify` compare it with what PostgreSQL holds.
 *
 * `REQUIRE_DOCKER=1 bun test tests/generate-authored-pg.test.ts`
 */

import { expect } from "bun:test";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";
import { runOkm } from "./okm-run.js";

const gate = await loadPostgresGate();

const HEAD = `import { index, schema, sql, table, t } from "okmodel/pg";
import { fn, trigger, triggerType } from "okmodel/fn";
import "okmodel/policy";
import { materializedView, view } from "okmodel/view";
`;

/** The text without what only a reachable target adds: why a finding was allowed, and row counts. */
function written(text: string): string {
  return text
    .replace(/^(-- okm-allow OKM\d+): .*$/gm, "$1")
    .replace(/; (?:~|about |estimated )[\d,.]+[kMB]? rows[^\n]*/g, "");
}

function migrations(project: LoopProject): string {
  return join(project.dir, "migrations");
}

function files(project: LoopProject): readonly string[] {
  if (!existsSync(migrations(project))) return [];
  return readdirSync(migrations(project)).filter((file) => file.endsWith(".sql"));
}

async function must(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}: ${ran.out}`);
  return ran.out;
}

type Run = (...argv: string[]) => Promise<{ readonly status: number; readonly out: string }>;

/** Writes one migration, allowing each code it is refused for. `undefined` when nothing changed. */
async function generate(
  project: LoopProject,
  run: Run,
  flags: readonly string[],
): Promise<string | undefined> {
  const before = files(project);
  let ran = await run("generate", "change", ...flags);
  if (ran.status !== 0) {
    const codes = new Set([...ran.out.matchAll(/--ack (OKM\d+)=/g)].map((match) => match[1]!));
    const acks = [...codes].flatMap((code) => ["--ack", `${code}=reviewed`]);
    ran = await run("generate", "change", ...flags, ...acks);
  }
  if (ran.status !== 0) throw new Error(ran.out);
  const [file] = files(project).filter((item) => !before.includes(item));
  return file === undefined ? undefined : readFileSync(join(migrations(project), file), "utf8");
}

/** Applies `from`, then writes the change to `to` with no target and with one. */
async function changed(
  from: string,
  to: string,
  body: (sql: { readonly offline: string | undefined; readonly live: string | undefined }) => void,
  flags: readonly string[] = [],
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(database.url, HEAD + from, async (project) => {
      await must(project, "generate", "init");
      await must(project, "migrate", "apply");
      project.write(HEAD + to);
      const kept = join(project.dir, "kept");
      cpSync(migrations(project), kept, { recursive: true });
      const { DATABASE_URL: _url, ...env } = process.env;
      const offline = await generate(project, (...argv) => runOkm(project.dir, argv, env), flags);
      rmSync(migrations(project), { recursive: true });
      cpSync(kept, migrations(project), { recursive: true });
      const live = await generate(project, (...argv) => project.run(...argv), flags);
      body({ offline, live });
      if (live !== undefined) await must(project, "migrate", "apply");
      // A rename leaves the schema once it is applied.
      project.write(HEAD + to.replace(/\.renamedFrom\("\w+"\)|renamedFrom: "\w+",/g, ""));
      await must(project, "check");
      await must(project, "generate", "again");
      expect(files(project)).toHaveLength(live === undefined ? 1 : 2);
      // The history hashes the text, so with no migration to hold a respelling it does not match.
      if (live !== undefined) await must(project, "migrate", "verify");
    });
  } finally {
    await database.close();
  }
}

/** The statements of a migration file, without its comment lines. */
function statements(text: string | undefined): readonly string[] {
  return (text ?? "").split("\n").filter((line) => line.length > 0 && !line.startsWith("--"));
}

const program = (after: boolean): string => {
  const pick = (before: string, next: string): string => (after ? next : before);
  return `
const orgs = table("orgs", {
  id: t.integer().primaryKey(),
  a: t.integer(),
  s: t.text(),
  plan: t.enum("plan", ["free", "pro"]).default("${pick("pro", "free")}"),
  n: t.integer().default(${pick("-1", "-5")}),
  tags: t.text().array().default(sql\`array['${pick("x", "y")}']\`),
  status: t.text().picklist(["open", "closed"${pick("", ', "held"')}], { check: true }),
  code: t.domain("code", t.text(), sql\`VALUE ~ '^[a-z]+$'\`),
  ${pick("", "twice: t.integer().generated((c) => sql`${c.a} * 2`),")}
}, {
  checks: {
    range: (c) => sql\`\${c.a} > 0 and \${c.s} in ('q', '${pick("r", "w")}')\`,
    ${pick("", "fresh: (c) => sql`${c.s} in ('q', 'w', 'e')`,")}
  },
  indexes: (c) => [
    index(c.s).where(sql\`\${c.s} in ('q', '${pick("r", "w")}')\`),
    ${pick("", "index(sql`lower( ${c.s} )`).where(sql`${c.a} in (1, 2)`),")}
  ],
  policies: () => ({
    mine: { for: "select", to: "public", using: sql\`s in ('q', '${pick("r", "w")}')\` },
    ${pick("", 'own: { for: "update", to: "public", using: sql`a in (1, 2)`, check: sql`s = \'q\'` },')}
  }),
});
const open = view("open_orgs", { tables: [orgs] }, (q) => q.orgs.find({ where: { s: "${pick("q", "w")}" }, select: ["id", "s"] }));
const held = materializedView("held_orgs", { tables: [orgs] }, (q) => q.orgs.find({ where: { a: ${pick("1", "2")} }, select: ["id", "a"] }));
const total = fn("total", { returns: t.bigint(), language: "sql", volatility: "stable", body: (b) => b.sql\`begin atomic select count(*) from \${orgs} where s in ('q', '${pick("r", "w")}'); end\` });
const touch = fn("touch", { returns: triggerType, language: "plpgsql", dependsOn: [], body: sql\`begin return new; end\` });
const touched = trigger("orgs_touch", { on: orgs, timing: "before", events: ["update"], level: "row", calls: touch, when: sql\`OLD.a IS DISTINCT FROM NEW.a${pick("", " and NEW.s in ('q', 'w')")}\` });
${pick("", 'const recent = view("recent_orgs", { tables: [orgs] }, (q) => q.orgs.find({ select: ["id", "n"], limit: 10 }));')}
export default schema({ tables: [orgs], functions: [total, touch], triggers: [touched], views: [open, held${pick("", ", recent")}] });
`;
};

postgresTest(
  gate,
  "one change of every kind is one file, with a target and without one",
  async () => {
    await changed(program(false), program(true), ({ offline, live }) => {
      expect(written(live ?? "")).toBe(written(offline ?? ""));
      expect(live).toContain(`alter column "n" set default -5;`);
      expect(live).not.toContain("ARRAY[");
    });
  },
  120_000,
);

const single = (columns: string, options = "", name = "orgs"): string =>
  `const orgs = table("${name}", { id: t.integer().primaryKey(), ${columns} }${options});
export default schema({ tables: [orgs] });`;

const full = (name: string, column: string, option = "", field = ""): string => `
const orgs = table("${name}", {
  id: t.integer().primaryKey(),
  ${column}: t.text()${field},
  plan: t.enum("plan", ["free", "pro"]).default("pro"),
  n: t.integer().default(-1),
  up: t.text().generated((c) => sql\`upper( \${c.${column}} )\`),
}, {
  ${option}
  checks: { range: (c) => sql\`\${c.n} > 0 and \${c.${column}} in ('q', 'w')\` },
  indexes: (c) => [index(c.n).where(sql\`\${c.${column}} in ('q', 'w')\`)],
  policies: () => ({ mine: { for: "select", to: "public", using: sql\`"${column}" in ('q', 'w')\` } }),
});
const open = view("open_orgs", { tables: [orgs] }, (q) => q["${name}"].find({ where: { n: 1 }, select: ["id", "n"] }));
export default schema({ tables: [orgs], views: [open] });`;

const CASES: Readonly<
  Record<string, { readonly from: string; readonly to: string; readonly sql?: readonly string[] }>
> = {
  "a column that changes only its nullability keeps its default": {
    from: single(`n: t.integer().default(sql\`'-5'::integer\`)`),
    to: single("n: t.integer().default(-5).nullable()"),
    sql: ['alter table "public"."orgs" alter column "n" drop not null;'],
  },
  "a column rename is one step": {
    from: full("orgs", "s"),
    to: full("orgs", "kind", "", '.renamedFrom("s")'),
    sql: ['alter table "public"."orgs" rename column "s" to "kind";'],
  },
  "a column renamed to a word PostgreSQL quotes is one step": {
    from: full("orgs", "s"),
    to: full("orgs", "order", "", '.renamedFrom("s")'),
    sql: ['alter table "public"."orgs" rename column "s" to "order";'],
  },
  "a column renamed from a word PostgreSQL quotes is one step": {
    from: full("orgs", "order"),
    to: full("orgs", "s", "", '.renamedFrom("order")'),
    sql: ['alter table "public"."orgs" rename column "order" to "s";'],
  },
  "a renamed table whose index and check are respelled only renames": {
    from: single(
      "s: t.text()",
      ", { checks: { r: () => sql`s in ('q', 'w')` }, indexes: (c) => [index(c.id).where(sql`s in ('q', 'w')`)] }",
    ),
    to: single(
      "s: t.text()",
      ", { renamedFrom: \"orgs\", checks: { r: () => sql`(s = any (array['q', 'w']))` }, indexes: (c) => [index(c.id).where(sql`s = any (array['q', 'w'])`)] }",
      "firms",
    ),
    sql: [
      'alter table "public"."orgs" rename to "firms";',
      'alter table "public"."firms" rename constraint "orgs_pkey" to "firms_pkey";',
      'alter table "public"."firms" rename constraint "orgs_r_check" to "firms_r_check";',
      'alter index "public"."orgs_id_idx" rename to "firms_id_idx";',
    ],
  },
  "a renamed column whose check is respelled is one step": {
    from: single("s: t.text()", ", { checks: { r: () => sql`s in ('q', 'w')` } }"),
    to: single(
      's2: t.text().renamedFrom("s")',
      ", { checks: { r: () => sql`s2 = any (array['q', 'w'])` } }",
    ),
    sql: ['alter table "public"."orgs" rename column "s" to "s2";'],
  },
  // The schema's text stays, and what PostgreSQL holds does not: the default keeps its old cast.
  "a type change sets the default again and rebuilds the index that reads the column": {
    from: single(
      "s: t.varchar(10).default('q')",
      ", { indexes: (c) => [index(c.id).where(sql`${c.s} = 'q'`)] }",
    ),
    to: single(
      "s: t.text().default('q')",
      ", { indexes: (c) => [index(c.id).where(sql`${c.s} = 'q'`)] }",
    ),
    sql: [
      'drop index concurrently "public"."orgs_id_idx";',
      'alter table "public"."orgs" alter column "s" set data type text using "s"::text;',
      `alter table "public"."orgs" alter column "s" set default 'q';`,
      `create index concurrently "orgs_id_idx" on "public"."orgs" ("id") where s = 'q';`,
    ],
  },
  "a type change drops and creates what reads the column in raw SQL": {
    from: single(
      "s: t.varchar(10), up: t.text().generated((c) => sql`upper(${c.s})`)",
      `, { policies: () => ({ mine: { for: "select", to: "public", using: sql\`s = 'q'\` } }) }`,
    ),
    to: single(
      "s: t.text(), up: t.text().generated((c) => sql`upper(${c.s})`)",
      `, { policies: () => ({ mine: { for: "select", to: "public", using: sql\`s = 'q'\` } }) }`,
    ),
    sql: [
      'drop policy "mine" on "public"."orgs";',
      'alter table "public"."orgs" drop column "up";',
      'alter table "public"."orgs" alter column "s" set data type text using "s"::text;',
      'alter table "public"."orgs" add column "up" text generated always as (upper(s)) stored not null;',
      `create policy "mine" on "public"."orgs" as permissive for select to public using (s = 'q');`,
    ],
  },
  "a new enum column with a new type": {
    from: single("a: t.integer()"),
    to: single('a: t.integer(), plan: t.enum("plan", ["free", "pro"]).default("free")'),
  },
  "a domain check": {
    from: single("a: t.domain('code', t.text(), sql`VALUE in ('q', 'w')`)"),
    to: single("a: t.domain('code', t.text(), sql`VALUE in ('q', 'w', 'e')`)"),
  },
};

for (const [title, { from, to, sql }] of Object.entries(CASES)) {
  postgresTest(
    gate,
    title,
    async () => {
      await changed(from, to, ({ offline, live }) => {
        if (sql !== undefined) expect(statements(live)).toEqual(sql);
        // An offline plan cannot know that two spellings are one expression.
        else expect(written(live ?? "")).toBe(written(offline ?? ""));
      });
    },
    60_000,
  );
}

postgresTest(
  gate,
  "a table rename writes only renames, and the view that reads the table keeps its query",
  async () => {
    await changed(full("orgs", "s"), full("firms", "s", 'renamedFrom: "orgs",'), ({ live }) => {
      expect(statements(live)).toEqual([
        'alter table "public"."orgs" rename to "firms";',
        // The default names follow the table.
        'alter table "public"."firms" rename constraint "orgs_pkey" to "firms_pkey";',
        'alter table "public"."firms" rename constraint "orgs_range_check" to "firms_range_check";',
        'alter index "public"."orgs_n_idx" rename to "firms_n_idx";',
      ]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a schema that only respells its expressions plans nothing",
  async () => {
    const from = single(
      'plan: t.enum("plan", ["free", "pro"]).default("pro"), n: t.integer().default(-5), s: t.text()',
      ", { checks: { r: (c) => sql`${c.s} in ('q', 'w')` }, indexes: (c) => [index(c.n).where(sql`${c.s} in ('q', 'w')`)] }",
    );
    const to = single(
      `plan: t.enum("plan", ["free", "pro"]).default(sql\`'pro'::plan\`), n: t.integer().default(sql\`'-5'::integer\`), s: t.text()`,
      ", { checks: { r: (c) => sql`(${c.s} = any (array['q', 'w']))` }, indexes: (c) => [index(c.n).where(sql`${c.s} = any (array['q', 'w'])`)] }",
    );
    await changed(from, to, ({ offline, live }) => {
      expect(offline).toBeDefined();
      expect(live).toBeUndefined();
    });
  },
  60_000,
);
