/**
 * Every `okmodel/expr` helper that is immutable and allowed in a generated column applies.
 *
 * The helpers are the ones whose return type is `Expr<_, _, "immutable">` when their operands are:
 * `col`, `field`, `add`, `sub`, `mul`, `div`, `mod`, `and`, `lower`, `upper`, `length`, `concat`,
 * `coalesce`, `nullif`, `cast`, `jsonText`, `extract` (on a `timestamp`), `atTimeZone`,
 * `caseWhen`, `range`, `isEmptyRange`, `toTsvector`, `setweight`, and `includes`. `now`, `setting`,
 * `currentUser`, and `rangeAgg` are stable or volatile, so the compiler refuses them here.
 *
 * Each helper is the closed loop with rows at v1 and a v2 that adds the generated column, in the
 * stored form on every major and in the virtual form on 18 and later. The assertion reads what the
 * server computed for the row that was there before the column.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Case = {
  readonly helper: string;
  /** The column type the generated column has. */
  readonly type: string;
  /** The builder body: an expression of the column handles `c`. */
  readonly build: string;
  /** What the server computes for the seeded row, as `value::text`. */
  readonly value: string;
  /** Extra imports from `okmodel/expr`. */
  readonly imports: string;
  /** Set when PostgreSQL refuses the virtual form, and plan has to say so with its reason. */
  readonly virtualRefused?: string;
};

const CASES: readonly Case[] = [
  {
    helper: "sql (the control that has always worked)",
    type: "t.integer()",
    build: "sql`${c.a} + ${c.b}`",
    value: "7",
    imports: "col",
  },
  {
    helper: "field",
    type: "t.text()",
    build: 'field<string>(col("home"), "city")',
    value: "Rome",
    imports: "field, col",
    virtualRefused: "generation expression uses user-defined type",
  },
  { helper: "add", type: "t.integer()", build: "add(c.a, c.b)", value: "7", imports: "add" },
  { helper: "sub", type: "t.integer()", build: "sub(c.a, c.b)", value: "-1", imports: "sub" },
  { helper: "mul", type: "t.integer()", build: "mul(c.a, c.b)", value: "12", imports: "mul" },
  { helper: "div", type: "t.integer()", build: "div(c.b, c.a)", value: "1", imports: "div" },
  { helper: "mod", type: "t.integer()", build: "mod(c.b, c.a)", value: "1", imports: "mod" },
  { helper: "col", type: "t.integer()", build: 'col<number>("a")', value: "3", imports: "col" },
  { helper: "lower", type: "t.text()", build: "lower(c.name)", value: "ada", imports: "lower" },
  { helper: "upper", type: "t.text()", build: "upper(c.name)", value: "ADA", imports: "upper" },
  { helper: "length", type: "t.integer()", build: "length(c.name)", value: "3", imports: "length" },
  {
    helper: "concat",
    type: "t.text()",
    build: 'concat(c.name, "-", c.name)',
    value: "Ada-Ada",
    imports: "concat",
  },
  {
    helper: "coalesce",
    type: "t.text()",
    build: "coalesce(c.nick, c.name)",
    value: "Ada",
    imports: "coalesce",
  },
  {
    helper: "nullif",
    type: "t.text().nullable()",
    build: 'nullif(c.name, "Ada")',
    value: "",
    imports: "nullif",
  },
  { helper: "cast", type: "t.text()", build: 'cast(c.a, "text")', value: "3", imports: "cast" },
  {
    helper: "and",
    type: "t.boolean()",
    build: "and([{ a: 3 }, { b: 4 }])",
    value: "true",
    imports: "and",
  },
  {
    helper: "caseWhen",
    type: "t.text()",
    build: 'caseWhen([[{ a: 3 }, "three"]], "other")',
    value: "three",
    imports: "caseWhen",
  },
  {
    helper: "jsonText",
    type: "t.text().nullable()",
    build: 'jsonText(col("doc"), "k")',
    value: "v",
    imports: "jsonText, col",
  },
  {
    helper: "extract",
    type: "t.integer()",
    build: 'extract("year", col<Timestamp>("at"))',
    value: "2026",
    imports: "extract, col, type Timestamp",
  },
  {
    helper: "atTimeZone",
    type: "t.timestamp()",
    build: 'atTimeZone(col<Timestamptz>("tstz"), "UTC")',
    value: "2026-03-04 05:06:07",
    imports: "atTimeZone, col, type Timestamptz",
  },
  {
    helper: "range",
    type: "t.tstzrange()",
    build: "range(c.lo, c.hi)",
    value: '["2026-01-01 00:00:00+00","2026-02-01 00:00:00+00")',
    imports: "range",
  },
  {
    helper: "isEmptyRange",
    type: "t.boolean()",
    build: "isEmptyRange(range(c.lo, c.hi))",
    value: "false",
    imports: "isEmptyRange, range",
  },
  {
    helper: "toTsvector",
    type: "t.tsvector()",
    build: 'toTsvector("simple", c.name)',
    value: "'ada':1",
    imports: "toTsvector",
  },
  {
    helper: "setweight",
    type: "t.tsvector()",
    build: 'setweight(toTsvector("simple", c.name), "A")',
    value: "'ada':1A",
    imports: "setweight, toTsvector",
  },
  {
    helper: "includes",
    type: "t.boolean()",
    build: 'includes(col<readonly string[]>("tags"), c.name)',
    value: "true",
    imports: "includes, col",
  },
];

