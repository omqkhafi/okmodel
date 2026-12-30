/**
 * The name a grant gives a function, taken apart and put in a statement, without a database.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { schema, sql, t } from "../src/dialects/pg/index.js";
import { readRoutineGrant, routineGrantName } from "../src/dialects/pg/role/grant-name.js";
import { attachRoles } from "../src/dialects/pg/role/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const NAMES: readonly (readonly [string, string, readonly string[]])[] = [
  ["lab()", "lab", []],
  ["lab(integer)", "lab", ["integer"]],
  ["lab(varchar(20))", "lab", ["varchar(20)"]],
  ["lab(numeric(10,2),text)", "lab", ["numeric(10,2)", "text"]],
  ["lab(varchar(20)[],numeric(10, 2)[])", "lab", ["varchar(20)[]", "numeric(10, 2)[]"]],
  ["lab(double precision,integer)", "lab", ["double precision", "integer"]],
  ['lab("odd(3)","a,b"[],"public"."x""(")', "lab", ['"odd(3)"', '"a,b"[]', '"public"."x""("']],
  ["odd(1)(integer)", "odd(1)", ["integer"]],
];

for (const [text, name, argTypes] of NAMES) {
  test(`${text} is ${name} with ${String(argTypes.length)} arguments`, () => {
    expect(readRoutineGrant(text)).toEqual({ name, argTypes });
    expect(routineGrantName({ name, argTypes })).toBe(text);
  });
}

test("a name with no parentheses has no arguments", () => {
  expect(readRoutineGrant("lab")).toEqual({ name: "lab", argTypes: [] });
});

function granted(returns: ReturnType<typeof t.integer> | ReturnType<typeof t.text>): Catalog {
  const lab = fn("lab", {
    arguments: [
      { name: "x", type: t.varchar(20) },
      { name: "n", type: t.numeric(10, 2) },
      { name: "a", type: t.varchar(20).array() },
      { name: "at", type: t.timestamp() },
    ],
    returns,
    language: "sql",
    body: sql`select 1`,
  });
  return attachRoles(schema({ tables: [], functions: [lab] }).catalog, {
    migration: { name: "n_mig" },
    app: { name: "n_app" },
  });
}

const GRANT =
  'grant execute on function "public"."lab"(character varying,numeric,character varying[],timestamp without time zone) to "n_app"';

function grants(before: Catalog, after: Catalog): readonly string[] {
  return planMigration({ before, after, name: "grants" })
    .steps.map((step) => step.sql)
    .filter((text) => text.startsWith("grant execute"));
}

test("the statement names the types the server knows, and the stored catalog does not change", () => {
  const after = granted(t.integer());
  expect(grants(catalog([]), after)).toEqual([GRANT]);
  // The hash an earlier release stored for this catalog.
  expect(catalogHash(after)).toBe(
    "9a462dee2417985add44047d9fb41d193e00037f10d6e093976fe4704f0ddaae",
  );
  expect(planMigration({ before: after, after, name: "again" }).steps).toEqual([]);
});

test("a function that is dropped and created again is granted again", () => {
  expect(grants(granted(t.integer()), granted(t.text()))).toEqual([GRANT]);
});
