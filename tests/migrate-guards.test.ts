/**
 * Class claims, and the history gaps apply can see without a SQL hash.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema } from "../src/dialects/pg/index.js";
import { lintPlan } from "../src/tooling/migrate/lint.js";
import { appliedHistoryGap } from "../src/tooling/migrate/applied-history.js";
import { actedClass } from "../src/tooling/migrate/acted-class.js";
import { parsePlan } from "../src/tooling/migrate/plan.js";

const DROP = "alter table notes drop column name";

test("an unknown class names the file, the line, and the three values", () => {
  const error = catchPlan("-- class: contarct\n-- name: bad\n");
  expect(error).toBeInstanceOf(OkmError);
  if (!(error instanceof OkmError)) return;
  expect(error.code).toBe("OKM1953");
  expect(error.message).toContain("0002_drop.sql");
  expect(error.message).toContain("line 1");
  expect(error.message).toContain("expand, contract, or unclassified");
  expect(error.message).toContain("contarct");
});

test("a misspelled step class is refused on that line", () => {
  const error = catchPlan(`-- class: contract\n-- name: drop\n\n-- class: contarct\n${DROP};\n`);
  expect(error).toBeInstanceOf(OkmError);
  if (!(error instanceof OkmError)) return;
  expect(error.code).toBe("OKM1953");
  expect(error.message).toContain("line 4");
});

test("a step labelled expand whose SQL drops a column stays contract", () => {
  const plan = parsePlan(
    [
      "-- class: expand",
      "-- name: drop",
      "",
      "-- class: expand",
      "-- kind: drop-column",
      "-- action: ddl",
      `${DROP};`,
      "",
    ].join("\n"),
    "0002_drop.sql",
  );
  expect(plan.steps[0]?.class).toBe("expand");
  expect(plan.class).toBe("expand");
  const step = plan.steps[0];
  if (step === undefined) throw new Error("missing step");
  expect(actedClass(step)).toBe("contract");
});

test("an explicit raw-sql kind does not hide a drop", () => {
  const plan = parsePlan(
    [
      "-- class: expand",
      "-- name: drop",
      "",
      "-- class: expand",
      "-- kind: raw-sql",
      `${DROP};`,
      "",
    ].join("\n"),
  );
  const labelled = plan.steps[0];
  if (labelled === undefined) throw new Error("missing step");
  expect(labelled.class).toBe("expand");
  expect(labelled.kind).toBe("raw-sql");
  expect(actedClass(labelled)).toBe("contract");
  const undecided = parsePlan(
    "-- class: expand\n-- name: read\n\n-- class: expand\n-- kind: raw-sql\nselect 1;\n",
  );
  const read = undecided.steps[0];
  if (read === undefined) throw new Error("missing step");
  expect(actedClass(read)).toBe("expand");
});

test("a headerless statement stays unclassified, and expand SQL stays expand", () => {
  const raw = parsePlan("-- class: expand\n-- name: raw\n\ncreate table notes (id integer);\n");
  const headerless = raw.steps[0];
  if (headerless === undefined) throw new Error("missing step");
  expect(headerless.class).toBe("unclassified");
  expect(actedClass(headerless)).toBe("unclassified");
  const dropped = parsePlan(
    "-- class: expand\n-- name: raw\n\nalter table notes drop column name;\n",
  );
  const bareDrop = dropped.steps[0];
  if (bareDrop === undefined) throw new Error("missing step");
  expect(actedClass(bareDrop)).toBe("unclassified");
  const labelled = parsePlan(
    "-- class: expand\n-- name: add\n\n-- class: expand\n-- kind: create-table\ncreate table notes (id integer);\n",
  );
  expect(labelled.steps[0]?.class).toBe("expand");
});

test("history gaps leave an ahead id and a sibling number alone", () => {
  expect(appliedHistoryGap(["0001_init"], ["0009_future"])).toBeUndefined();
  expect(appliedHistoryGap(["0001_init"], ["0002_add"])).toBeUndefined();
  expect(appliedHistoryGap(["0001_init", "0002_add"], ["provisioned@0002_add"])).toBeUndefined();
  expect(appliedHistoryGap(["0001_init"], ["restamp-1", "0001_init"])).toBeUndefined();
  expect(appliedHistoryGap(["0002_a", "0002_b"], ["0002_b"])).toBeUndefined();
  expect(appliedHistoryGap(["0001_init", "0003_next"], ["0001_init", "0002_gone"])).toEqual({
    kind: "missing",
    id: "0002_gone",
  });
  expect(
    appliedHistoryGap(["0001_init", "0001b_early", "0002_add"], ["0001_init", "0002_add"]),
  ).toEqual({
    kind: "order",
    id: "0001b_early",
    applied: "0002_add",
  });
});

/** One step labelled `expand` with the given SQL and kind line. */
function labelled(sql: string, kind?: string): ReturnType<typeof actedClass> {
  const plan = parsePlan(
    [
      "-- class: expand",
      "-- name: x",
      "",
      "-- class: expand",
      ...(kind === undefined ? [] : [`-- kind: ${kind}`]),
      `${sql};`,
      "",
    ].join("\n"),
  );
  const found = plan.steps[0];
  if (found === undefined) throw new Error("missing step");
  return actedClass(found);
}

