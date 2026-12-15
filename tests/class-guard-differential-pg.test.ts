/**
 * The class guard against PostgreSQL itself.
 *
 * fast-check builds `ALTER TABLE` statements from the lexical pieces the guard
 * has to read: names with comment markers, quotes, backslashes, dots, and
 * `$a$`; nested comments between any two tokens; plain, `E''`, `U&''`, and
 * dollar-quoted defaults; one to three actions with the drop anywhere. Each
 * statement runs inside a transaction on a scratch table and is rolled back.
 * The oracle is the database: when a column is gone, the class apply acts on
 * (`actedClass`) must be `contract` or `unclassified`, and `dropsColumn` must
 * be true or the class must be `unclassified`. A statement PostgreSQL rejects
 * is skipped and counted.
 *
 * The seed is fixed and printed. Replay with `OKM_PROPERTY_SEED=<seed>`.
 */

import { expect } from "bun:test";
import fc from "fast-check";

import { dropsColumn } from "../src/dialects/ddl.js";
import { actedClass } from "../src/tooling/migrate/acted-class.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { GATE_SEED, gateRuns } from "./gate-property.js";

const gate = await loadPostgresGate();

/** Tables that exist on the scratch schema. */
const TABLES = ["t", "okm016/*acct", "a--b", "c.d e", 'q"r', "x$a$", "k'\\", "e*/f"];

/** Columns every scratch table has besides `id`. */
const COLUMNS = ["note", "c1--", "c2/*", "c3*/", "c4$a$", "c5'\\", 'c6"q'];

/** Names for the columns an action adds. A counter keeps them apart inside one statement. */
const NEW_NAMES = ["x--", "a/*", "*/", "x$a$", "y'z", "p\\q", "m n", "d.e", 'q"r', "x$q$", "plain"];

/** Bare words for added columns. The counter goes after the first letter, so a `$tag$` ends the word. */
const BARE_NAMES = ["x$a$", "y$a$", "z$q$", "v$$", "w$1", "u$b$c", "plain"];

/** Whitespace and comments. Each one separates two words. */
const GAPS = [
  " ",
  "\n",
  "\t",
  "  ",
  "/* c */",
  "/**/",
  "/* a /* nested */ b */",
  "/* ' */",
  '/* " */',
  "/* $a$ */",
  "/* -- */",
  "/* /* */ */",
  "/* drop column note */",
  "-- c\n",
  "-- ' \" $a$ /*\n",
  "-- */\n",
  "-- drop column note\n",
];

/** What follows `default`: plain, escape, unicode, and dollar-quoted text. */
const DEFAULTS = [
  "'a'",
  "''",
  "'it''s'",
  "'--'",
  "'/*'",
  "'*/'",
  "'$a$'",
  "'\\'",
  "E'\\''",
  "E'a\\'b'",
  "e'\\\\'",
  "E'--\\''",
  "E'/*\\'*/'",
  "E'\\x41'",
  "E'\\101'",
  "E'\\\\'",
  "U&'d\\0061t'",
  "U&'\\0041'",
  "$$x$$",
  "$$ it's -- /* $$",
  "$a$ it's -- /* $a$",
  "$_$x$_$",
  "$é$x$é$",
  "$a$$b$ x $b$$a$",
];

type Spec = {
  readonly ifExists: boolean;
  readonly only: boolean;
  readonly parens: boolean;
  readonly star: boolean;
  readonly table: number;
  readonly tableStyle: "quoted" | "unicode" | "bare";
  readonly qualified: "none" | "quoted" | "bare";
  readonly actions: readonly Action[];
};

type Action =
  | {
      readonly kind: "add";
      readonly column: boolean;
      readonly ifNotExists: boolean;
      readonly name: number;
      readonly bare: boolean;
      readonly typed: "text" | "integer";
      readonly default: number | undefined;
    }
  | {
      readonly kind: "drop";
      readonly column: boolean;
      readonly ifExists: boolean;
      readonly target: number;
      readonly style: "quoted" | "bare" | "upper" | "unicode";
      readonly tail: "" | "cascade" | "restrict";
    }
  | {
      readonly kind: "default";
      readonly column: boolean;
      readonly target: number;
      readonly value: number;
    };