function program(withColumn: Case | undefined, stored: boolean): string {
  const generated =
    withColumn === undefined
      ? ""
      : `\n    made: ${withColumn.type}.generated((c) => ${withColumn.build}${stored ? "" : ", { stored: false }"}),`;
  return `import { schema, sql, table, t } from "okmodel/pg";
import { composite } from "okmodel/pg/composite";
import { ${withColumn?.imports ?? "col"} } from "okmodel/expr";

const items = table("items", {
  id: t.uuid().primaryKey(),
  a: t.integer(),
  b: t.integer(),
  name: t.text(),
  nick: t.text().nullable(),
  doc: t.jsonb(),
  tags: t.text().array(),
  at: t.timestamp(),
  tstz: t.timestamptz(),
  lo: t.timestamptz(),
  hi: t.timestamptz(),
  home: composite("address", { city: t.text() }),${generated}
});
void sql;
${withColumn === undefined ? "void col;\n" : ""}export default schema({ tables: [items] });
`;
}

const SEED = [
  `insert into items (id, a, b, name, nick, doc, tags, "at", tstz, lo, hi, home) values ('01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21', 3, 4, 'Ada', null, '{"k":"v"}', '{Ada,Bob}', '2026-03-04 05:06:07', '2026-03-04 05:06:07+00', '2026-01-01 00:00:00+00', '2026-02-01 00:00:00+00', row('Rome')::address)`,
];

async function major(url: string): Promise<number> {
  const sql = openPostgres(url);
  try {
    const [row] = await sql.unsafe("show server_version_num");
    return Math.floor(Number(row?.server_version_num) / 10_000);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

for (const item of CASES) {
  for (const stored of [true, false]) {
    postgresTest(
      gate,
      `generated column from ${item.helper}(), ${stored ? "stored" : "virtual"}: applies, checks ok, pulls back`,
      async () => {
        const database = await createIsolatedDatabase();
        try {
          if (!stored && (await major(database.url)) < 18) {
            console.log(`skipped: a virtual generated column needs PostgreSQL 18 or later`);
            return;
          }
          const outcome = await closedLoop(program(undefined, stored), database.url, {
            baseline: true,
            evolve: { seed: SEED, next: program(item, stored) },
          });
          if (!stored && item.virtualRefused !== undefined) {
            // The plan refuses with the server's reason. It never plans what apply cannot run.
            expect(outcome.kind).toBe("failed");
            if (outcome.kind !== "failed") return;
            expect(outcome.step).toBe("evolve generate");
            expect(outcome.detail).toContain("OKM1920");
            expect(outcome.detail).toContain(item.virtualRefused);
            return;
          }
          if (outcome.kind !== "passed") {
            throw new Error(
              `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
            );
          }
          const sql = openPostgres(database.url);
          try {
            const [row] = await sql.unsafe("select made::text as made from items");
            expect(row?.made ?? "").toBe(item.value);
          } finally {
            await sql.end({ timeout: 5 });
          }
          const table = Object.entries(outcome.pulled).find(([path]) => path.endsWith("items.ts"));
          expect(table?.[1]).toContain("generated(");
          expect(table?.[1]).toContain(stored ? "" : "stored: false");
        } finally {
          await database.close();
        }
      },
      240_000,
    );
  }
}
