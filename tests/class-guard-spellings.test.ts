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