const index = (length: number) => fc.integer({ min: 0, max: length - 1 });

const action: fc.Arbitrary<Action> = fc.oneof(
  { arbitrary: dropAction(), weight: 3 },
  {
    arbitrary: fc.record({
      kind: fc.constant("add" as const),
      column: fc.boolean(),
      ifNotExists: fc.boolean(),
      name: index(NEW_NAMES.length),
      bare: fc.boolean(),
      typed: fc.constantFrom("text" as const, "integer" as const),
      default: fc.option(index(DEFAULTS.length), { nil: undefined }),
    }),
    weight: 4,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("default" as const),
      column: fc.boolean(),
      target: index(COLUMNS.length),
      value: index(DEFAULTS.length),
    }),
    weight: 1,
  },
);

function dropAction(): fc.Arbitrary<Action> {
  return fc.record({
    kind: fc.constant("drop" as const),
    column: fc.boolean(),
    ifExists: fc.boolean(),
    target: index(COLUMNS.length),
    style: fc.constantFrom(
      "quoted" as const,
      "bare" as const,
      "upper" as const,
      "unicode" as const,
    ),
    tail: fc.constantFrom("" as const, "cascade" as const, "restrict" as const),
  });
}

const spec: fc.Arbitrary<Spec> = fc.record({
  ifExists: fc.boolean(),
  only: fc.boolean(),
  parens: fc.boolean(),
  star: fc.boolean(),
  table: index(TABLES.length),
  tableStyle: fc.constantFrom("quoted" as const, "unicode" as const, "bare" as const),
  qualified: fc.constantFrom("none" as const, "quoted" as const, "bare" as const),
  actions: fc.array(action, { minLength: 1, maxLength: 3 }),
});

const gaps = fc.array(fc.constantFrom(...GAPS), { minLength: 60, maxLength: 60 });
const optional = fc.array(fc.constantFrom("", "", ...GAPS), { minLength: 60, maxLength: 60 });

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The identifier as `style` spells it, or `undefined` when PostgreSQL would read it differently. */
function spell(name: string, style: "quoted" | "unicode" | "bare" | "upper"): string | undefined {
  if (style === "unicode") return name.includes("\\") ? undefined : `U&${quote(name)}`;
  if (style === "bare" || style === "upper") {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) return undefined;
    return style === "upper" ? name.toUpperCase() : name;
  }
  return quote(name);
}

/** The statement for `shape`, with `gap` and `free` supplying the whitespace and comments. */
function render(
  shape: Spec,
  schemaName: string,
  gapList: readonly string[],
  freeList: readonly string[],
): string {
  let at = 0;
  let free = 0;
  const gap = (): string => gapList[at++ % gapList.length] ?? " ";
  const opt = (): string => freeList[free++ % freeList.length] ?? "";
  const name = TABLES[shape.table] ?? "t";
  let table = spell(name, shape.tableStyle) ?? quote(name);
  if (shape.qualified !== "none") {
    const schemaText = shape.qualified === "bare" ? schemaName : quote(schemaName);
    table = `${schemaText}${opt()}.${opt()}${table}`;
  }
  const head = [`alter${gap()}table${gap()}`];
  if (shape.ifExists) head.push(`if${gap()}exists${gap()}`);
  if (shape.only) head.push(`only${shape.parens ? opt() : gap()}`);
  const wrapped = shape.only && shape.parens;
  head.push(wrapped ? `(${opt()}${table}${opt()})${opt()}` : table);
  if (shape.star && !shape.only) head.push(`${opt()}*`);
  const parts = shape.actions.map((one, position) => renderAction(one, position, gap));
  return `${head.join("")}${gap()}${parts.join(`${opt()},${opt()}`)}${opt()}`;
}

