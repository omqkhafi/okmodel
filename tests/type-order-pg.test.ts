/**
 * A type is created before the first statement that names it, and an old one is
 * dropped after the last statement that needs it.
 *
 * Every case applies a first schema, puts rows in it, and changes it in one
 * migration or one `okm push`, through the CLI.
 */

import { expect } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { composite } from "../src/dialects/pg/composite.js";
import { schema, sql, table, t } from "../src/dialects/pg/index.js";
import { rangeType } from "../src/dialects/pg/range-type.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const IMPORTS = `import { schema, sql, table, t } from "okmodel/pg";
import { composite } from "okmodel/pg/composite";
import { rangeType } from "okmodel/pg/range";
import { fn } from "okmodel/fn";
import { extension } from "okmodel/ext";
`;

type Case = {
  readonly name: string;
  readonly before: string;
  readonly after: string;
  /** Rows of the first schema. */
  readonly rows: readonly string[];
  /** Lint codes the migration needs. `push` asks for none. */
  readonly acks?: readonly string[];
  /** Flags of `push`. */
  readonly push?: readonly string[];
  /** A query of the changed schema and the text of what it returns. */
  readonly holds: readonly [query: string, rows: string];
};

const KINDS = `const mood = t.enum("mood", ["a", "b"]);
const size = t.domain("size", t.integer(), sql\`VALUE > 0\`);
const pair = composite("pair", { n: t.integer() });
const span = rangeType("span", { subtype: t.integer() });`;

/** One column of each managed kind and an array of it, with the text each row holds. */
const COLUMNS: readonly (readonly [name: string, builder: string, text: string])[] = [
  ["e", "mood", "a"],
  ["es", "mood.array()", "{a,b}"],
  ["d", "size", "3"],
  ["ds", "size.array()", "{3,4}"],
  ["c", "pair", "(1)"],
  ["cs", "pair.array()", "{(1)}"],
  ["r", "span", "[1,5)"],
  ["rs", "span.array()", `{"[1,5)"}`],
  ["m", "span.multi()", "{[1,5)}"],
  ["ms", "span.multi().array()", `{"{[1,5)}"}`],
];

function held(columns: string, declare = "", functions = ""): string {
  return `${declare}
const held = table("held", { id: t.integer().primaryKey(), ${columns} });

export default schema({ tables: [held]${functions} });
`;
}

const textColumns = held(COLUMNS.map(([name]) => `${name}: t.text().nullable()`).join(", "));
const typedColumns = held(
  COLUMNS.map(([name, builder]) => `${name}: ${builder}.nullable()`).join(", "),
  KINDS,
);
const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;
const names = COLUMNS.map(([name]) => name).join(", ");

const CASES: readonly Case[] = [
  {
    name: "a column of a table with rows changes to each new kind of type and to arrays of them",
    before: textColumns,
    after: typedColumns,
    rows: [
      `insert into held (id, ${names}) values (1, ${COLUMNS.map(([, , text]) => literal(text)).join(", ")}), (2${", null".repeat(COLUMNS.length)})`,
    ],
    acks: ["OKM1524", "OKM1531"],
    holds: [
      `select ${COLUMNS.map(([name]) => `${name}::text as ${name}`).join(", ")} from held where id = 1`,
      JSON.stringify([Object.fromEntries(COLUMNS.map(([name, , text]) => [name, text]))]),
    ],
  },
  {
    name: "a composite that exists gets a field of a new enum",
    before: held("p: pair.nullable()", `const pair = composite("pair", { n: t.integer() });`),
    after: held(
      "p: pair.nullable()",
      `const mood = t.enum("mood", ["a", "b"]);
const pair = composite("pair", { n: t.integer(), mood: mood.nullable() });`,
    ),
    rows: [`insert into held (id, p) values (1, '(1)')`],
    holds: [`select p::text as p from held`, JSON.stringify([{ p: "(1,)" }])],
  },
  {
    name: "columns change from one managed type to a new one, and the old types are removed",
    before: held(
      `e: mood.default("a"), es: mood.array().default(["a"]), d: size.default(1), c: pair.default({ n: 1 }), r: span.default([1, 5]), m: span.multi().nullable()`,
      KINDS,
    ),
    after: held(
      `e: tone.default("a"), es: tone.array().default(["a"]), d: count.default(1), c: duo.default({ n: 1 }), r: reach.default([1, 5]), m: reach.multi().nullable()`,
      `const tone = t.enum("tone", ["a", "b"]);
const count = t.domain("count", t.integer(), sql\`VALUE > 0\`);
const duo = composite("duo", { n: t.integer() });
const reach = rangeType("reach", { subtype: t.integer() });`,
    ),
    rows: [`insert into held (id, m) values (1, '{[1,5)}')`],
    acks: ["OKM1524", "OKM1531", "OKM1513", "OKM1514"],
    holds: [
      `select e::text, es::text, d::text, c::text, r::text, m::text from held`,
      JSON.stringify([{ e: "a", es: "{a}", d: "1", c: "(1)", r: "[1,5)", m: "{[1,5)}" }]),
    ],
  },
  {
    name: "a range over a new domain, and a domain whose check calls a new function",
    before: held("w: t.text().nullable(), r: t.text().nullable()"),
    after: held(
      "w: even.nullable(), r: span.nullable(), z: zed.nullable()",
      `const is_even = fn("is_even", {
  arguments: [{ name: "given", type: t.integer() }],
  returns: t.boolean(),
  language: "sql",
  volatility: "immutable",
  body: sql\`select given % 2 = 0\`,
});
const even = t.domain("even", t.integer(), sql\`is_even(VALUE)\`);
// The range's name sorts before the domain's.
const zed = t.domain("zed", t.integer(), sql\`VALUE > 0\`);
const span = rangeType("a_span", { subtype: zed });`,
      ", functions: [is_even]",
    ),
    rows: [`insert into held (id, w, r) values (1, '2', '[1,5)')`],
    acks: ["OKM1524"],
    holds: [`select w::text, r::text from held`, JSON.stringify([{ w: "2", r: "[1,5)" }])],
  },
  {
    name: "a removed domain leaves before the function its check calls",
    before: held(
      "w: even.nullable()",
      `const is_even = fn("is_even", {
  arguments: [{ name: "given", type: t.integer() }],
  returns: t.boolean(),
  language: "sql",
  volatility: "immutable",
  body: sql\`select given % 2 = 0\`,
});
const even = t.domain("even", t.integer(), sql\`is_even(VALUE)\`);`,
      ", functions: [is_even]",
    ),
    after: held("w: t.integer().nullable()"),
    rows: [`insert into held (id, w) values (1, 2)`],
    acks: ["OKM1524", "OKM1514", "OKM1515"],
    holds: [`select w::text from held`, JSON.stringify([{ w: "2" }])],
  },
  {
    name: "a domain check and a default start to name a new enum",
    before: held(
      "w: size.nullable(), x: t.text().nullable()",
      `const size = t.domain("size", t.text(), sql\`VALUE <> ''\`);`,
    ),
    after: held(
      `w: size.nullable(), x: t.text().default(sql\`'a'::mood\`).nullable(), m: mood.nullable()`,
      `const mood = t.enum("mood", ["a", "b"]);
const size = t.domain("size", t.text(), sql\`VALUE <> 'b'::mood::text\`);`,
    ),
    rows: [`insert into held (id, w) values (1, 'a')`],
    acks: ["OKM1531"],
    holds: [`select w::text from held`, JSON.stringify([{ w: "a" }])],
  },
  {
    name: "a column becomes text, and its enum with a default is removed",
    before: held(`e: mood.default("a")`, `const mood = t.enum("mood", ["a", "b"]);`),
    after: held(`e: t.text().default("a")`),
    rows: [`insert into held (id) values (1)`],
    acks: ["OKM1524", "OKM1513"],
    holds: [`select e::text from held`, JSON.stringify([{ e: "a" }])],
  },
  {
    name: "a column of a table with rows becomes citext, and the extension is new",
    before: held("w: t.text().nullable()"),
    after: held("w: t.citext().nullable()", "", `, extensions: [extension("citext")]`),
    rows: [`insert into held (id, w) values (1, 'A')`],
    acks: ["OKM1524"],
    holds: [`select w::text from held where w = 'a'`, JSON.stringify([{ w: "A" }])],
  },
  {
    name: "a generated column changes its expression to one that names a new domain",
    before: held(`w: t.text().nullable(), g: t.text().generated(() => sql\`w\`).nullable()`),
    after: held(
      `w: t.text().nullable(), g: t.text().generated(() => sql\`(w::code)::text\`).nullable(), m: code.nullable()`,
      `const code = t.domain("code", t.integer(), sql\`VALUE > 0\`);`,
    ),
    rows: [`insert into held (id, w) values (1, '7')`],
    push: ["--allow-data-loss"],
    holds: [`select g from held`, JSON.stringify([{ g: "7" }])],
  },
  {
    name: "a column leaves citext, and the extension is removed",
    before: held("w: t.citext().nullable()", "", `, extensions: [extension("citext")]`),
    after: held("w: t.text().nullable()"),
    rows: [`insert into held (id, w) values (1, 'A')`],
    acks: ["OKM1524", "OKM1517"],
    holds: [`select w from held`, JSON.stringify([{ w: "A" }])],
  },
];

async function ok(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

async function loop(item: Case, how: "migrate" | "push"): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(database.url, `${IMPORTS}\n${item.before}`, async (project) => {
      await ok(project, "generate", "init");
      await ok(project, "migrate", "apply");
      await seedRows(database.url, item.rows);
      project.write(`${IMPORTS}\n${item.after}`);
      if (how === "push") {
        await ok(project, "push", ...(item.push ?? []));
        expect(await ok(project, "push")).toContain("no changes");
      } else {
        const acks = (item.acks ?? []).flatMap((code) => ["--ack", `${code}=reviewed`]);
        await ok(project, "generate", "migration", ...acks);
        await ok(project, "migrate", "apply");
        await ok(project, "check");
        await ok(project, "migrate", "verify");
        expect(await ok(project, "generate")).toContain("no changes");
      }
      const client = openPostgres(database.url);
      try {
        const rows = await client.unsafe(item.holds[0]);
        expect(JSON.stringify(rows)).toBe(item.holds[1]);
      } finally {
        await client.end({ timeout: 5 });
      }
    });
  } finally {
    await database.close();
  }
}

