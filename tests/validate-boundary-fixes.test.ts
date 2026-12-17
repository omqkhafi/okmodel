/**
 * Fix round on the validators: tenant keys, generated columns, the output
 * schema, `pick`/`omit` names, `min` bounds, and the value a check reads.
 *
 * No database. Every case reads the built schema only.
 */

import { expect, test } from "bun:test";

import { t, schema, table, sql } from "../src/dialects/pg/index.js";
import { columnTenancy, compositeTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { jsonSchemaOf } from "../src/runtime/validate/jsonschema.js";
import { baseOf, type Built } from "../src/runtime/validate/boundary.js";
import { v, validators } from "../src/runtime/validate/index.js";
import { rejection, stubClient, thrown } from "./validate-support.js";

const ID = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";

type Result = {
  readonly value?: unknown;
  readonly issues?: readonly { readonly message: string; readonly path?: readonly unknown[] }[];
};
type Validator = {
  readonly "~standard": {
    validate(value: unknown): unknown;
    readonly jsonSchema: { output(options: { target: string }): unknown };
  };
  pick(...fields: string[]): Validator;
  omit(...fields: string[]): Validator;
  strip(): Validator;
};

async function standard(validator: Validator, value: unknown): Promise<Result> {
  return (await validator["~standard"].validate(value)) as Result;
}
const keys = (result: Result): string[] =>
  (result.issues ?? []).map((issue) => `${(issue.path ?? []).join(".")}:${issue.message}`);

const notes = () =>
  table(
    "notes",
    { id: t.uuid().primaryKey(), title: t.text(), secret: t.text().sensitive().nullable() },
    { validate: [v.derived()] },
  );

// ---- tenant keys on insert ----

test("columnTenancy: an insert body that carries the tenant key is refused", async () => {
  const built = schema({
    tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
    tables: [notes()],
  });
  const shapes = validators(built);
  const body = { id: ID, title: "t", tenantId: A };
  expect(keys(await standard(shapes.notes.insert as never, body))).toEqual(["tenantId:tenant_key"]);
  expect(keys(await standard(shapes.notes.insert.strip() as never, body))).toEqual([
    "tenantId:tenant_key",
  ]);
});

test("rlsTenancy: an insert body that carries the tenant key is refused", async () => {
  const built = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    tables: [notes()],
  });
  const body = { id: ID, title: "t", tenantId: A };
  expect(keys(await standard(validators(built).notes.insert as never, body))).toEqual([
    "tenantId:tenant_key",
  ]);
});

test("compositeTenancy: an insert body that carries any tenant key is refused", async () => {
  const built = schema({
    tenancy: compositeTenancy({ key: ["orgId", "teamId"], type: "uuid" }),
    tables: [notes()],
  });
  const body = { id: ID, title: "t", orgId: A, teamId: B };
  expect(keys(await standard(validators(built).notes.insert as never, body))).toEqual([
    "orgId:tenant_key",
    "teamId:tenant_key",
  ]);
});

// ---- generated, identity, primary key ----

const counted = () =>
  table(
    "counted",
    {
      id: t.identity(),
      slug: t.text(),
      doubled: t.integer().generated(() => sql`1`),
    },
    { validate: [v.derived()] },
  );

test("an identity column and a generated column are refused on insert", async () => {
  const built = schema({ tables: [counted()] });
  const found = keys(
    await standard(validators(built).counted.insert as never, { id: 1, slug: "a", doubled: 2 }),
  );
  expect(found).toEqual(["id:not_writable", "doubled:not_writable"]);
});

test("the primary key is refused on update", async () => {
  const built = schema({ tables: [notes()] });
  expect(
    keys(await standard(validators(built).notes.update as never, { id: ID, title: "x" })),
  ).toEqual(["id:primary_key"]);
});

test("the tenant key is refused on update, under each strategy", async () => {
  for (const tenancy of [
    columnTenancy({ key: "tenantId", type: "uuid" }),
    rlsTenancy({ key: "tenantId", type: "uuid" }),
  ]) {
    const built = schema({ tenancy, tables: [notes()] });
    expect(
      keys(await standard(validators(built).notes.update as never, { title: "x", tenantId: A })),
    ).toEqual(["tenantId:tenant_key"]);
  }
  const composite = schema({
    tenancy: compositeTenancy({ key: ["orgId", "teamId"], type: "uuid" }),
    tables: [notes()],
  });
  expect(
    keys(await standard(validators(composite).notes.update as never, { orgId: A, teamId: B })),
  ).toEqual(["orgId:tenant_key", "teamId:tenant_key"]);
});

// ---- output schema ----

const vault = () =>
  table(
    "vault",
    {
      id: t.uuid().primaryKey(),
      title: t.text(),
      token: t.text().hidden().nullable(),
      peek: t.text().hidden({ filterable: true }).nullable(),
      secret: t.text().sensitive().nullable(),
    },
    { validate: [v.derived()] },
  );

test("the row validator and its JSON Schema never show a hidden column", () => {
  const built = schema({ tables: [vault()] });
  const out = validators(built).vault.row["~standard"].jsonSchema.output({ target: "draft-07" });
  const names = Object.keys((out as { properties: object }).properties);
  expect(names).toContain("title");
  expect(names).not.toContain("token");
  expect(names).not.toContain("peek");
  expect((out as { required: string[] }).required).not.toContain("token");
});

