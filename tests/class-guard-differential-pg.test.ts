/**
 * The class guard against PostgreSQL itself.
 *
 * fast-check builds `ALTER TABLE` statements from the lexical pieces the guard
 * has to read: names with comment markers, quotes, backslashes, dots, and
 * `$a$`; nested comments between any two tokens; plain, `E''`, `U&''`, and
 * dollar-quoted defaults; one to three actions with the drop anywhere. Each
 * statement runs inside a transaction on a scratch table and is rolled back.
 * The oracle is the database, in both directions. When a column is gone, the
 * class apply acts on (`actedClass`) must be `contract` or `unclassified`, and
 * `dropsColumn` must be true or the class must be `unclassified`. When no
 * column is gone, the statement is not classified as a drop: `dropsColumn` is
 * false and the class is not `contract` or `unclassified`. A statement
 * PostgreSQL rejects is skipped and counted.
 *
 * Case is a generated dimension: keyword case, quoted identifiers of mixed
 * case, dollar tags that differ only by case or that are prefixes of each
 * other, and a literal that holds `drop column` or `delete`.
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
const TABLES = ["t", "okm016/*acct", "a--b", "c.d e", 'q"r', "x$a$", "k'\\", "e*/f", "MiX"];

/** Columns every scratch table has besides `id`. */
const COLUMNS = ["note", "c1--", "c2/*", "c3*/", "c4$a$", "c5'\\", 'c6"q', "NoTe"];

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
  "$Q$ $q$ $Q$",
  "$q$ $Q$ $q$",
  "$Tag$ $tag$ $Tag$",
  "$Q$ $q$, drop column note $Q$",
  "$q$ $Q$, drop column note $q$",
  "$Q$ drop column note $Q$",
  "'drop column note'",
  "'delete'",
  "$$delete$$",
  "$Q$ delete $q$ $Q$",
  "$a$ $ab$ $a$",
  "$ab$ $a$ $ab$",
];

type Spec = {
  readonly ifExists: boolean;
  readonly only: boolean;
  readonly parens: boolean;
  readonly star: boolean;
  readonly table: number;
  readonly tableStyle: "quoted" | "unicode" | "bare";
  readonly qualified: "none" | "quoted" | "bare";
  readonly keywords: "lower" | "upper" | "capital";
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
  keywords: fc.constantFrom("lower" as const, "upper" as const, "capital" as const),
  actions: fc.array(action, { minLength: 1, maxLength: 3 }),
});

type KeywordCase = Spec["keywords"];

/** A keyword in the case `style` asks for. Identifiers and literals are not passed here. */
function kw(word: string, style: KeywordCase): string {
  if (style === "upper") return word.toUpperCase();
  if (style === "capital") return `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`;
  return word;
}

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
  const style = shape.keywords;
  const head = [`${kw("alter", style)}${gap()}${kw("table", style)}${gap()}`];
  if (shape.ifExists) head.push(`${kw("if", style)}${gap()}${kw("exists", style)}${gap()}`);
  if (shape.only) head.push(`${kw("only", style)}${shape.parens ? opt() : gap()}`);
  const wrapped = shape.only && shape.parens;
  head.push(wrapped ? `(${opt()}${table}${opt()})${opt()}` : table);
  if (shape.star && !shape.only) head.push(`${opt()}*`);
  const parts = shape.actions.map((one, position) => renderAction(one, position, gap, style));
  return `${head.join("")}${gap()}${parts.join(`${opt()},${opt()}`)}${opt()}`;
}

