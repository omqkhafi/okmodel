/**
 * A migration may take PUBLIC off what it makes itself, and nothing else needs no flag.
 *
 * The counter table of a scoped `sequence()` is created and revoked from PUBLIC in one
 * migration, and `okm push` of that schema asked for `--allow-protected` (OKM1850). So did the
 * revoke on a `security: "definer"` routine, which every plan of one ends with.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { decodeUnicodeNames } from "../src/dialects/sql-scan.js";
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

test.each([
  ["quoted", 'grant select on t to "public"'],
  ["quoted, no space", 'grant select on "t"to"public"'],
  ["upper case", "GRANT SELECT ON t TO PUBLIC"],
  ["last in a list", "grant select on t to app, public"],
  ["first in a list, quoted", 'grant select on t to "public", app with grant option'],
  ["between two roles", 'grant select on t to "a, b", "public" , app'],
  ["after group", "grant select on t to group public"],
  ["after group in a list", 'grant select on t to group app, group "public"'],
  ["after a comment", 'grant select on t to /* all */ "public"'],
  ["on a schema named public", 'grant usage on schema public to "public"'],
  ["as a default privilege", 'alter default privileges grant select on tables to "public"'],
  [
    "as a default privilege of a role",
    'alter default privileges for role "o" in schema "public" grant select on tables to app, "public"',
  ],
  ["inside create schema", 'create schema s create table t (id int) grant select on t to "public"'],
  ["in a second statement", 'select 1; grant select on t to "public"'],
  ["in a do block", 'do $$ begin if true then grant select on t to "public"; end if; end $$'],
  [
    "in a string a do block runs",
    "do $$ begin execute 'grant select on ' || 't' || ' to public'; end $$",
  ],
])("a grant to PUBLIC is OKM1850: %s", (_, statement) => {
  expect(last(statement)).toMatch(/^This statement grants a privilege on .+ to PUBLIC\./);
});

test.each([
  ["quoted", 'revoke select on t from "public"'],
  ["in a list", "revoke select on t from app, public"],
  ["after group", 'revoke select on t from group "public" cascade'],
  ["the grant option", 'revoke grant option for select on t from "public"'],
])("a revoke from PUBLIC is OKM1850: %s", (_, statement) => {
  expect(last(statement)).toBe(
    "This statement revokes a privilege on t from PUBLIC. It needs --allow-protected.",
  );
});

test.each([
  ["a role named PUBLIC in quotes", 'grant select on t to "PUBLIC"'],
  ["a revoke from that role", 'revoke select on t from "PUBLIC"'],
  ["a longer role name", 'grant select on t to public_reader, "public reader"'],
  ["a schema named public", "grant usage on schema public to app"],
  ["a table in it", 'grant select on "public"."t" to app'],
  ["a revoke on a table in it", 'revoke select on "public"."t" from app'],
  ["a table named public", "grant select on public to app"],
  ["a name that holds the words", 'grant select on "x to public" to app'],
  ["a line comment", "grant select on t to app -- not to public"],
  ["a block comment", "grant select on t to app /* , public */"],
  ["a string", "comment on table t is 'grant select on t to public'"],
  ["a string beside a grant", "grant select on t to app; select 'to public'"],
  ["a query on the schema", 'grant select on t to app; select * from public.t, "public"."u"'],
  [
    "a default privilege in it",
    "alter default privileges in schema public grant select on tables to app",
  ],
])("%s is no change to PUBLIC", (_, statement) => {
  expect(last(statement)).toBeUndefined();
});

test('a revoke from "public" follows the rule of the bare word', () => {
  const quoted = (statement: string): string => statement.replace(/public$/, '"public"');
  expect(last('create table "public"."okm_ctr_doc_no" (id int)', quoted(REVOKE))).toBeUndefined();
  expect(last(quoted(REVOKE))).toContain("revokes a privilege on");
  expect(last(create("public.up", ""), quoted(revoke("public.up", "")))).toBeUndefined();
  expect(last(create("public.up", ""), quoted(revoke("public.old", "")))).toContain(
    "revokes a privilege on function public.old() from PUBLIC",
  );
  expect(
    last('alter default privileges revoke execute on functions from "public"'),
  ).toBeUndefined();
  expect(last(create("public.up", ""), `${revoke("public.up", "")}, app`)).toContain(
    "revokes a privilege on",
  );
});

test("--allow-protected passes any PUBLIC statement", () => {
  expect(refused(() => assertPublicGrant(REVOKE, true))).toBeUndefined();
});

/** PUBLIC as a `U&"..."` name, which PostgreSQL reads as `"public"`. */
const HIDDEN = [
  'U&"p\\0075blic"',
  'u&"p\\+000075blic"',
  "U&\"p!0075blic\" uescape '!'",
  "U&\"p!+000075blic\" /* c */ UESCAPE /* d */ '!'",
  'U&"public"',
] as const;

/** The statement shapes a grant or a revoke stands in. */
const SHAPES: readonly (readonly [string, (role: string) => string])[] = [
  ["a grant", (role) => `grant select on "public"."inv" to ${role}`],
  ["a revoke", (role) => `revoke select on "public"."inv" from ${role}`],
  ["a grant in a list", (role) => `grant select on inv to reader, ${role}`],
  ["a grant in a do block", (role) => `do $$ begin grant select on inv to ${role}; end $$`],
  ["a revoke in a do block", (role) => `do $$ begin revoke select on inv from ${role}; end $$`],
  [
    "an execute in a do block",
    (role) =>
      `do $$ begin execute 'revoke select on inv from ${role.replaceAll("'", "''")}'; end $$`,
  ],
  [
    "a default grant",
    (role) => `alter default privileges in schema public grant select on tables to ${role}`,
  ],
  [
    "a default revoke",
    (role) => `alter default privileges in schema public revoke select on tables from ${role}`,
  ],
];

test.each(SHAPES)("%s names PUBLIC however it is spelled", (_label, sql) => {
  for (const role of HIDDEN) {
    expect(
      refused(() => assertPublicGrant(sql(role), false)),
      sql(role),
    ).toContain("PUBLIC");
    expect(
      refused(() => assertPublicGrant(sql(role), true)),
      sql(role),
    ).toBeUndefined();
  }
});

test.each(SHAPES)("%s to a role that only looks like PUBLIC needs no flag", (_label, sql) => {
  for (const role of [
    "publicx",
    '"PUBLIC"',
    'U&"PUBLIC"',
    'U&"publi\\0063x"',
    'U&"p\\\\0075blic"',
  ]) {
    expect(
      refused(() => assertPublicGrant(sql(role), false)),
      sql(role),
    ).toBeUndefined();
  }
});

test.each([
  'U&"p\\00zz"',
  'U&"p\\007"',
  'U&"p\\D800"',
  'U&"p\\0000"',
  'U&"p\\+110000"',
  "U&\"p!0075\" uescape 'a'",
  "U&\"p!0075\" uescape '!!'",
])("a name with an escape that cannot be read is refused: %s", (role) => {
  expect(refused(() => assertPublicGrant(`grant select on inv to ${role}`, false))).toContain(
    "cannot read the escapes",
  );
});

test("a Unicode name is decoded outside strings and comments only", () => {
  expect(decodeUnicodeNames('select U&"d\\0061t""a" as xu&"b"')).toBe('select "dat""a" as xu&"b"');
  expect(decodeUnicodeNames('select \'U&"\\zz"\' -- U&"\\zz"')).toBe(
    'select \'U&"\\zz"\' -- U&"\\zz"',
  );
  expect(decodeUnicodeNames('select U&"\\D83D\\DE00"')).toBe('select "😀"');
});
