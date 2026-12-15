/**
 * The class guard reads every spelling of a table name, and refuses an
 * `ALTER TABLE` whose head it cannot read. No database.
 */

import { expect, test } from "bun:test";

import { classFromStatement, dropsColumn } from "../src/dialects/ddl.js";
import type { MigrationClass, StepKind } from "../src/dialects/step-class.js";
import { actedClass } from "../src/tooling/migrate/acted-class.js";

type Action = {
  readonly text: string;
  /** The `-- kind:` line of the step, when it has one. */
  readonly kind?: StepKind;
  readonly class: MigrationClass | undefined;
  readonly drops: boolean;
};

/** The table name as PostgreSQL reads it, spelled many ways. */
const NAMES: readonly (readonly [string, string])[] = [
  ["plain", "t"],
  ["schema-qualified", "public.t"],
  ["quoted", '"t"'],
  ["quoted pair", '"public"."t"'],
  ["quoted with a dot, a space and a doubled quote", '"a.b ""c"" d"'],
  ["quoted with a comma and a parenthesis", '"a, (b)"'],
  ["unicode escape", 'U&"t"'],
  ["unicode escape with uescape", "U&\"d!0061t!+000061\" UESCAPE '!'"],
  ["unicode escape, schema-qualified", 'U&"public" . U&"t"'],
  ["spaces around the dot", '"public" . "t"'],
  ["space before the dot", '"public" ."t"'],
  ["space after the dot", '"public". "t"'],
  ["newline around the dot", '"public"\n.\n"t"'],
  ["tab around the dot", '"public"\t.\t"t"'],
  ["block comment before the dot", '"public"/* c */."t"'],
  ["block comments around the dot", '"public" /* c */ . /* d */ "t"'],
  ["line comment before the dot", '"public"-- c\n."t"'],
  ["if exists", 'if exists "t"'],
  ["only", 'only "public"."t"'],
  ["star", '"t" *'],
  ["star without a space", '"t"*'],
  ["if exists, only, a spaced name and a star", 'if exists only "public" . "t" *'],
  ["bare name that starts like a keyword", "iffy"],
  ["bare name that starts like only", "only_t"],
];

/**
 * An action, and the class of the statement once the name is read. An
 * `add column` with no kind line is both `add-column` and
 * `add-column-required`, and a `drop constraint` is two kinds of both classes,
 * so the SQL does not decide a class and the file's label stands: that is
 * `undefined`, for a plain name too.
 */
const ACTIONS: readonly Action[] = [
  { text: 'drop column "x"', class: "contract", drops: true },
  { text: 'drop "x"', class: "contract", drops: true },
  { text: 'drop column if exists "x" cascade', class: "contract", drops: true },
  { text: 'add column "y" integer, drop column "x"', class: "contract", drops: true },
  {
    text: 'add column "y" integer, drop column "x"',
    kind: "add-column",
    class: "contract",
    drops: true,
  },
  { text: 'add column "y" integer', class: undefined, drops: false },
  { text: 'add column "y" integer', kind: "add-column", class: "expand", drops: false },
  {
    text: 'add column if not exists "y" integer, add column "z" text',
    kind: "add-column",
    class: "expand",
    drops: false,
  },
  { text: 'alter column "x" set default 1', class: "expand", drops: false },
  { text: 'alter column "x" set default 1', kind: "set-default", class: "expand", drops: false },
  { text: 'drop constraint "c"', class: undefined, drops: false },
  { text: 'drop constraint "c"', kind: "drop-constraint", class: "contract", drops: false },
];

for (const [label, name] of NAMES) {
  test(`the class guard reads the table name: ${label}`, () => {
    for (const action of ACTIONS) {
      const statement = `alter table ${name} ${action.text}`;
      expect([
        statement,
        action.kind,
        classFromStatement(statement, action.kind),
        dropsColumn(statement),
      ]).toEqual([statement, action.kind, action.class, action.drops]);
    }
  });
}

test("a part ends where its quote ends, so the action may follow with no space", () => {
  for (const name of ['"t"', '"public"."t"', 'U&"t"', '"public" . "t"', "u&\"t\" uescape '!'"]) {
    expect(classFromStatement(`alter table ${name}drop column "x"`)).toBe("contract");
    expect(dropsColumn(`alter table ${name}drop column "x"`)).toBe(true);
    expect(classFromStatement(`alter table ${name}add column "y" integer`, "add-column")).toBe(
      "expand",
    );
    expect(dropsColumn(`alter table ${name}add column "y" integer`)).toBe(false);
  }
  expect(classFromStatement('alter table"t"drop column "x"')).toBe("contract");
});