const COLUMN_DROPS = [
  'alter table "public"."t" add column "x" integer, drop column "note"',
  'alter table "public"."t" drop "note"',
  'alter table "public"."t" drop column "note"',
  'alter table "public"."t" drop column if exists "note"',
  'alter table "public"."t" drop "note" cascade',
  'alter table "public"."t" drop column "note", add column "x" integer',
  'alter table only "public"."t" drop "note"',
  'alter table if exists only "public"."t" drop if exists "note"',
  'alter table "a b"."odd . name" drop "x , y"',
  'alter table "public"."t" add column "x" numeric(10, 2) default 1, drop column "note"',
  'alter table "public"."t" add column "x" text default \'a, drop column b\', drop column "note"',
  "alter table public.t drop identity",
  'alter table "public"."t" /* drop constraint */ drop "note"',
  "alter table t add column a integer; alter table t drop column b",
  "select 1; alter table t drop note",
];

test("every shape of a column drop is contract under every expand label", () => {
  for (const sql of COLUMN_DROPS) {
    for (const kind of [undefined, "raw-sql", "add-column", "drop-column"]) {
      expect([sql, kind, labelled(sql, kind)]).toEqual([sql, kind, "contract"]);
    }
  }
});

test("a statement with no column drop in its action list stays expand", () => {
  for (const sql of [
    'alter table "public"."t" add column "x" integer, alter column "y" set default 1',
    'alter table "public"."t" drop constraint "c", alter column "z" drop not null',
    'alter table "public"."t" drop constraint "c", alter column "z" drop expression',
    "alter table t add column x text default 'drop column y'",
    'alter table t add column "drop column" integer',
    "alter table t add constraint c unique (a, b), add column x integer",
    "select 1",
  ]) {
    for (const kind of [undefined, "raw-sql", "add-column"]) {
      expect([sql, kind, labelled(sql, kind)]).toEqual([sql, kind, "expand"]);
    }
  }
});

test("a drop that is not a column drop keeps the class the planner gives it", () => {
  const empty = schema({ tables: [] }).catalog;
  for (const sql of [
    'alter table t drop constraint "c"',
    "alter table t alter column y drop default",
    "alter table t alter column z drop not null",
  ]) {
    const plan = parsePlan(
      `-- class: expand\n-- name: x\n\n-- class: expand\n-- kind: raw-sql\n${sql};\n`,
    );
    expect(lintPlan(plan, empty, empty).map((item) => item.code)).not.toContain("OKM1512");
  }
  expect(labelled("alter table t alter column y drop default", "raw-sql")).toBe("contract");
  expect(labelled("alter table t alter column z drop not null", "raw-sql")).toBe("expand");
});