function renderAction(one: Action, position: number, gap: () => string): string {
  if (one.kind === "add") {
    const base = NEW_NAMES[one.name] ?? "plain";
    const bare = BARE_NAMES[one.name % BARE_NAMES.length] ?? "plain";
    const column = one.bare
      ? `${bare.slice(0, 1)}${String(position)}${bare.slice(1)}`
      : quote(`${base}_${String(position)}`);
    const text = [`add${gap()}`];
    if (one.column) text.push(`column${gap()}`);
    if (one.ifNotExists) text.push(`if${gap()}not${gap()}exists${gap()}`);
    text.push(`${column}${gap()}${one.typed}`);
    if (one.default !== undefined) {
      const value = one.typed === "text" ? DEFAULTS[one.default] : "1";
      text.push(`${gap()}default${gap()}${value ?? "'a'"}`);
    }
    return text.join("");
  }
  const target = COLUMNS[one.target] ?? "note";
  if (one.kind === "drop") {
    const spelled = spell(target, one.style) ?? quote(target);
    const text = [`drop${gap()}`];
    if (one.column) text.push(`column${gap()}`);
    if (one.ifExists) text.push(`if${gap()}exists${gap()}`);
    text.push(spelled);
    if (one.tail !== "") text.push(`${gap()}${one.tail}`);
    return text.join("");
  }
  const value = DEFAULTS[one.value] ?? "'a'";
  return `alter${gap()}${one.column ? `column${gap()}` : ""}${quote(target)}${gap()}set${gap()}default${gap()}${value}`;
}

postgresTest(
  gate,
  "a statement that drops a column in PostgreSQL is never classified as expand",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const initial = ["id", ...COLUMNS];
      for (const name of TABLES) {
        const columns = ["id integer", ...COLUMNS.map((column) => `${quote(column)} text`)];
        await sql.unsafe(`create table ${quote(name)} (${columns.join(", ")})`);
      }
      const seen = { run: 0, accepted: 0, dropped: 0, syntax: 0, other: 0 };
      const columnsOf = async (table: string): Promise<readonly string[]> => {
        const rows = await sql<{ column_name: string }[]>`
          select column_name from information_schema.columns
          where table_schema = ${schemaName} and table_name = ${table}
        `;
        return rows.map((row) => row.column_name);
      };
      const property = fc.asyncProperty(spec, gaps, optional, async (shape, gapList, freeList) => {
        const text = render(shape, schemaName, gapList, freeList);
        seen.run += 1;
        await sql.unsafe("begin");
        let after: readonly string[] | undefined;
        try {
          await sql.unsafe(text);
          after = await columnsOf(TABLES[shape.table] ?? "t");
          seen.accepted += 1;
        } catch (error) {
          if ((error as { code?: string }).code === "42601") seen.syntax += 1;
          else seen.other += 1;
        } finally {
          await sql.unsafe("rollback");
        }
        if (after === undefined) return;
        const gone = initial.filter((column) => !after.includes(column));
        if (gone.length === 0) return;
        seen.dropped += 1;
        const step = { sql: text, class: "expand", kind: "raw-sql" } as const;
        const acted = actedClass(step);
        const reason = JSON.stringify({ text, gone, acted, dropsColumn: dropsColumn(text) });
        if (acted !== "contract" && acted !== "unclassified") throw new Error(`applies: ${reason}`);
        if (!dropsColumn(text) && acted !== "unclassified") throw new Error(`unflagged: ${reason}`);
      });
      console.log(`class-guard differential: seed=${String(GATE_SEED)} (OKM_PROPERTY_SEED)`);
      const started = performance.now();
      await fc.assert(property, { seed: GATE_SEED, numRuns: gateRuns(1500) });
      const seconds = (performance.now() - started) / 1000;
      console.log(`class-guard differential: ${JSON.stringify(seen)} in ${seconds.toFixed(1)} s`);
      expect(seen.accepted).toBeGreaterThanOrEqual(300);
      expect(seen.dropped).toBeGreaterThanOrEqual(100);
      expect(seconds).toBeLessThan(20);
    });
  },
  60_000,
);