test("the keywords and the name keep their case-folded and comment-free reading", () => {
  expect(classFromStatement('ALTER TABLE IF EXISTS ONLY "Public" . "T" DROP COLUMN "X"')).toBe(
    "contract",
  );
  expect(classFromStatement("alter/* c */table/* d */t drop/* e */column x")).toBe("contract");
  expect(dropsColumn("alter table t drop/**/column x")).toBe(true);
});

test("an ALTER TABLE whose head cannot be read is unclassified", () => {
  const unreadable = [
    "alter table",
    "alter table ",
    'alter table "t"',
    "alter table t",
    'alter table "t',
    'alter table "t drop column x',
    'alter table "" drop column x',
    'alter table "public".',
    'alter table "public"."" drop column x',
    "alter table . drop column x",
    "alter table .t drop column x",
    "alter table (t) drop column x",
    "alter table , drop column x",
    "alter table ; drop column x",
    'alter table U&"t drop column x',
    'alter table u&"t" uescape drop column x',
    "alter table u&\"t\" uescape 'ab' drop column x",
    'alter table u&"t" uescape \'! drop column x',
    "alter table if exists only",
  ];
  for (const statement of unreadable) {
    expect([statement, classFromStatement(statement)]).toEqual([statement, "unclassified"]);
    expect([statement, dropsColumn(statement)]).toEqual([statement, false]);
  }
});

test("a statement that is not an ALTER TABLE is not read as one", () => {
  expect(classFromStatement("alter tablet x drop column y")).toBeUndefined();
  expect(classFromStatement("alter index x rename to y")).toBe("contract");
  expect(classFromStatement("select 1")).toBeUndefined();
  expect(classFromStatement('alter table "t" add column "y" integer', "add-column")).toBe("expand");
});

test("apply acts on the stronger class for every spelling, with or without a kind", () => {
  for (const [label, name] of NAMES) {
    for (const kind of [undefined, "raw-sql", "add-column"] as const) {
      const sql = `alter table ${name} drop column "x"`;
      expect([
        label,
        kind,
        actedClass({ sql, class: "expand", ...(kind ? { kind } : {}) }),
      ]).toEqual([label, kind, "contract"]);
    }
  }
  const odd = 'alter table "public" /* c */ . . "t" drop column "x"';
  expect(actedClass({ sql: odd, class: "expand", kind: "add-column" })).toBe("unclassified");
});

test("only may take the name in parentheses", () => {
  for (const head of [
    'only ("public"."t")',
    'only ( "public" . "t" )',
    "only (t)",
    "only(t)",
    'if exists only ("t")',
    'only /* c */ ( /* d */ "t" /* e */ ) /* f */',
  ]) {
    const drop = `alter table ${head} drop column "x"`;
    expect([drop, classFromStatement(drop), dropsColumn(drop)]).toEqual([drop, "contract", true]);
    const add = `alter table ${head} add column "y" integer`;
    expect([add, classFromStatement(add, "add-column"), dropsColumn(add)]).toEqual([
      add,
      "expand",
      false,
    ]);
  }
  for (const head of ['only ("t"', 'only ("t" *)', '("t")', "only ()", 'only ("t" "u")']) {
    const drop = `alter table ${head} drop column "x"`;
    expect([drop, classFromStatement(drop)]).toEqual([drop, "unclassified"]);
  }
});

test("quoted names, strings and dollar tags hide comment markers from the guard", () => {
  const hidden = [
    'add column "x--" integer, drop column note',
    'add column "x--" integer,\n drop column note',
    'add column "a/*" integer, drop column note, add column "*/" integer',
    String.raw`add column x text default E'\'', drop column note`,
    String.raw`add column x text default E'a\'b', drop column note, add column y text default 'c'`,
    "add column x$a$ integer, drop column note, add column y$a$ integer",
    "add column x$q$ integer, drop note, add column z$q$ int",
    "add column x text default $$ -- $$, drop column note",
    String.raw`add column x text default U&'\0041', drop column note`,
    "/* a /* nested */ still a comment */ add column x integer, drop column note",
    "add column x integer /* c /* d */ e */, drop column note",
  ];
  for (const actions of hidden) {
    for (const name of ["t", '"okm016/*acct"', '"a--b"']) {
      const sql = `alter table ${name} ${actions}`;
      expect([sql, dropsColumn(sql)]).toEqual([sql, true]);
      expect([sql, actedClass({ sql, class: "expand", kind: "raw-sql" })]).toEqual([
        sql,
        "contract",
      ]);
    }
  }
  // The same spellings with no drop stay expand.
  const sql = String.raw`alter table "a--b" add column "x--" integer, add column x text default E'\'', add column y$a$ int`;
  expect(dropsColumn(sql)).toBe(false);
  expect(classFromStatement(sql, "add-column")).toBe("expand");
});

