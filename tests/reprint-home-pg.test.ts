/**
 * A function argument default, raw SQL that names a managed type with its schema, and a comment on a
 * function in another namespace settle: `okm check` is `ok`, `migrate verify` passes, and `generate`
 * has nothing to do. A real difference in one of them is still found.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { schema, sql as sqlText, t } from "../src/dialects/pg/index.js";
import { catalogQuery, sealStoredChecks } from "../src/tooling/migrate/drift.js";
import { seedRows, withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** Runs one command and fails with its output when it does not exit 0. */
async function run(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  expect(ran.status, `okm ${argv.join(" ")}\n${ran.out}`).toBe(0);
  return ran.out;
}

async function settled(project: LoopProject): Promise<void> {
  expect(await run(project, "check")).toContain("ok");
  await run(project, "migrate", "verify");
  expect(await run(project, "generate", "again")).toContain("no changes");
}

/** `generate` and `migrate apply` on an empty database, then `body`. */
async function onApplied(
  source: string,
  body: (project: LoopProject, sql: ReturnType<typeof openPostgres>) => Promise<void>,
  config?: string,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    await seedRows(database.url, ["create schema if not exists app"]);
    await withLoopProject(
      database.url,
      source,
      async (project) => {
        await run(project, "generate", "init");
        await run(project, "migrate", "apply");
        await settled(project);
        await body(project, sql);
      },
      config,
    );
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

/** The same schema in `public`, and under `defineConfig({ namespace: "app" })`. */
const HOMES = [
  ["public", undefined],
  ["app", 'namespace: "app"'],
] as const;

function program(body: string, options: string): string {
  return `import { index, schema, sql, table, t } from "okmodel/pg";
import { fn, trigger, triggerType } from "okmodel/fn";
import { composite } from "okmodel/pg/composite";
import { rangeType } from "okmodel/pg/range";
import "okmodel/policy";
${body}
export default schema({ ${options} });
`;
}

type Defaults = {
  readonly text: string;
  readonly number: number;
  readonly label: string;
};

const DEFAULTS: Defaults = { text: "a", number: -5, label: "ok" };

/** Argument defaults of a function, a procedure, and a function in another namespace. */
function argumentDefaults({ text, number, label }: Defaults): string {
  const list = `[
    { name: "x", type: t.text(), default: ${JSON.stringify(text)} },
    { name: "n", type: t.integer(), default: ${String(number)} },
    { name: "j", type: t.jsonb(), default: { a: 1 } },
    { name: "v", type: t.varchar(20), default: "b" },
    { name: "m", type: t.enum("mood", ["ok", "bad"]), default: ${JSON.stringify(label)} },
  ]`;
  return program(
    `const d = table("d", { id: t.identity(), m: t.enum("mood", ["ok", "bad"]) });
const first = fn("first", { arguments: ${list}, returns: t.integer(), language: "sql", body: sql\`select 1\` });
const other = fn("other", { namespace: "util", arguments: ${list}, returns: t.integer(), language: "sql", body: sql\`select 1\` });
const done = fn("done", { kind: "procedure", arguments: ${list}, language: "sql", body: sql\`select 1\` });`,
    "tables: [d], functions: [first, other, done]",
  );
}

for (const [home, config] of HOMES) {
  postgresTest(
    gate,
    `argument defaults settle in ${home}, and another default or label is a difference`,
    async () => {
      await onApplied(
        argumentDefaults(DEFAULTS),
        async (project) => {
          for (const changed of [
            { ...DEFAULTS, text: "z" },
            { ...DEFAULTS, number: -6 },
            { ...DEFAULTS, label: "bad" },
          ]) {
            project.write(argumentDefaults(changed));
            const checked = await project.run("check");
            expect(checked.status).not.toBe(0);
            expect(checked.out).toContain("create or replace");
          }
        },
        config,
      );
    },
    180_000,
  );
}

postgresTest(
  gate,
  "an argument default that calls something the scratch place does not have stays as written",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      const declared = schema({
        tables: [],
        functions: [
          fn("takes", {
            arguments: [{ name: "x", type: t.text(), default: "a" }],
            returns: t.integer(),
            language: "sql",
            body: sqlText`select 1`,
          }),
        ],
      }).catalog;
      // `fn` takes a value, not SQL, so the call is put into the catalog by hand.
      const calls = ["missing_fn()", "missing_schema.f()", "nextval('missing_seq')"];
      // One transaction, as `migrate verify` has. A refused statement must not abort it.
      await sql.begin(async (tx) => {
        for (const call of calls) {
          const sealed = await sealStoredChecks(catalogQuery(tx), withDefault(declared, call));
          expect(argumentDefault(sealed)).toBe(call);
        }
        const sealed = await sealStoredChecks(catalogQuery(tx), declared);
        expect(argumentDefault(sealed)).toBe("'a'::text");
      });
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

function withDefault(source: Catalog, expression: string): Catalog {
  const objects = source.objects.map((object) =>
    object.kind === "function"
      ? {
          ...object,
          definition: {
            ...object.definition,
            arguments: object.definition.arguments.map((item) => ({
              ...item,
              default: expression,
            })),
          },
        }
      : object,
  );
  return { ...source, objects };
}

function argumentDefault(source: Catalog): string | undefined {
  const found = source.objects.find((object) => object.kind === "function");
  return found?.kind === "function" ? found.definition.arguments[0]?.default : undefined;
}

/** Raw SQL that names `mood` with its schema, in one place each. */
function places(home: string, namespace: string): Readonly<Record<string, string>> {
  const mood = 't.enum("mood", ["ok", "bad"])';
  const bad = `'bad'::"${home}"."mood"`;
  const columns = `{ id: t.identity(), v: ${mood} }`;
  const own = namespace.length > 0 ? `namespace: "${namespace}", ` : "";
  const made = (options: string, shape = columns): string =>
    program(`const d = table("d", ${shape}, { ${own}${options} });`, "tables: [d]");
  return {
    check: made(`checks: { v: (c) => sql\`\${c.v} <> ${bad}\` }`),
    "partial index": made(`indexes: (c) => [index(c.id).where(sql\`\${c.v} <> ${bad}\`)]`),
    policy: made(
      `policies: () => ({ read: { for: "select", to: "public", using: sql\`v <> ${bad}\` } })`,
    ),
    "generated column": made(
      "",
      `{ id: t.identity(), v: ${mood}, fine: t.boolean().generated(() => sql\`v <> ${bad}\`) }`,
    ),
    "column default": made(
      "",
      `{ id: t.identity(), v: ${mood}.default(sql\`${bad.replace("bad", "ok")}\`) }`,
    ),
    "domain check": made(
      "",
      `{ id: t.identity(), v: ${mood}, w: t.domain("calm", t.text(), sql\`value <> (${bad})::text\`) }`,
    ),
    "text column that casts it": made(
      `checks: { w: () => sql\`w <> (${bad})::text\` }`,
      `{ id: t.identity(), v: ${mood}, w: t.text() }`,
    ),
    "trigger condition": program(
      `const d = table("d", ${columns}${own.length > 0 ? `, { namespace: "${namespace}" }` : ""});
const keep = fn("keep", { returns: triggerType, dependsOn: [d], language: "plpgsql", body: sql\`begin return new; end\` });
const kept = trigger("d_keep", { on: d, timing: "before", events: ["update"], level: "row", calls: keep, when: sql\`OLD.v <> ${bad}\` });`,
      "tables: [d], functions: [keep], triggers: [kept]",
    ),
  };
}

for (const [home, config] of HOMES) {
  for (const [place, source] of Object.entries(places(home, ""))) {
    postgresTest(
      gate,
      `a ${place} that names its enum in ${home} settles`,
      async () => {
        await onApplied(source, async () => {}, config);
      },
      120_000,
    );
  }
}

for (const [place, source] of Object.entries(places("public", "lab"))) {
  postgresTest(
    gate,
    `a ${place} on a table in its own namespace that names its enum settles`,
    async () => {
      await onApplied(source, async () => {});
    },
    120_000,
  );
}

/** A composite, a range, and a domain, each named with its schema. */
function otherTypes(home: string, high: number): string {
  return program(
    `const span = rangeType("span", { subtype: t.integer() });
const calm = t.domain("calm", t.text(), sql\`value <> 'x'\`);
const d = table("d", { id: t.identity(), r: span, c: calm, pair: composite("pair", { a: t.integer() }) }, {
  checks: {
    r: () => sql\`r <@ '[1,${String(high)})'::"${home}"."span"\`,
    c: () => sql\`c <> 'y'::${home}.calm\`,
    pair: () => sql\`pair is distinct from row(1)::"${home}".pair\`,
  },
});`,
    "tables: [d]",
  );
}

for (const [home, config] of HOMES) {
  postgresTest(
    gate,
    `a domain, a composite, and a range named in ${home} settle, and another bound is a difference`,
    async () => {
      await onApplied(
        otherTypes(home, 9),
        async (project) => {
          project.write(otherTypes(home, 8));
          expect((await project.run("check")).status).not.toBe(0);
        },
        config,
      );
    },
    120_000,
  );
}

/** A check that names a label of its enum with the schema. */
function labelled(labels: readonly string[], refused: string): string {
  return program(
    `const d = table("d", { id: t.identity(), v: t.enum("mood", ${JSON.stringify(labels)}) }, {
  checks: { v: () => sql\`v <> '${refused}'::public.mood\` },
});`,
    "tables: [d]",
  );
}

postgresTest(
  gate,
  "a check can name a label the installed enum does not have yet, which is a difference",
  async () => {
    await onApplied(labelled(["ok", "bad"], "bad"), async (project) => {
      project.write(labelled(["ok", "bad", "new"], "new"));
      const checked = await project.run("check");
      expect(checked.status).not.toBe(0);
      // The new check is planned, and the lint of that plan speaks. Nothing failed to resolve.
      expect(checked.out).toContain("validates a check");
      expect(checked.out).not.toContain("does not exist");
    });
  },
  120_000,
);

/** Two functions with one name, each in its own schema, with its own comment. */
function commented(here: string, there: string): string {
  const made = (name: string, options: string, comment: string): string =>
    `const ${name} = fn("lab", { ${options}returns: t.integer(), language: "sql", body: sql\`select 1\`, comment: "${comment}" });`;
  return program(
    `${made("first", "", here)}\n${made("other", 'namespace: "util", ', there)}`,
    "tables: [], functions: [first, other]",
  );
}

for (const [home, config] of HOMES) {
  postgresTest(
    gate,
    `comments on two functions with one name settle in ${home} and util, and a change is a difference`,
    async () => {
      await onApplied(
        commented("one", "two"),
        async (project, sql) => {
          project.write(commented("one", "three"));
          const checked = await project.run("check");
          expect(checked.status).not.toBe(0);
          expect(checked.out).toContain("three");
          expect(checked.out).not.toContain("'one'");

          project.write(commented("one", "two"));
          await sql.unsafe("comment on function util.lab() is null");
          const removed = await project.run("check");
          expect(removed.status).not.toBe(0);
          expect(removed.out).toContain("'two'");
          expect(removed.out).not.toContain("'one'");
        },
        config,
      );
    },
    120_000,
  );
}

/** A column default and a policy that name the enum, to change one at a time. */
function changed(fallback: string, refused: string): string {
  return program(
    `const d = table("d", { id: t.identity(), v: t.enum("mood", ["ok", "bad", "meh"]).default(sql\`'${fallback}'::public.mood\`) }, {
  policies: () => ({ read: { for: "select", to: "public", using: sql\`v <> '${refused}'::"public"."mood"\` } }),
});`,
    "tables: [d]",
  );
}

postgresTest(
  gate,
  "another default or label in raw SQL that names the schema is a difference",
  async () => {
    await onApplied(changed("ok", "bad"), async (project) => {
      for (const [source, planned] of [
        [changed("meh", "bad"), "set default 'meh'"],
        [changed("ok", "meh"), "'meh'"],
      ] as const) {
        project.write(source);
        const checked = await project.run("check");
        expect(checked.status).not.toBe(0);
        expect(checked.out).toContain(planned);
      }
    });
  },
  120_000,
);