/**
 * A swap rewrites columns behind `confirmTypeChanges`, which no command takes,
 * so these plan through the API and run each statement.
 */
const SWAPS = [
  {
    name: "a composite field changes to a new enum",
    before: () => composite("pair", { n: t.text() }).nullable(),
    after: () => composite("pair", { n: t.enum("mood", ["a", "b"]) }).nullable(),
    text: "(a)",
  },
  {
    name: "a range changes its subtype to a new domain",
    before: () => rangeType("span", { subtype: t.integer() }).nullable(),
    after: () => rangeType("span", { subtype: zed }).nullable(),
    // A domain has to be in the catalog for itself: a range does not declare it.
    also: () => ({ z: zed.nullable() }),
    text: "[1,5)",
  },
];

const zed = t.domain("zed", t.integer(), sql`VALUE > 0`);

for (const item of SWAPS) {
  postgresTest(gate, `${item.name}, and the column is swapped`, async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      const catalogOf = (column: unknown, more: object = {}) =>
        schema({
          tables: [table("held", { id: t.integer(), v: column as never, ...more })],
        }).catalog;
      const before = catalogOf(item.before());
      const after = catalogOf(item.after(), item.also?.());
      const run = async (from: Catalog, to: Catalog): Promise<void> => {
        const plan = planMigration({ before: from, after: to, confirmTypeChanges: true });
        for (const step of plan.steps) await client.unsafe(step.sql);
      };
      await run(catalog([]), before);
      await client.unsafe(`insert into held (id, v) values (1, '${item.text}')`);
      await run(before, after);
      const rows = await client.unsafe(`select v::text as v from held`);
      expect(JSON.stringify(rows)).toBe(JSON.stringify([{ v: item.text }]));
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  });
}

for (const item of CASES) {
  for (const how of ["migrate", "push"] as const) {
    postgresTest(gate, `${item.name} (${how})`, () => loop(item, how), 120_000);
  }
}