test("an ALTER TABLE that ends inside a quote, a comment, or a dollar quote is unclassified", () => {
  const quoted = [
    'alter table t add column x integer, drop column note, add column "y',
    "alter table t add column x text default 'open, drop column note",
    String.raw`alter table t add column x text default E'open\', drop column note`,
    "alter table t add column x text default $a$ open, drop column note",
  ];
  const commented = [
    "alter table t add column x integer /* open, drop column note",
    "alter table t /* a /* b */ open drop column note",
  ];
  for (const sql of [...quoted, ...commented]) {
    expect([sql, classFromStatement(sql, "add-column")]).toEqual([sql, "unclassified"]);
  }
  // `sqlStatements` already drops an open comment from the tail it hands to apply, and
  // PostgreSQL rejects the whole step at parse time. An open quote stays in the tail.
  for (const sql of quoted) {
    expect([sql, actedClass({ sql, class: "expand", kind: "add-column" })]).toEqual([
      sql,
      "unclassified",
    ]);
  }
});

test("dollar tags that differ only by case stay one string for the guard", () => {
  const drops = [
    `alter table "public"."t" add column x text default $Q$ $q$ $Q$, drop column note`,
    `alter table "public"."t" add column x text default $q$ $Q$ $q$, drop column note`,
    `alter table "public"."t" add column x text default $Tag$ $tag$ $Tag$, drop column note`,
    `alter table "public"."t" add column x text default $Q$ $q$ $Q$, drop note`,
    `ALTER TABLE "public"."t" ADD COLUMN x TEXT DEFAULT $Q$ $q$ $Q$, DROP COLUMN note`,
  ];
  for (const sql of drops) {
    expect([sql, dropsColumn(sql), classFromStatement(sql)]).toEqual([sql, true, "contract"]);
    expect(actedClass({ sql, class: "expand", kind: "raw-sql" })).toBe("contract");
  }
  const kept = `alter table "public"."t" add column x text default $Q$ $q$, drop column note $Q$`;
  expect([kept, dropsColumn(kept), classFromStatement(kept, "add-column")]).toEqual([
    kept,
    false,
    "expand",
  ]);
  expect(actedClass({ sql: kept, class: "expand", kind: "add-column" })).toBe("expand");
});

test("a WITH or MERGE that deletes at the top level is unclassified", () => {
  const refused = [
    "with c as (select 1) delete from t",
    "with c as (delete from t returning *) select 1",
    "WITH c AS (SELECT 1) DELETE FROM ONLY t",
    "merge into t using s on t.id = s.id when matched then delete",
    "MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE",
    "with c as (select 1) /* keep */ delete from t",
  ];
  for (const sql of refused) {
    expect([sql, classFromStatement(sql)]).toEqual([sql, "unclassified"]);
    expect([sql, actedClass({ sql, class: "expand", kind: "raw-sql" })]).toEqual([
      sql,
      "unclassified",
    ]);
  }
  const kept = [
    "with c as (select 1) select * from c",
    "with c as (select 'delete') select 1",
    "with c as (select 1) select 'delete from t'",
    "with c as (select 1) select 1 -- delete from t\n",
    "with c as (select 1) select 1 /* delete from t */",
    "with c as (select $$delete from t$$) select 1",
    "with c as (select $q$delete from t$q$) select 1",
    "merge into t using s on true when matched then update set id = 1",
    "merge into t using s on true when not matched then insert (id) values (1)",
    "with c as (select E'delete') select 1",
  ];
  for (const sql of kept) {
    expect([sql, classFromStatement(sql)]).toEqual([sql, undefined]);
    expect([sql, actedClass({ sql, class: "expand", kind: "raw-sql" })]).toEqual([sql, "expand"]);
  }
});
