/**
 * Validators on the schema value (`app.input`, `app.output`).
 *
 * No database and no client. Every call reads the built schema only.
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/index.js";
import { boolean, integer, schema, table, text, uuid, varchar } from "../src/dialects/pg/index.js";
import { createClient } from "../src/runtime/client.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { v } from "../src/runtime/validate/index.js";

const ID = "11111111-1111-4111-8111-111111111111";
const TENANT = "22222222-2222-4222-8222-222222222222";

const tasks = table(
  "tasks",
  {
    id: uuid().primaryKey(),
    title: varchar(8).validate([v.trim(), v.min(1, "title_required")]),
    status: text().picklist(["draft", "active"]),
    qty: integer(),
    email: text()
      .nullable()
      .validate([v.lowercase(), v.email("email_invalid")]),
    secret: text().sensitive().nullable(),
    token: text().hidden().nullable(),
    locked: text().guarded().nullable(),
    done: boolean().nullable(),
  },
  { validation: true },
);

const plain = table("plain", { title: text() }, { validation: false });

const app = schema({ tables: [tasks, plain], validation: true });

const body = { id: ID, title: " Plan ", status: "active", qty: 3, email: "Ada@Example.com" };

type Result = {
  readonly value?: unknown;
  readonly issues?: readonly { readonly message: string; readonly path?: readonly unknown[] }[];
};

async function standard(
  schemaLike: { readonly "~standard": { validate(value: unknown): unknown } },
  value: unknown,
): Promise<Result> {
  return (await schemaLike["~standard"].validate(value)) as Result;
}

const keys = (result: Result): string[] =>
  (result.issues ?? []).map((issue) => `${(issue.path ?? []).join(".")}:${issue.message}`);

test("app.input.<table>.insert is a Standard Schema and returns the transformed row", async () => {
  const insert = app.input.tasks.insert;
  expect(insert["~standard"].version).toBe(1);
  expect(insert["~standard"].vendor).toBe("okmodel");
  const result = await standard(insert, body);
  expect(result.issues).toBeUndefined();
  expect(result.value).toMatchObject({ title: "Plan", email: "ada@example.com" });
  expect(Object.isFrozen(result.value)).toBe(true);
});

test("an insert reports every issue with a stable key and no value", async () => {
  const result = await standard(app.input.tasks.insert, {
    id: "nope",
    title: "much too long a title",
    status: "other",
    qty: 1.5,
    email: "bad",
    secret: "s3cret-value",
    token: "hide-me",
  });
  expect(keys(result)).toEqual([
    "id:uuid",
    "title:too_long",
    "status:picklist",
    "qty:integer_range",
    "email:email_invalid",
  ]);
  const text = JSON.stringify(result);
  expect(text.includes("s3cret-value")).toBe(false);
  expect(text.includes("hide-me")).toBe(false);
});

test("a missing and a null required field are required", async () => {
  const result = await standard(app.input.tasks.insert, { id: ID, status: "draft", qty: null });
  expect(keys(result)).toEqual(["title:required", "qty:required"]);
});

test("a body that is not an object is a type issue and does not throw", async () => {
  for (const value of [null, "x", 4, [body]]) {
    expect(keys(await standard(app.input.tasks.insert, value))).toEqual([":type"]);
  }
});

test("a wrong JSON type is a type issue at the field", async () => {
  const result = await standard(app.input.tasks.insert, {
    ...body,
    title: 5,
    qty: "3",
    done: "yes",
  });
  expect(keys(result)).toEqual(["title:type", "qty:type", "done:type"]);
});

test("unknown, guarded, and tenant keys are issues on every Standard Schema surface", async () => {
  const built = schema({
    tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
    tables: [tasks],
    validation: true,
  });
  const insert = built.input.tasks.insert;
  expect(keys(await standard(insert, { ...body, nope: 1, locked: "x", tenantId: TENANT }))).toEqual(
    ["nope:unknown_key", "locked:guarded", "tenantId:tenant_key"],
  );
  const client = createClient(built, {} as DriverPool, { ownsPool: false });
  void client.connected.catch(() => undefined);
  const handle = client.for({ tenantId: TENANT }).tasks.insert["~standard"];
  expect(keys((await handle.validate({ ...body, nope: 1, tenantId: TENANT })) as Result)).toEqual([
    "nope:unknown_key",
    "tenantId:tenant_key",
  ]);
});

async function rejection(value: Promise<unknown>): Promise<OkmError> {
  try {
    await value;
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}

test("validate and check keep throwing for a key, as they always have", async () => {
  const insert = app.input.tasks.insert;
  expect((await rejection(insert.validate({ ...body, nope: 1 }))).code).toBe("OKM1120");
  expect((await rejection(insert.check({ ...body, locked: "x" }))).code).toBe("OKM1190");
  expect((await rejection(insert.validate({ ...body, qty: 1.5 }))).code).toBe("OKM1200");
});

test("update validates the patch itself, with every field optional", async () => {
  const update = app.input.tasks.update;
  expect((await standard(update, {})).issues).toBeUndefined();
  expect((await standard(update, { qty: 2 })).value).toEqual({ qty: 2 });
  expect(keys(await standard(update, { qty: 1.5, id: ID, set: { qty: 1 } }))).toEqual([
    "id:primary_key",
    "set:unknown_key",
    "qty:integer_range",
  ]);
  expect(keys(await standard(update, { qty: null }))).toEqual(["qty:required"]);
});

test("onInsert and onUpdate rules follow the operation", async () => {
  const phased = table(
    "phased",
    {
      title: text().validate([
        v.onInsert(),
        v.min(2, "insert_min"),
        v.onUpdate(),
        v.min(4, "update_min"),
      ]),
    },
    { validation: true },
  );
  const built = schema({ tables: [phased], validation: true });
  expect(keys(await standard(built.input.phased.insert, { title: "abc" }))).toEqual([]);
  expect(keys(await standard(built.input.phased.update, { title: "abc" }))).toEqual([
    "title:update_min",
  ]);
});

test("pick and omit return validators that are Standard Schemas", async () => {
  const picked = app.input.tasks.insert.pick("title", "qty");
  expect(keys(await standard(picked, { title: "ok", qty: 1 }))).toEqual([]);
  expect(keys(await standard(picked, { title: "ok" }))).toEqual(["qty:required"]);
  expect(keys(await standard(picked, { title: "ok", qty: 1, status: "draft" }))).toEqual([
    "status:unknown_key",
  ]);
  const omitted = app.input.tasks.insert.omit("id", "qty", "status");
  expect(keys(await standard(omitted, { title: "ok", qty: 1 }))).toEqual(["qty:unknown_key"]);
  const both = app.input.tasks.insert.pick("title", "qty").omit("qty");
  expect(keys(await standard(both, { title: "ok" }))).toEqual([]);
  expect(await picked.check({ title: "" })).toEqual([
    { path: ["title"], message: "title_required" },
    { path: ["qty"], message: "required" },
  ]);
  expect(await picked.validate({ title: " a ", qty: 1 })).toMatchObject({ title: "a" });
});

test("strip drops an unknown key and still reports a guarded one", async () => {
  const stripped = app.input.tasks.insert.strip();
  const result = await standard(stripped, { ...body, nope: 1 });
  expect(result.issues).toBeUndefined();
  expect(result.value).not.toHaveProperty("nope");
  expect(keys(await standard(stripped, { ...body, locked: "x" }))).toEqual(["locked:guarded"]);
  expect(
    keys(await standard(app.input.tasks.insert.pick("title").strip(), { title: "ok", qty: 1 })),
  ).toEqual([]);
});

test("the client handle gets the same validators from the same implementation", async () => {
  const client = createClient(app, {} as DriverPool, { ownsPool: false });
  void client.connected.catch(() => undefined);
  const handle = client.tasks;
  expect(keys(await standard(handle.insert.pick("title"), { title: "ok", qty: 1 }))).toEqual([
    "qty:unknown_key",
  ]);
  expect(keys(await standard(handle.update, { qty: 1.5 }))).toEqual(["qty:integer_range"]);
  expect(keys(await standard(handle.update.pick("qty"), { title: "x" }))).toEqual([
    "title:unknown_key",
  ]);
  expect(await handle.update.check({ set: { qty: 1.5 } } as never)).toEqual([
    { path: ["qty"], message: "integer_range" },
  ]);
  expect(await handle.update.validate({ set: { qty: 2 } })).toMatchObject({ qty: 2 });
});

test("a table whose validation is off throws OKM1202 and names the table and the fix", () => {
  expect(Object.keys(app.input)).toEqual(["tasks"]);
  const read = (): unknown => (app.input as unknown as Record<string, unknown>).plain;
  expect(read).toThrow(OkmError);
  let error: OkmError | undefined;
  try {
    read();
  } catch (caught) {
    error = caught as OkmError;
  }
  if (error === undefined) throw new Error("expected OKM1202");
  expect(error.code).toBe("OKM1202");
  expect(error.message).toContain("plain");
  expect(error.fix.summary).toContain("validation: true");
});

test("app.output.<table> accepts the value unchanged, for any table", async () => {
  const row = { id: ID, title: "anything", extra: 1 };
  const result = await standard(app.output.tasks as never, row);
  expect(result.value).toBe(row);
  expect(await standard(app.output.plain as never, 7)).toEqual({ value: 7 });
  expect(await app.output.tasks.check({} as never)).toEqual([]);
});