function renderAction(
  one: Action,
  position: number,
  gap: () => string,
  style: KeywordCase,
): string {
  if (one.kind === "add") {
    const base = NEW_NAMES[one.name] ?? "plain";
    const bare = BARE_NAMES[one.name % BARE_NAMES.length] ?? "plain";
    const column = one.bare
      ? `${bare.slice(0, 1)}${String(position)}${bare.slice(1)}`
      : quote(`${base}_${String(position)}`);
    const text = [`${kw("add", style)}${gap()}`];
    if (one.column) text.push(`${kw("column", style)}${gap()}`);
    if (one.ifNotExists) {
      text.push(
        `${kw("if", style)}${gap()}${kw("not", style)}${gap()}${kw("exists", style)}${gap()}`,
      );
    }
    text.push(`${column}${gap()}${kw(one.typed, style)}`);
    if (one.default !== undefined) {
      const value = one.typed === "text" ? DEFAULTS[one.default] : "1";
      text.push(`${gap()}${kw("default", style)}${gap()}${value ?? "'a'"}`);
    }
    return text.join("");
  }
  const target = COLUMNS[one.target] ?? "note";
  if (one.kind === "drop") {
    const spelled = spell(target, one.style) ?? quote(target);
    const text = [`${kw("drop", style)}${gap()}`];
    if (one.column) text.push(`${kw("column", style)}${gap()}`);
    if (one.ifExists) text.push(`${kw("if", style)}${gap()}${kw("exists", style)}${gap()}`);
    text.push(spelled);
    if (one.tail !== "") text.push(`${gap()}${kw(one.tail, style)}`);
    return text.join("");
  }
  const value = DEFAULTS[one.value] ?? "'a'";
  return `${kw("alter", style)}${gap()}${one.column ? `${kw("column", style)}${gap()}` : ""}${quote(target)}${gap()}${kw("set", style)}${gap()}${kw("default", style)}${gap()}${value}`;
}

/** Seconds the property may take. A soak (`OKM_PROPERTY_SCALE` above 1) gets the same multiple. */
function scaledBudget(seconds: number): number {
  const scale = Number(process.env.OKM_PROPERTY_SCALE ?? "1");
  return scale > 1 ? seconds * scale : seconds;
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
      const seen = {
        run: 0,
        accepted: 0,
        dropped: 0,
        kept: 0,
        misses: 0,
        over: 0,
        syntax: 0,
        other: 0,
      };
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
        const step = { sql: text, class: "expand", kind: "raw-sql" } as const;
        const acted = actedClass(step);
        const drops = dropsColumn(text);
        const reason = JSON.stringify({ text, gone, acted, dropsColumn: drops });
        if (gone.length > 0) {
          seen.dropped += 1;
          if (acted !== "contract" && acted !== "unclassified") {
            seen.misses += 1;
            throw new Error(`miss: ${reason}`);
          }
          if (!drops && acted !== "unclassified") {
            seen.misses += 1;
            throw new Error(`unflagged: ${reason}`);
          }
          return;
        }
        seen.kept += 1;
        if (drops || acted === "contract" || acted === "unclassified") {
          seen.over += 1;
          throw new Error(`over-refusal: ${reason}`);
        }
      });
      console.log(`class-guard differential: seed=${String(GATE_SEED)} (OKM_PROPERTY_SEED)`);
      const started = performance.now();
      try {
        await fc.assert(property, { seed: GATE_SEED, numRuns: gateRuns(1500) });
      } finally {
        const seconds = (performance.now() - started) / 1000;
        console.log(
          `class-guard differential: ${JSON.stringify({ ...seen, seconds: Number(seconds.toFixed(1)) })}`,
        );
      }
      const seconds = (performance.now() - started) / 1000;
      expect(seen.accepted).toBeGreaterThanOrEqual(300);
      expect(seen.dropped).toBeGreaterThanOrEqual(100);
      expect(seen.kept).toBeGreaterThanOrEqual(50);
      expect(seen.misses).toBe(0);
      expect(seen.over).toBe(0);
      expect(seconds).toBeLessThan(scaledBudget(20));
    });
  },
  300_000,
);