test("the row validator and its JSON Schema never show a sensitive column", () => {
  const built = schema({ tables: [vault()] });
  const row = validators(built).vault.row;
  for (const target of ["draft-2020-12", "draft-07", "openapi-3.0"] as const) {
    const out = row["~standard"].jsonSchema.output({ target });
    expect(Object.keys((out as { properties: object }).properties)).not.toContain("secret");
    expect(
      Object.keys((row.jsonSchema(target) as { properties: object }).properties),
    ).not.toContain("token");
  }
  const picked = (row as unknown as Validator).pick("title", "secret");
  expect(
    Object.keys(
      (picked["~standard"].jsonSchema.output({ target: "draft-07" }) as { properties: object })
        .properties,
    ),
  ).toEqual(["title"]);
});

test("a column whose hidden flag is unset still appears in the output schema", () => {
  const built = schema({ tables: [vault()] });
  const base = baseOf(built as unknown as Built, "vault");
  if (base === undefined) throw new Error("expected vault");
  const model = {
    ...base.model,
    columns: base.model.columns.map((column) =>
      column.field === "title" ? { ...column, hidden: undefined as never } : column,
    ),
  };
  const out = jsonSchemaOf({ ...base, model, op: "read" }, "output", { target: "draft-07" });
  const names = Object.keys((out as { properties: object }).properties);
  expect(names).toContain("title");
  expect(names).toContain("id");
  expect(names).not.toContain("token");
});

// ---- pick and omit names ----

test("pick and omit with an unknown column throw and name the nearest column", () => {
  const built = schema({ tables: [notes()] });
  const insert = validators(built).notes.insert as unknown as Validator;
  const update = validators(built).notes.update as unknown as Validator;
  for (const validator of [insert, update]) {
    for (const call of [
      () => validator.pick("titel"),
      () => validator.omit("titel"),
      () => validator.pick("title", "nope"),
    ]) {
      const error = thrown(call);
      expect(error.code).toBe("OKM1120");
      expect(error.message).toContain("notes");
    }
    expect(thrown(() => validator.pick("titel")).message).toContain("Did you mean `title`?");
    expect(thrown(() => validator.omit("titel")).fix.suggestion).toBe("title");
  }
  expect(() => insert.pick("title").omit("id")).not.toThrow();
});

test("pick and omit on the row validator throw for an unknown column too", () => {
  const built = schema({ tables: [notes()] });
  const output = validators(built).notes.row as unknown as Validator;
  expect(thrown(() => output.pick("titel")).message).toContain("Did you mean `title`?");
  expect(thrown(() => output.omit("titel")).code).toBe("OKM1120");
});

// ---- min bound ----

test("a min step with a non-number bound is reported in unchecked", () => {
  const odd = table("odd", {
    id: t.uuid().primaryKey(),
    name: t.text().validate([{ ...v.min(3, "name_short"), n: "3" } as never]),
  });
  const built = schema({ tables: [odd] });
  const json = validators(built).odd.insert["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  }) as {
    "x-okmodel"?: { unchecked: { field: string; key: string }[] };
    properties: { name: object };
  };
  expect(json["x-okmodel"]?.unchecked).toContainEqual({ field: "name", key: "name_short" });
  expect(json.properties.name).toEqual({ type: "string" });
});

// ---- the value a check reads ----

const people = () =>
  table("people", {
    id: t.uuid().primaryKey(),
    email: t.text().validate([v.trim(), v.email("email_invalid")]),
    nick: t.varchar(5).nullable().validate([v.trim()]),
  });

test("on the Standard Schema path, v.email reads the value as sent, before trim", async () => {
  const shapes = validators(schema({ tables: [people()] }));
  const body = { id: ID, email: " ada@example.com " };
  expect(keys(await standard(shapes.people.insert as never, body))).toEqual([
    "email:email_invalid",
  ]);
  expect(await shapes.people.insert.check(body as never)).toEqual([]);
  expect(await shapes.people.insert.validate(body as never)).toMatchObject({
    email: "ada@example.com",
  });
});

test("on the Standard Schema path, a derived check reads the value as sent, before trim", async () => {
  const shapes = validators(schema({ tables: [people()] }));
  const base = { id: ID, email: "ada@example.com" };
  expect(keys(await standard(shapes.people.insert as never, { ...base, nick: " abcde " }))).toEqual(
    ["nick:too_long"],
  );
  expect(await shapes.people.insert.check({ ...base, nick: " abcde " } as never)).toEqual([]);
  expect(keys(await standard(shapes.people.insert as never, { ...base, nick: "abcde" }))).toEqual(
    [],
  );
});

// ---- a { set } body on the write path ----

test("an update write reads a { set } body as its set, and a list of them too", async () => {
  const db = stubClient(
    schema({
      tables: [
        table("notes", {
          id: t.uuid().primaryKey(),
          title: t.text().validate([v.min(3, "short")]),
        }),
      ],
    }),
  );
  const bad = await rejection(db.notes.update({ where: { id: ID }, set: { title: "x" } }));
  expect(bad.code).toBe("OKM1200");
  expect(bad.message).toContain("short");
  const ok = await rejection(db.notes.update({ where: { id: ID }, set: { title: "long" } }));
  expect(ok.code).not.toBe("OKM1200");
});
