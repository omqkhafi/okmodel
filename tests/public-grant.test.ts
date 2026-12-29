/**
 * A migration may take PUBLIC off what it makes itself, and nothing else needs no flag.
 *
 * The counter table of a scoped `sequence()` is created and revoked from PUBLIC in one
 * migration, and `okm push` of that schema asked for `--allow-protected` (OKM1850). So did the
 * revoke on a `security: "definer"` routine, which every plan of one ends with.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { assertPublicGrant, madeBefore } from "../src/tooling/migrate/public-grant.js";
import type { PlanStep } from "../src/tooling/migrate/plan.js";

const REVOKE = 'revoke all on table "public"."okm_ctr_doc_no" from public';

/** What the last statement is told, after the earlier ones of the same migration. */
function last(...sql: string[]): string | undefined {
  const steps = sql.map((text, index) => ({ index, step: { sql: text } as PlanStep }));
  const statement = sql.at(-1) ?? "";
  return refused(() => assertPublicGrant(statement, false, madeBefore(steps, sql.length - 1)));
}

function refused(run: () => void): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof OkmError ? error.message : String(error);
  }
  return undefined;
}

const create = (name: string, args: string, word = "function"): string =>
  `create ${word} ${name}(${args}) returns integer language sql as $okm$select 1$okm$`;
const revoke = (name: string, args: string, word = "function"): string =>
  `revoke execute on ${word} ${name}(${args}) from public`;

test("a revoke from PUBLIC on a table an earlier step created needs no flag", () => {
  expect(last('create table "public"."okm_ctr_doc_no" (id int)', REVOKE)).toBeUndefined();
});

test("a revoke from PUBLIC on a table that already exists is OKM1850", () => {
  expect(last('create table "public"."other" (id int)', REVOKE)).toBe(
    'This statement revokes a privilege on table "public"."okm_ctr_doc_no" from PUBLIC. It needs --allow-protected.',
  );
});

test("a grant to PUBLIC on what the migration created is still OKM1850", () => {
  expect(
    last(
      'create table "public"."okm_ctr_doc_no" (id int)',
      'grant select on table "public"."okm_ctr_doc_no" to public',
    ),
  ).toContain('grants a privilege on table "public"."okm_ctr_doc_no" to PUBLIC');
  expect(
    last(create('"public"."up"', ""), 'grant execute on function "public"."up"() to public'),
  ).toContain('grants a privilege on function "public"."up"() to PUBLIC');
});

test.each([
  ["a function", create('"public"."up"', '"x" text'), revoke('"public"."up"', "text")],
  [
    "a replaced function",
    create('"public"."up"', '"x" text').replace("create", "create or replace"),
    revoke('"public"."up"', "text"),
  ],
  [
    "a procedure",
    create('"public"."sweep"', '"n" integer', "procedure"),
    revoke('"public"."sweep"', "integer", "procedure"),
  ],
  [
    "names that need quotes",
    create('"My App"."Needs ""Quotes"""', '"Big Arg" "My App"."Mood"'),
    revoke('"My App"."Needs ""Quotes"""', '"My App"."Mood"'),
  ],
  [
    "modes, defaults, and a type of two words",
    create(
      "public.f",
      `a in double precision default 1, b out text, variadic c numeric(10,2)[] default '{1,2}'`,
    ),
    revoke('"public"."f"', "double precision, numeric(10,2)[]"),
  ],
  [
    "unnamed arguments",
    create("public.f", "text, timestamp with time zone"),
    revoke("public.f", "text, timestamp with time zone"),
  ],
  ["revoke all", create("public.f", ""), "revoke all on function public.f() from public;"],
])("the revoke of %s the migration made needs no flag", (_, made, statement) => {
  expect(last(made, statement)).toBeUndefined();
});

test.each([
  ["another overload", create('"public"."up"', '"x" text'), revoke('"public"."up"', "integer")],
  ["another schema", create('"app"."up"', ""), revoke('"public"."up"', "")],
  ["another case of the name", create('"public"."Up"', ""), revoke('"public"."up"', "")],
  ["a procedure of that name", create("public.up", "", "procedure"), revoke("public.up", "")],
  ["no schema", create("up", ""), revoke("up", "")],
  [
    "two routines",
    create("public.up", ""),
    "revoke execute on function public.up(), public.old() from public",
  ],
  [
    "a second statement",
    create("public.up", ""),
    `${revoke("public.up", "")}; grant select on notes to public`,
  ],
  [
    "a second revoke",
    create("public.up", ""),
    `${revoke("public.up", "")}; ${revoke("public.old", "")}`,
  ],
  ["a refresh helper made earlier", "select 1", revoke('"public"."okm_refresh_totals"', "")],
])("a revoke after %s is OKM1850", (_, made, statement) => {
  expect(last(made, statement)).toContain("revokes a privilege on");
});

test("a default privilege may take EXECUTE from PUBLIC, and may not give it", () => {
  const head = 'alter default privileges for role "owner" in schema "public"';
  expect(last(`${head} revoke execute on functions from public`)).toBeUndefined();
  expect(last(`${head} grant execute on functions to public`)).toContain(
    "grants a privilege on default privileges on functions to PUBLIC",
  );
  expect(last(`${head} revoke select on tables from public`)).toContain(
    "revokes a privilege on default privileges on tables from PUBLIC",
  );
});

test("--allow-protected passes any PUBLIC statement", () => {
  expect(refused(() => assertPublicGrant(REVOKE, true))).toBeUndefined();
});