/** Statements whose `delete` removes a row, and statements whose `delete` is text. */
const ROW_SHAPES: readonly {
  readonly loses: boolean;
  readonly sql: (id: number, gap: string, style: KeywordCase) => string;
}[] = [
  {
    loses: true,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} ${String(id)} ${kw("as", style)} id) ${kw("delete", style)} ${kw("from", style)} t ${kw("where", style)} id = (${kw("select", style)} id ${kw("from", style)} c)`,
  },
  {
    loses: true,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("delete", style)} ${kw("from", style)} t ${kw("where", style)} id = ${String(id)} ${kw("returning", style)} *) ${kw("select", style)} * ${kw("from", style)} c`,
  },
  {
    loses: true,
    sql: (id, gap, style) =>
      `${kw("merge", style)}${gap}${kw("into", style)} t ${kw("using", style)} (${kw("select", style)} ${String(id)} ${kw("as", style)} id) s ${kw("on", style)} t.id = s.id ${kw("when", style)} ${kw("matched", style)} ${kw("then", style)} ${kw("delete", style)}`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} ${String(id)}) ${kw("select", style)} * ${kw("from", style)} c`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} 'delete from t') ${kw("select", style)} ${String(id)}`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} 'DELETE') ${kw("select", style)} ${String(id)}`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} ${String(id)} ${kw("as", style)} "Delete") ${kw("select", style)} "Delete" ${kw("from", style)} c`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} 1) ${kw("select", style)} ${String(id)} /* delete from t */`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} $q$delete from t$q$) ${kw("select", style)} ${String(id)}`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} $Q$ delete $q$ $Q$) ${kw("select", style)} ${String(id)}`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("with", style)}${gap}c ${kw("as", style)} (${kw("select", style)} $Q$ DELETE $Q$) ${kw("select", style)} ${String(id)}`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("merge", style)}${gap}${kw("into", style)} t ${kw("using", style)} (${kw("select", style)} ${String(id)} ${kw("as", style)} id) s ${kw("on", style)} t.id = s.id ${kw("when", style)} ${kw("matched", style)} ${kw("then", style)} ${kw("update", style)} ${kw("set", style)} id = t.id`,
  },
  {
    loses: false,
    sql: (id, gap, style) =>
      `${kw("merge", style)}${gap}${kw("into", style)} t ${kw("using", style)} (${kw("select", style)} ${String(id)} ${kw("as", style)} id) s ${kw("on", style)} t.id = s.id ${kw("when", style)} ${kw("not", style)} ${kw("matched", style)} ${kw("then", style)} ${kw("insert", style)} (id) ${kw("values", style)} (s.id)`,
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
      const seen = { run: 0, deleted: 0, kept: 0, skipped: 0, misses: 0, over: 0 };
      const property = fc.asyncProperty(
        fc.integer({ min: 0, max: ROW_SHAPES.length - 1 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 0, max: ROW_GAPS.length - 1 }),
        fc.constantFrom("lower" as const, "upper" as const, "capital" as const),
        async (shapeAt, id, gapAt, style) => {
          const shape = ROW_SHAPES[shapeAt];
          const text = shape?.sql(id, ROW_GAPS[gapAt] ?? " ", style) ?? "select 1";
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
            if (acted !== "unclassified") {
              seen.misses += 1;
              throw new Error(`miss: ${reason}`);
            }
          } else {
            seen.kept += 1;
            if (shape.loses) throw new Error(`kept a row: ${reason}`);
            if (acted !== "expand") {
              seen.over += 1;
              throw new Error(`over-refusal: ${reason}`);
            }
          }
        },
      );
      console.log(`class-guard delete differential: seed=${String(GATE_SEED)} (OKM_PROPERTY_SEED)`);
      const started = performance.now();
      try {
        await fc.assert(property, { seed: GATE_SEED, numRuns: gateRuns(200) });
      } finally {
        const seconds = (performance.now() - started) / 1000;
        console.log(
          `class-guard delete differential: ${JSON.stringify({ ...seen, seconds: Number(seconds.toFixed(1)) })}`,
        );
      }
      const seconds = (performance.now() - started) / 1000;
      expect(seen.deleted).toBeGreaterThanOrEqual(30);
      expect(seen.kept).toBeGreaterThanOrEqual(50);
      expect(seen.misses).toBe(0);
      expect(seen.over).toBe(0);
      expect(seconds).toBeLessThan(scaledBudget(20));
    });
  },
  300_000,
);