/** Statements whose `delete` removes a row, and statements whose `delete` is text. */
const ROW_SHAPES: readonly {
  readonly loses: boolean;
  readonly sql: (id: number, gap: string) => string;
}[] = [
  {
    loses: true,
    sql: (id, gap) =>
      `with${gap}c as (select ${String(id)} as id) delete from t where id = (select id from c)`,
  },
  {
    loses: true,
    sql: (id, gap) =>
      `with${gap}c as (delete from t where id = ${String(id)} returning *) select * from c`,
  },
  {
    loses: true,
    sql: (id, gap) =>
      `merge${gap}into t using (select ${String(id)} as id) s on t.id = s.id when matched then delete`,
  },
  { loses: false, sql: (id, gap) => `with${gap}c as (select ${String(id)}) select * from c` },
  {
    loses: false,
    sql: (id, gap) => `with${gap}c as (select 'delete from t') select ${String(id)}`,
  },
  {
    loses: false,
    sql: (id, gap) => `with${gap}c as (select 1) select ${String(id)} /* delete from t */`,
  },
  {
    loses: false,
    sql: (id, gap) => `with${gap}c as (select $q$delete from t$q$) select ${String(id)}`,
  },
  {
    loses: false,
    sql: (id, gap) =>
      `merge${gap}into t using (select ${String(id)} as id) s on t.id = s.id when matched then update set id = t.id`,
  },
  {
    loses: false,
    sql: (id, gap) =>
      `merge${gap}into t using (select ${String(id)} as id) s on t.id = s.id when not matched then insert (id) values (s.id)`,
  },
];

const ROW_GAPS = [" ", "\n", "/* c */", "/* delete from t */"];

postgresTest(
  gate,
  "a CTE delete or a MERGE delete that removes a row is unclassified",
  async () => {
    await withPostgresSchema(async (sql) => {
      await sql.unsafe("create table t (id integer primary key)");
      await sql.unsafe("insert into t values (1), (2), (3)");
      const seen = { run: 0, deleted: 0, kept: 0, skipped: 0 };
      const property = fc.asyncProperty(
        fc.integer({ min: 0, max: ROW_SHAPES.length - 1 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 0, max: ROW_GAPS.length - 1 }),
        async (shapeAt, id, gapAt) => {
          const shape = ROW_SHAPES[shapeAt];
          const text = shape?.sql(id, ROW_GAPS[gapAt] ?? " ") ?? "select 1";
          seen.run += 1;
          await sql.unsafe("begin");
          let count: number | undefined;
          try {
            await sql.unsafe(text);
            const rows = await sql<{ n: number }[]>`select count(*)::int as n from t`;
            count = Number(rows[0]?.n);
          } catch (error) {
            if ((error as { code?: string }).code !== undefined) seen.skipped += 1;
          } finally {
            await sql.unsafe("rollback");
          }
          if (count === undefined || shape === undefined) return;
          const acted = actedClass({ sql: text, class: "expand", kind: "raw-sql" });
          const reason = JSON.stringify({ text, count, acted, loses: shape.loses });
          if (count < 3) {
            seen.deleted += 1;
            if (acted !== "unclassified") throw new Error(`applies: ${reason}`);
          } else {
            seen.kept += 1;
            if (shape.loses) throw new Error(`kept a row: ${reason}`);
            if (acted !== "expand") throw new Error(`refused a read: ${reason}`);
          }
        },
      );
      console.log(`class-guard delete differential: seed=${String(GATE_SEED)} (OKM_PROPERTY_SEED)`);
      const started = performance.now();
      await fc.assert(property, { seed: GATE_SEED, numRuns: gateRuns(200) });
      const seconds = (performance.now() - started) / 1000;
      console.log(
        `class-guard delete differential: ${JSON.stringify(seen)} in ${seconds.toFixed(1)} s`,
      );
      expect(seen.deleted).toBeGreaterThanOrEqual(30);
      expect(seen.kept).toBeGreaterThanOrEqual(50);
      expect(seconds).toBeLessThan(20);
    });
  },
  60_000,
);
