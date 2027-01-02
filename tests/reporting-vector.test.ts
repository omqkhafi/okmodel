/**
 * When the reporting role holds a generated `tsvector`, and what `okm check` says when not.
 *
 * The columns an expression reads come from the `sql` interpolations and the `okmodel/expr`
 * nodes. Text that could name a column on its own makes them unknown, and the role gets nothing.
 */

import { expect, test } from "bun:test";

import { col, setweight, toTsvector } from "../src/dialects/pg/expr/index.js";
import { schema, sql, t, table } from "../src/dialects/pg/index.js";
import { attachRoles } from "../src/dialects/pg/role/index.js";
import { privilegeSql } from "../src/dialects/pg/role/sql.js";
import { closedSearchFindings, vectorSources } from "../src/tooling/migrate/vector-sources.js";

type Build = Parameters<ReturnType<typeof t.tsvector>["generated"]>[0];

function reads(build: Build): readonly string[] | undefined {
  const docs = table("docs", {
    id: t.integer().primaryKey(),
    title: t.text(),
    body: t.text().sqlName("body_text"),
    tsv: t.tsvector().nullable().generated(build),
  });
  const model = schema({ tables: [docs] }).model.docs!;
  return vectorSources(
    model.columns.find((c) => c.field === "tsv")!.generatedBuild!,
    model.columns,
  );
}

test("sql interpolations and expression nodes name the columns read", () => {
  expect(reads((c) => sql`to_tsvector('english', ${c.title!})`)).toEqual(["title"]);
  expect(
    reads((c) => {
      const title = sql`setweight(to_tsvector('simple'::regconfig, coalesce(${c.title!}, '')), 'A')`;
      const body = sql`setweight(to_tsvector('simple', coalesce((${c.body!})::text, '')), ${"'B'"})`;
      return sql`${title} || ${body}`;
    }),
  ).toEqual(["body_text", "title"]);
  expect(reads(() => toTsvector("english", col("body")))).toEqual(["body_text"]);
  expect(reads(() => setweight(toTsvector("english", col("title")), "A"))).toEqual(["title"]);
});

test("text that could name a column makes the columns unknown", () => {
  for (const text of [
    sql`to_tsvector('english', title)`,
    sql`to_tsvector('english', "title")`,
    sql`to_tsvector('english', ${{ name: "title" }})`,
    sql`to_tsvector('english', ${"body_text"})`,
    sql`to_tsvector('english', lower)`,
    sql`to_tsvector('english', public.clean(1))`,
    sql`to_tsvector('english', 'a') -- ${1}`,
    sql`to_tsvector(E'english', 'a')`,
  ]) {
    expect(
      reads(() => text),
      text.text,
    ).toBeUndefined();
  }
});

const ROLES = { migration: { name: "mig" }, app: { name: "app" }, reporting: { name: "rep" } };

function granted(tables: Parameters<typeof schema>[0]["tables"]) {
  const built = schema({ tables });
  const exposure = Object.values(built.model).map((model) => ({
    table: model.sql,
    columns: model.columns.map((column) => ({
      field: column.field,
      sql: column.sql,
      hidden: column.hidden !== false,
      sensitive: column.sensitive,
      ...(column.hiddenByDefault !== true || column.generatedBuild === undefined
        ? {}
        : { vector: { reads: vectorSources(column.generatedBuild, model.columns) } }),
    })),
  }));
  const grants = new Map(
    built.tables.flatMap((item) => {
      const option = (item.options as { grants?: unknown } | undefined)?.grants;
      return option === undefined ? [] : [[item.name, option] as const];
    }),
  );
  const catalog = attachRoles(built.catalog, ROLES, exposure, grants);
  const list = catalog.objects.flatMap((object) =>
    object.kind === "grant" &&
    object.identity.role === "rep" &&
    object.identity.object.kind === "table"
      ? [object.identity.privilege]
      : [],
  );
  return {
    list,
    reasons: closedSearchFindings({ catalog, model: built.model }, ROLES).map((f) => f.reason),
  };
}

const vector = (column: string) =>
  t
    .tsvector()
    .nullable()
    .generated((c) => sql`to_tsvector('english', ${c[column]!})`);

test("a sensitive source, a source the grants leave out, and an author's mark keep it closed", () => {
  expect(
    granted([table("a", { id: t.integer(), note: t.text().sensitive(), tsv: vector("note") })]),
  ).toEqual({
    list: ["SELECT(id,note)"],
    reasons: ["rep cannot search a.tsv: it reads note, which is .sensitive()."],
  });
  expect(
    granted([
      table(
        "b",
        { id: t.integer(), body: t.text(), tsv: vector("body") },
        { grants: { reporting: { select: ["id"] } } },
      ),
    ]),
  ).toEqual({
    list: ["SELECT(id)"],
    reasons: [
      "rep cannot search b.tsv: it reads body, which the table's grants leave out for rep.",
    ],
  });
  // The author's `.hidden()` on either side of `.generated()` is not the default.
  const marked = granted([
    table("c", {
      id: t.integer(),
      body: t.text(),
      tsv: vector("body").hidden({ filterable: true }),
    }),
  ]);
  expect(marked).toEqual({ list: ["SELECT(body,id)"], reasons: [] });
});

test("a list that names every source gains the vector", () => {
  expect(
    granted([
      table(
        "d",
        { id: t.integer(), body: t.text(), tsv: vector("body") },
        { grants: { reporting: { select: ["body"] } } },
      ),
    ]),
  ).toEqual({ list: ["SELECT(body,tsv)"], reasons: [] });
});

test("a list that only gains a vector is granted in part, and any other change is replaced", () => {
  const built = schema({
    tables: [table("e", { id: t.integer(), body: t.text(), tsv: vector("body") })],
  });
  const withList = (columns: string) =>
    [
      ...built.catalog.objects,
      ...attachRoles(built.catalog, ROLES).objects.filter(
        (object) => object.kind === "grant" && object.identity.role === "rep",
      ),
    ].map((object) =>
      object.kind === "grant" && object.identity.privilege === "SELECT"
        ? { ...object, identity: { ...object.identity, privilege: `SELECT(${columns})` } }
        : object,
    );
  const sqlOf = (before: string, after: string) => {
    const planned = privilegeSql(withList(before), withList(after), "public");
    return [...planned.revoke, ...planned.grant].map((item) => item.sql);
  };
  expect(sqlOf("body,id", "body,id,tsv")).toEqual([
    'grant select ("tsv") on table "public"."e" to "rep"',
  ]);
  expect(sqlOf("id", "body,id")).toEqual([
    'revoke select on table "public"."e" from "rep"',
    'grant select ("body", "id") on table "public"."e" to "rep"',
  ]);
});