test("delete and truncate are at least unclassified, and a read or a write is not", () => {
  for (const sql of [
    "delete from t",
    "truncate t",
    "truncate table only t",
    "delete from t where id = 1",
  ]) {
    expect([sql, labelled(sql, "raw-sql")]).toEqual([sql, "unclassified"]);
    expect([sql, labelled(sql)]).toEqual([sql, "unclassified"]);
  }
  for (const sql of ["select 1", "insert into t values (1)", "vacuum t"]) {
    expect([sql, labelled(sql, "raw-sql")]).toEqual([sql, "expand"]);
  }
});

test("a drop that no step kind matches is at least unclassified", () => {
  for (const sql of [
    "drop schema s cascade",
    "drop schema if exists s",
    "drop owned by r",
    "drop role r",
    "drop rule r on t",
    "select 1; drop schema s cascade",
  ]) {
    for (const kind of [undefined, "raw-sql", "add-column"]) {
      expect([sql, kind, labelled(sql, kind)]).toEqual([sql, kind, "unclassified"]);
    }
  }
});

test("every drop the planner emits keeps the class its kind gives it", () => {
  const kept: readonly (readonly [string, "contract" | "expand"])[] = [
    ["drop table t", "contract"],
    ["drop table if exists s.t cascade", "contract"],
    ["drop view v", "contract"],
    ["drop materialized view v", "contract"],
    ["drop index i", "contract"],
    ["drop index concurrently if exists i", "contract"],
    ["drop trigger tr on t", "contract"],
    ["drop event trigger et", "contract"],
    ["drop type ty", "contract"],
    ["drop domain d", "contract"],
    ["drop sequence q", "contract"],
    ["drop function f()", "contract"],
    ["drop procedure p()", "contract"],
    ["drop policy p on t", "contract"],
    ["drop extension e", "contract"],
  ];
  for (const [sql, expected] of kept) {
    for (const kind of [undefined, "raw-sql"]) {
      expect([sql, kind, labelled(sql, kind)]).toEqual([sql, kind, expected]);
    }
  }
});

test("a DO block and dynamic SQL are not read", () => {
  expect(labelled("do $$ begin alter table t drop column x; end $$", "raw-sql")).toBe("expand");
  expect(labelled("select format('alter table t drop column %I', 'x')", "raw-sql")).toBe("expand");
});

test("OKM1512 reads the same column drops as the class", () => {
  const empty = schema({ tables: [] }).catalog;
  for (const sql of COLUMN_DROPS.slice(0, 11)) {
    const plan = parsePlan(
      `-- class: expand\n-- name: x\n\n-- class: expand\n-- kind: raw-sql\n${sql};\n`,
    );
    const codes = lintPlan(plan, empty, empty).map((item) => item.code);
    expect([sql, codes.includes("OKM1512")]).toEqual([sql, true]);
  }
  const harmless = parsePlan(
    "-- class: expand\n-- name: x\n\n-- class: expand\n-- kind: raw-sql\nalter table t add column x integer, alter column y set default 1;\n",
  );
  expect(lintPlan(harmless, empty, empty).map((item) => item.code)).not.toContain("OKM1512");
});

test("OKM1512 reads every statement of a step, as the class does", () => {
  const empty = schema({ tables: [] }).catalog;
  const codes = (sql: string) =>
    lintPlan(
      parsePlan(`-- class: expand\n-- name: x\n\n-- class: expand\n-- kind: raw-sql\n${sql};\n`),
      empty,
      empty,
    ).map((item) => item.code);
  const dropping = "alter table t add column a integer; alter table t drop column b";
  expect(codes(dropping)).toContain("OKM1512");
  expect(labelled(dropping, "raw-sql")).toBe("contract");
  const harmless = "alter table t add column a integer; alter table t alter column b set default 1";
  expect(codes(harmless)).not.toContain("OKM1512");
  expect(labelled(harmless, "raw-sql")).toBe("expand");
  expect(codes("select 'a;b', 1; select 2")).not.toContain("OKM1512");
});

function catchPlan(text: string): unknown {
  try {
    parsePlan(text, "0002_drop.sql");
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
}
