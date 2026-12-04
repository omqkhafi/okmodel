/**
 * Fix round on the validators: tenant keys, generated columns, the output
 * schema, `pick`/`omit` names, `min` bounds, and the value a check reads.
 *
 * No database. Every case reads the built schema only.
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/index.js";
import {
  identity,
  integer,
  schema,
  sql,
  table,
  text,
  uuid,
  varchar,
} from "../src/dialects/pg/index.js";
import { createClient } from "../src/runtime/client.js";
import { columnTenancy, compositeTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { jsonSchemaOf } from "../src/runtime/validate/jsonschema.js";
import { baseOf, type Built } from "../src/runtime/validate/boundary.js";
import { v } from "../src/runtime/validate/index.js";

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
    { id: uuid().primaryKey(), title: text(), secret: text().sensitive().nullable() },
    { validation: true },
  );

type Handles = Record<string, { insert: Validator; update: Validator }>;
type Client = Handles & { for(scope: object): Handles };

function client(built: object): Client {
  const made = createClient(built as never, {} as DriverPool, { ownsPool: false }) as unknown as {
    connected: Promise<unknown>;
  };
  void made.connected.catch(() => undefined);
  return made as unknown as Client;
}

// ---- tenant keys on insert ----

test("columnTenancy: an insert body that carries the tenant key is refused", async () => {
  const built = schema({
    tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
    tables: [notes()],
    validation: true,
  });
  const body = { id: ID, title: "t", tenantId: A };
  expect(keys(await standard(built.input.notes.insert as never, body))).toEqual([
    "tenantId:tenant_key",
  ]);
  expect(keys(await standard(built.input.notes.insert.strip() as never, body))).toEqual([
    "tenantId:tenant_key",
  ]);
  const handle = client(built).for({ tenantId: A }).notes!.insert;
  expect(keys(await standard(handle as never, body))).toEqual(["tenantId:tenant_key"]);
});

test("rlsTenancy: an insert body that carries the tenant key is refused", async () => {
  const built = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    tables: [notes()],
    validation: true,
  });
  const body = { id: ID, title: "t", tenantId: A };
  expect(keys(await standard(built.input.notes.insert as never, body))).toEqual([
    "tenantId:tenant_key",
  ]);
  const handle = client(built).for({ tenantId: A }).notes!.insert;
  expect(keys(await standard(handle as never, body))).toEqual(["tenantId:tenant_key"]);
});

test("compositeTenancy: an insert body that carries any tenant key is refused", async () => {
  const built = schema({
    tenancy: compositeTenancy({ key: ["orgId", "teamId"], type: "uuid" }),
    tables: [notes()],
    validation: true,
  });
  const body = { id: ID, title: "t", orgId: A, teamId: B };
  expect(keys(await standard(built.input.notes.insert as never, body))).toEqual([
    "orgId:tenant_key",
    "teamId:tenant_key",
  ]);
  const handle = client(built).for({ orgId: A, teamId: B }).notes!.insert;
  expect(keys(await standard(handle as never, body))).toEqual([
    "orgId:tenant_key",
    "teamId:tenant_key",
  ]);
});

// ---- generated, identity, primary key ----

const counted = () =>
  table(
    "counted",
    {
      id: identity(),
      slug: text(),
      doubled: integer().generated(() => sql`1`),
    },
    { validation: true },
  );

test("an identity column and a generated column are refused on insert", async () => {
  const built = schema({ tables: [counted()], validation: true });
  const found = keys(
    await standard(built.input.counted.insert as never, { id: 1, slug: "a", doubled: 2 }),
  );
  expect(found).toEqual(["id:not_writable", "doubled:not_writable"]);
  const handle = client(built).counted!.insert;
  expect(keys(await standard(handle as never, { id: 1, slug: "a", doubled: 2 }))).toEqual(found);
});

test("the primary key is refused on update", async () => {
  const built = schema({ tables: [notes()], validation: true });
  expect(keys(await standard(built.input.notes.update as never, { id: ID, title: "x" }))).toEqual([
    "id:primary_key",
  ]);
  const handle = client(built).notes!.update;
  expect(keys(await standard(handle as never, { id: ID, title: "x" }))).toEqual(["id:primary_key"]);
});

test("the tenant key is refused on update, under each strategy", async () => {
  for (const tenancy of [
    columnTenancy({ key: "tenantId", type: "uuid" }),
    rlsTenancy({ key: "tenantId", type: "uuid" }),
  ]) {
    const built = schema({ tenancy, tables: [notes()], validation: true });
    expect(
      keys(await standard(built.input.notes.update as never, { title: "x", tenantId: A })),
    ).toEqual(["tenantId:tenant_key"]);
    const handle = client(built).for({ tenantId: A }).notes!.update;
    expect(keys(await standard(handle as never, { title: "x", tenantId: A }))).toEqual([
      "tenantId:tenant_key",
    ]);
  }
  const composite = schema({
    tenancy: compositeTenancy({ key: ["orgId", "teamId"], type: "uuid" }),
    tables: [notes()],
    validation: true,
  });
  expect(
    keys(await standard(composite.input.notes.update as never, { orgId: A, teamId: B })),
  ).toEqual(["orgId:tenant_key", "teamId:tenant_key"]);
});

// ---- output schema ----

const vault = () =>
  table(
    "vault",
    {
      id: uuid().primaryKey(),
      title: text(),
      token: text().hidden().nullable(),
      peek: text().hidden({ filterable: true }).nullable(),
      secret: text().sensitive().nullable(),
    },
    { validation: true },
  );

test("app.output.<table> and its JSON Schema never show a hidden column", () => {
  const built = schema({ tables: [vault()], validation: true });
  const out = built.output.vault["~standard"].jsonSchema.output({ target: "draft-07" });
  const names = Object.keys((out as { properties: object }).properties);
  expect(names).toContain("title");
  expect(names).not.toContain("token");
  expect(names).not.toContain("peek");
  expect((out as { required: string[] }).required).not.toContain("token");
});

test("app.output.<table> and its JSON Schema never show a sensitive column", () => {
  const built = schema({ tables: [vault()], validation: true });
  for (const target of ["draft-2020-12", "draft-07", "openapi-3.0"] as const) {
    const out = built.output.vault["~standard"].jsonSchema.output({ target });
    expect(Object.keys((out as { properties: object }).properties)).not.toContain("secret");
  }
  const picked = (built.output.vault as unknown as Validator).pick("title", "secret");
  expect(
    Object.keys(
      (picked["~standard"].jsonSchema.output({ target: "draft-07" }) as { properties: object })
        .properties,
    ),
  ).toEqual(["title"]);
});

test("a column whose hidden flag is unset still appears in the output schema", () => {
  const built = schema({ tables: [vault()], validation: true });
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

function thrown(call: () => unknown): OkmError {
  try {
    call();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a throw");
}

test("pick and omit with an unknown column throw and name the nearest column", () => {
  const built = schema({ tables: [notes()], validation: true });
  const insert = built.input.notes.insert as unknown as Validator;
  const update = built.input.notes.update as unknown as Validator;
  const handle = client(built).notes!.insert;
  for (const validator of [insert, update, handle]) {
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

test("pick and omit on app.output throw for an unknown column too", () => {
  const built = schema({ tables: [notes()], validation: true });
  const output = built.output.notes as unknown as Validator;
  expect(thrown(() => output.pick("titel")).message).toContain("Did you mean `title`?");
  expect(thrown(() => output.omit("titel")).code).toBe("OKM1120");
});

// ---- min bound ----

test("a min step with a non-number bound is reported in unchecked", () => {
  const odd = table(
    "odd",
    {
      id: uuid().primaryKey(),
      name: text().validate([{ k: "min", n: "3", key: "name_short" } as never]),
    },
    { validation: true },
  );
  const built = schema({ tables: [odd], validation: true });
  const json = built.input.odd.insert["~standard"].jsonSchema.input({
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
  table(
    "people",
    {
      id: uuid().primaryKey(),
      email: text().validate([v.trim(), v.email("email_invalid")]),
      nick: varchar(5).nullable().validate([v.trim()]),
    },
    { validation: true },
  );

test("on the Standard Schema path, v.email reads the value as sent, before trim", async () => {
  const built = schema({ tables: [people()], validation: true });
  const body = { id: ID, email: " ada@example.com " };
  expect(keys(await standard(built.input.people.insert as never, body))).toEqual([
    "email:email_invalid",
  ]);
  expect(await built.input.people.insert.check(body as never)).toEqual([]);
  expect(await built.input.people.insert.validate(body as never)).toMatchObject({
    email: "ada@example.com",
  });
});

test("on the Standard Schema path, a derived check reads the value as sent, before trim", async () => {
  const built = schema({ tables: [people()], validation: true });
  const base = { id: ID, email: "ada@example.com" };
  expect(
    keys(await standard(built.input.people.insert as never, { ...base, nick: " abcde " })),
  ).toEqual(["nick:too_long"]);
  expect(await built.input.people.insert.check({ ...base, nick: " abcde " } as never)).toEqual([]);
  expect(
    keys(await standard(built.input.people.insert as never, { ...base, nick: "abcde" })),
  ).toEqual([]);
});

// ---- a { set } body on the handle's update ----

test("the handle's update.pick, omit, and strip keep reading a { set } body as its set", async () => {
  const built = schema({ tables: [notes()], validation: true });
  const update = client(built).notes!.update as unknown as {
    check(body: unknown): Promise<unknown>;
    pick(...fields: string[]): { check(body: unknown): Promise<unknown> };
    omit(...fields: string[]): { check(body: unknown): Promise<unknown> };
    strip(): { check(body: unknown): Promise<unknown> };
  };
  expect(await update.check({ set: { title: "ok" } })).toEqual([]);
  expect(await update.pick("title").check({ set: { title: "ok" } })).toEqual([]);
  expect(await update.omit("secret").check({ set: { title: "ok" } })).toEqual([]);
  expect(await update.strip().check({ set: { title: "ok" } })).toEqual([]);
});
