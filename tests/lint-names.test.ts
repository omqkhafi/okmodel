/**
 * Lint name readers through the shared lexer.
 *
 * Each family is one rule that used to take a name with `\S+`. A quoted name
 * holds a space. A spaced name has a comment, which the statement splitter
 * turns into spaces, between schema and table. `only (...)` is a relation.
 */

import { expect, test } from "bun:test";

import type { Catalog } from "../src/contracts/catalog/types.js";
import "../src/dialects/pg/policy.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { lintPlan } from "../src/tooling/migrate/lint.js";
import { parsePlan } from "../src/tooling/migrate/plan.js";

const QUOTED = '"my table"';
const SPACED = '"app" /* c */ . "tasks"';
const ONLY = 'only ("my table")';

function codes(sql: string, catalog?: Catalog): readonly string[] {
  const empty = schema({ tables: [] }).catalog;
  const source = catalog ?? empty;
  return lintPlan(parsePlan(`-- name: names\n\n${sql}\n`), source, source).map((item) => item.code);
}

function codesOf(statements: readonly string[], catalog?: Catalog): readonly string[] {
  const empty = schema({ tables: [] }).catalog;
  const source = catalog ?? empty;
  const text = statements.map((sql) => `-- class: expand\n\n${sql};\n`).join("\n");
  return lintPlan(parsePlan(text), source, source).map((item) => item.code);
}

test("alter table, drop type, and validate read a spaced name and a quoted name", () => {
  for (const tableName of [QUOTED, SPACED, ONLY]) {
    expect(codes(`alter table ${tableName} rename column "title" to "name"`)).toContain("OKM1519");
    expect(codes(`alter table ${tableName} rename to "notes"`)).toContain("OKM1523");
    expect(codes(`alter table ${tableName} alter column "my col" drop default`)).toContain(
      "OKM1526",
    );
    expect(codes(`alter table ${tableName} alter column "my col" type integer`)).toContain(
      "OKM1524",
    );
    expect(codes(`alter table ${tableName} validate constraint "my check"`)).toContain("OKM1531");
  }
  expect(codes('drop type "my type"')).toContain("OKM1513");
  expect(codes('drop type if exists "app" /* c */ . "color"')).toContain("OKM1513");
  expect(codes('alter domain "my type" validate constraint "c"')).toContain("OKM1531");
  expect(codes('alter domain "app" /* c */ . "label" validate constraint "c"')).toContain(
    "OKM1531",
  );
});

test("a validate on a table this migration created stays quiet when the name is quoted or spaced", () => {
  for (const [created, checked] of [
    ['create table "my table" ("id" int)', 'alter table "my table" validate constraint "c"'],
    [
      'create table "app" . "tasks" ("id" int)',
      'alter table "app" /* c */ . "tasks" validate constraint "c"',
    ],
    ['create table only_note ("id" int)', 'alter table only ("only_note") validate constraint "c"'],
  ] as const) {
    expect(codesOf([created, checked])).not.toContain("OKM1531");
  }
  expect(
    codesOf([
      'create table "my table" ("id" int)',
      'insert into "my table" ("id") values (1)',
      'alter table "my table" validate constraint "c"',
    ]),
  ).toContain("OKM1531");
  expect(
    codesOf([
      'create table "my table" ("id" int)',
      'update only ("my table") set "id" = 1',
      'alter table "my table" validate constraint "c"',
    ]),
  ).toContain("OKM1531");
  expect(
    codesOf([
      'create table "my table" ("id" int)',
      'delete from only ("my table")',
      'alter table "my table" validate constraint "c"',
    ]),
  ).toContain("OKM1531");
  expect(
    codesOf([
      'create table "app" . "tasks" ("id" int)',
      'insert into "public" . "tasks" ("id") values (1)',
      'alter table "app" . "tasks" validate constraint "c"',
    ]),
  ).not.toContain("OKM1531");
  expect(
    codesOf([
      'create table "my table" as select 1 as id',
      'alter table "my table" validate constraint "c"',
    ]),
  ).toContain("OKM1531");
});

test("a not-null check with a quoted column is the floor, not OKM1531", () => {
  expect(
    codesOf([
      'alter table "my table" add constraint "c" check ("my col" is not null) not valid',
      'alter table "my table" validate constraint "c"',
    ]),
  ).not.toContain("OKM1531");
});

test("rules that need the table read a spaced name and a quoted name", () => {
  const tasks = schema({ tables: [table("tasks", { id: t.identity(), title: t.text() })] }).catalog;
  const guarded = schema({
    tables: [
      table(
        "tasks",
        { id: t.identity(), title: t.text() },
        { policies: () => ({ read: { for: "select", using: true } }) },
      ),
    ],
  }).catalog;
  for (const tableName of ['"tasks"', '"public" /* c */ . "tasks"', 'only ("tasks")']) {
    expect(codes(`alter table ${tableName} add column "note" text not null`, tasks)).toContain(
      "OKM1525",
    );
    expect(
      codes(`alter table ${tableName} add column if not exists "note" text not null`, tasks),
    ).toContain("OKM1525");
    expect(codes(`alter table ${tableName} alter column "title" set not null`, tasks)).toContain(
      "OKM1537",
    );
    expect(
      codes(`alter table ${tableName} add constraint "my key" unique ("title")`, tasks),
    ).toContain("OKM1528");
    expect(codes(`create index "i" on ${tableName} ("title")`, tasks)).toContain("OKM1534");
    expect(codes(`create unique index "i" on ${tableName} ("title")`, tasks)).toContain("OKM1529");
  }
  expect(codes('alter table "tasks" alter column "my col" set not null', tasks)).toContain(
    "OKM1537",
  );
  for (const tableName of ['"tasks"', '"public" /* c */ . "tasks"', 'only ("tasks")']) {
    expect(codes(`alter table ${tableName} owner to "other"`, guarded)).toContain("OKM1550");
    expect(codes(`create policy "my policy" on ${tableName} using (true)`, guarded)).toContain(
      "OKM1550",
    );
  }
  expect(codes('create policy "my policy" on "other" using (true)', guarded)).not.toContain(
    "OKM1550",
  );
  expect(codes('alter table "other" owner to "x"', guarded)).not.toContain("OKM1550");
});
