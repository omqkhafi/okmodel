/**
 * JSON Schema for the validators (Standard JSON Schema V1).
 *
 * No database. A real JSON Schema validator (Ajv) checks that the schema is
 * never stricter than `validate`, and the schema content is read per column
 * type and rule.
 */

import { expect, test } from "bun:test";

import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as ajvFormats from "ajv-formats";
import * as fc from "fast-check";
import * as valibot from "valibot";
import { z } from "zod";

import { OkmError } from "../src/contracts/index.js";
import {
  bigint,
  boolean,
  char,
  date,
  double,
  enum as enumColumn,
  integer,
  jsonb,
  numeric,
  real,
  schema,
  smallint,
  table,
  text,
  timestamptz,
  uuid,
  varchar,
} from "../src/dialects/pg/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { v, validators } from "../src/runtime/validate/index.js";

const TARGETS = ["draft-2020-12", "draft-07", "openapi-3.0"] as const;
type Target = (typeof TARGETS)[number];
type Json = Record<string, unknown>;

const addFormats = (ajvFormats as unknown as { readonly default: (instance: Ajv) => void }).default;

function ajv(target: Target) {
  const instance =
    target === "draft-2020-12"
      ? new Ajv2020({ strict: false, allErrors: true })
      : new Ajv({ strict: false, allErrors: true });
  addFormats(instance);
  return instance;
}

const ID = "11111111-1111-4111-8111-111111111111";

const items = table("items", {
  id: uuid().primaryKey(),
  name: varchar(10).validate([v.trim(), v.min(2, "name_min")]),
  code: char(3),
  note: text().nullable(),
  status: text().picklist(["draft", "active"]),
  kind: enumColumn("item_kind", ["a", "b"]).nullable(),
  small: smallint(),
  qty: integer(),
  big: bigint(),
  bigNumber: bigint({ as: "number" }).nullable(),
  bigInt: bigint({ as: "bigint" }).nullable(),
  price: numeric(8, 2),
  loose: numeric().nullable(),
  count: numeric(6, 0, { as: "number" }).nullable(),
  ratio: real().nullable(),
  exact: double().nullable(),
  flag: boolean().nullable(),
  meta: jsonb().nullable(),
  tags: text().array().nullable(),
  at: timestamptz().nullable(),
  stamp: timestamptz({ mode: "date" }).nullable(),
  day: date().nullable(),
  email: text()
    .nullable()
    .validate([v.lowercase(), v.email("email_invalid")]),
  locked: text().guarded().nullable(),
  secret: text().sensitive().nullable(),
  token: text().hidden().nullable(),
  withDefault: text().default("x"),
});

const app = schema({ tables: [items] });
const api = validators(app);

const insert = api.items.insert;
const input = (
  target: Target,
  which: {
    readonly "~standard": { readonly jsonSchema: { input(o: { target: string }): unknown } };
  } = insert,
): Json => which["~standard"].jsonSchema.input({ target }) as Json;

const properties = (node: Json): Record<string, Json> => node.properties as Record<string, Json>;

test("every target writes the object, its required list, and closed keys", () => {
  for (const target of TARGETS) {
    const node = input(target);
    expect(node.type).toBe("object");
    expect(node.additionalProperties).toBe(false);
    expect(node.required).toEqual(["id", "name", "code", "status", "small", "qty", "big", "price"]);
    expect(node.$schema).toBe(
      target === "draft-2020-12"
        ? "https://json-schema.org/draft/2020-12/schema"
        : target === "draft-07"
          ? "http://json-schema.org/draft-07/schema#"
          : undefined,
    );
  }
});

test("column types become their JSON Schema", () => {
  const p = properties(input("draft-2020-12"));
  expect(p.id).toEqual({ type: "string", format: "uuid" });
  expect(p.name).toEqual({ type: "string", maxLength: 10, minLength: 2 });
  expect(p.code).toEqual({ type: "string", maxLength: 3 });
  expect(p.note).toEqual({ type: ["string", "null"] });
  expect(p.status).toEqual({ type: "string", enum: ["draft", "active"] });
  expect(p.kind).toEqual({ type: ["string", "null"], enum: ["a", "b", null] });
  expect(p.small).toEqual({ type: "integer", minimum: -32768, maximum: 32767 });
  expect(p.qty).toEqual({ type: "integer", minimum: -2147483648, maximum: 2147483647 });
  expect(p.big).toEqual({ type: "string", pattern: "^-?\\d+$" });
  expect(p.bigNumber).toEqual({
    type: ["integer", "null"],
    minimum: -9007199254740991,
    maximum: 9007199254740991,
  });
  expect(p.bigInt).toEqual({ type: ["string", "null"], pattern: "^-?\\d+$" });
  expect(p.price).toEqual({ type: "string", pattern: "^-?(?:0|[1-9]\\d{0,5})(?:\\.\\d{1,2})?$" });
  expect(p.loose).toEqual({
    type: ["string", "null"],
    pattern: "^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$",
  });
  expect(p.count).toEqual({ type: ["number", "null"], minimum: -999999, maximum: 999999 });
  expect(p.ratio).toEqual({ type: ["number", "null"] });
  expect(p.flag).toEqual({ type: ["boolean", "null"] });
  expect(p.meta).toEqual({});
  expect(p.tags).toEqual({
    type: ["array", "null"],
    items: { type: ["string", "null"] },
  });
  expect(p.at).toEqual({ type: ["string", "null"] });
  expect(p.stamp).toEqual({ type: ["string", "null"] });
  expect(p.day).toEqual({ type: ["string", "null"] });
  expect(p.email).toEqual({ type: ["string", "null"], format: "email" });
  expect(p.withDefault).toEqual({ type: "string" });
});

test("openapi-3.0 writes nullable and no $schema", () => {
  const p = properties(input("openapi-3.0"));
  expect(p.note).toEqual({ type: "string", nullable: true });
  expect(p.kind).toEqual({ type: "string", nullable: true, enum: ["a", "b", null] });
  expect(p.status).toEqual({ type: "string", enum: ["draft", "active"] });
});

test("guarded and tenant columns are not in the input, and hidden columns are", () => {
  const built = schema({
    tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
    tables: [items],
  });
  const p = properties(input("draft-2020-12", validators(built).items.insert));
  expect(Object.keys(p)).not.toContain("locked");
  expect(Object.keys(p)).not.toContain("tenantId");
  expect(Object.keys(p)).toContain("token");
  expect(Object.keys(p)).toContain("secret");
});

test("update has no required list and no primary key", () => {
  const node = input("draft-2020-12", api.items.update);
  expect(node.required).toBeUndefined();
  expect(Object.keys(properties(node))).not.toContain("id");
  expect(node.additionalProperties).toBe(false);
});

test("pick, omit, and strip narrow the schema the way they narrow the validator", () => {
  const picked = input("draft-07", insert.pick("name", "qty"));
  expect(Object.keys(properties(picked))).toEqual(["name", "qty"]);
  expect(picked.required).toEqual(["name", "qty"]);
  const omitted = input("draft-07", insert.omit("id", "name"));
  expect(Object.keys(properties(omitted))).not.toContain("name");
  expect(omitted.required).not.toContain("id");
  expect(input("draft-07", insert.strip()).additionalProperties).toBeUndefined();
});

test("onInsert and onUpdate rules reach only their operation, and trim and lowercase change nothing", () => {
  const phased = table("phased", {
    title: text().validate([
      v.onInsert(),
      v.min(2, "insert_min"),
      v.onUpdate(),
      v.min(4, "update_min"),
    ]),
  });
  const plain = table("plain", { title: text().validate([v.min(2, "m")]) });
  const withTransforms = table("plain", {
    title: text().validate([v.trim(), v.lowercase(), v.min(2, "m")]),
  });
  const built = validators(schema({ tables: [phased] }));
  expect(properties(input("draft-07", built.phased.insert)).title).toEqual({
    type: "string",
    minLength: 2,
  });
  expect(properties(input("draft-07", built.phased.update)).title).toEqual({
    type: "string",
    minLength: 4,
  });
  const a = validators(schema({ tables: [plain] })).plain.insert;
  const b = validators(schema({ tables: [withTransforms] })).plain.insert;
  expect(input("draft-2020-12", a)).toEqual(input("draft-2020-12", b));
});

test("v.min on a number is a minimum, and v.rule is named, not invented", () => {
  const rows = table(
    "rows",
    {
      qty: integer().validate([v.min(3, "qty_min")]),
      note: text().validate([v.rule((value: string) => value !== "x", "note", "note_x")]),
    },
    { validate: [v.rule(() => true, "qty", "row_ok")] },
  );
  const node = input("draft-2020-12", validators(schema({ tables: [rows] })).rows.insert);
  expect(properties(node).qty).toMatchObject({ type: "integer", minimum: 3 });
  expect(properties(node).note).toEqual({ type: "string" });
  expect(node["x-okmodel"]).toEqual({
    validation: "partial",
    unchecked: [
      { field: "note", key: "note_x" },
      { field: "$row", key: "row_ok" },
    ],
  });
  // A range or a scale the JSON Schema cannot state is named too.
  expect(input("draft-2020-12")["x-okmodel"]).toEqual({
    validation: "partial",
    unchecked: [
      { field: "big", key: "integer_range" },
      { field: "bigInt", key: "integer_range" },
      { field: "count", key: "precision" },
    ],
  });
});

test("a Zod column rule merges its JSON Schema, and Valibot is named", async () => {
  const rows = table("rows", {
    title: text().validate([v.standard(z.string().min(2).max(9))]),
    tag: text()
      .nullable()
      .validate([v.standard(z.string().regex(/^[a-z]+$/))]),
    label: text().validate([v.standard(valibot.pipe(valibot.string(), valibot.minLength(2)))]),
  });
  const built = validators(schema({ tables: [rows] }));
  const node = input("draft-2020-12", built.rows.insert);
  const p = properties(node);
  expect(p.title).toMatchObject({
    allOf: [{ type: "string" }, { type: "string", minLength: 2, maxLength: 9 }],
  });
  expect((p.tag as { anyOf: Json[] }).anyOf[0]).toEqual({ type: "null" });
  expect(p.label).toEqual({ type: "string" });
  expect(node["x-okmodel"]).toEqual({
    validation: "partial",
    unchecked: [{ field: "label", key: "standard:valibot" }],
  });
  const check = ajv("draft-2020-12").compile(node);
  expect(check({ title: "ab", tag: null, label: "x" })).toBe(true);
  expect(check({ title: "a", tag: null, label: "x" })).toBe(false);
  expect(check({ title: "ab", tag: "A", label: "x" })).toBe(false);
  const result = await built.rows.insert["~standard"].validate({ title: "a", label: "xy" });
  expect((result as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
  expect(await built.rows.insert["~standard"].validate({ title: "ab", label: "xy" })).toMatchObject(
    {
      value: { title: "ab", label: "xy" },
    },
  );
  expect(
    (
      (await built.rows.insert["~standard"].validate({ title: "ab", label: "x" })) as {
        issues: unknown[];
      }
    ).issues,
  ).toHaveLength(1);
});

test("a rule that follows a transform is named, because its schema is for the transformed value", () => {
  const rows = table("rows", { title: text().validate([v.trim(), v.standard(z.string().min(2))]) });
  const node = input("draft-2020-12", validators(schema({ tables: [rows] })).rows.insert);
  expect(properties(node).title).toEqual({ type: "string" });
  expect(node["x-okmodel"]).toMatchObject({ unchecked: [{ field: "title", key: "standard:zod" }] });
});

test("output() of an input validator and input() agree, and a library gets output()", () => {
  for (const target of TARGETS) {
    expect(insert["~standard"].jsonSchema.output({ target })).toEqual(input(target));
  }
});

test("an unknown target throws OKM1203", () => {
  for (const options of [{ target: "draft-04" }, { target: "2020" }, {}, undefined]) {
    let caught: unknown;
    try {
      insert["~standard"].jsonSchema.input(options as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OkmError);
    expect((caught as OkmError).code).toBe("OKM1203");
  }
  expect(() => api.items.row["~standard"].jsonSchema.output({ target: "nope" })).toThrow(OkmError);
});

test("row is the row a read returns: hidden and sensitive columns absent, every other column required", () => {
  for (const target of TARGETS) {
    const node = api.items.row["~standard"].jsonSchema.output({ target }) as Json;
    const p = properties(node);
    expect(Object.keys(p)).not.toContain("token");
    expect(Object.keys(p)).not.toContain("secret");
    expect(Object.keys(p)).toContain("locked");
    expect(node.required).toEqual(Object.keys(p));
    expect(node.additionalProperties).toBe(false);
    expect(node["x-okmodel"]).toBeUndefined();
    expect(p.name).toEqual({ type: "string", maxLength: 10 });
    expect(p.id).toEqual({ type: "string", format: "uuid" });
  }
  const picked = api.items.row.pick("id", "secret")["~standard"].jsonSchema.input({
    target: "draft-07",
  }) as Json;
  expect(Object.keys(properties(picked))).toEqual(["id"]);
});

test("jsonSchema(target) is the same schema as ~standard.jsonSchema, and defaults to draft-2020-12", () => {
  for (const target of TARGETS) {
    expect(insert.jsonSchema(target)).toEqual(input(target));
    expect(insert.pick("qty").jsonSchema(target)).toEqual(input(target, insert.pick("qty")));
    expect(api.items.update.jsonSchema(target)).toEqual(input(target, api.items.update));
    expect(api.items.row.jsonSchema(target)).toEqual(
      api.items.row["~standard"].jsonSchema.output({ target }),
    );
  }
  expect(insert.jsonSchema()).toEqual(input("draft-2020-12"));
  expect(api.items.row.jsonSchema()).toEqual(
    api.items.row["~standard"].jsonSchema.output({ target: "draft-2020-12" }),
  );
});

test("jsonSchema(target) with an unknown target throws OKM1203", () => {
  for (const target of ["draft-04", "2020", ""]) {
    for (const call of [
      () => insert.jsonSchema(target as never),
      () => api.items.update.jsonSchema(target as never),
      () => api.items.row.jsonSchema(target as never),
    ]) {
      let caught: unknown;
      try {
        call();
      } catch (error) {
        caught = error;
      }
      expect((caught as OkmError).code).toBe("OKM1203");
    }
  }
});

// --- Soundness: whatever `validate` accepts, the schema accepts. ---

/** Values each field accepts, so the property reaches the accepting branch. */
const fits: Record<string, fc.Arbitrary<unknown>> = {
  id: fc.uuid(),
  name: fc.stringMatching(/^[a-zA-Z]{2,5}( [a-z]{1,3})?$/),
  code: fc.stringMatching(/^[a-z]{3}$/),
  note: fc.oneof(fc.string(), fc.constant(null)),
  status: fc.constantFrom("draft", "active"),
  kind: fc.constantFrom("a", "b", null),
  small: fc.integer({ min: -32768, max: 32767 }),
  qty: fc.integer({ min: -2147483648, max: 2147483647 }),
  big: fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }).map(String),
  bigNumber: fc.oneof(fc.integer(), fc.constant(null)),
  bigInt: fc.oneof(
    fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }).map(String),
    fc.constant(null),
  ),
  price: fc
    .tuple(fc.integer({ min: -999999, max: 999999 }), fc.integer({ min: 0, max: 99 }))
    .map(([whole, cents]) => `${String(whole)}.${String(cents).padStart(2, "0")}`),
  loose: fc.oneof(
    fc.double({ noNaN: true, noDefaultInfinity: true }).map((n) => n.toFixed(3)),
    fc.constant(null),
  ),
  count: fc.oneof(fc.integer({ min: -999999, max: 999999 }), fc.constant(null)),
  ratio: fc.oneof(fc.double({ noNaN: true, noDefaultInfinity: true }), fc.constant(null)),
  exact: fc.oneof(fc.double({ noNaN: true, noDefaultInfinity: true }), fc.constant(null)),
  flag: fc.oneof(fc.boolean(), fc.constant(null)),
  meta: fc.jsonValue(),
  tags: fc.oneof(fc.array(fc.oneof(fc.string(), fc.constant(null))), fc.constant(null)),
  at: fc.oneof(
    fc.date({ noInvalidDate: true }).map((d) => d.toISOString()),
    fc.constant(null),
  ),
  stamp: fc.oneof(
    fc.date({ noInvalidDate: true }).map((d) => d.toISOString()),
    fc.constant(null),
  ),
  day: fc.oneof(
    fc.date({ noInvalidDate: true }).map((d) => d.toISOString().slice(0, 10)),
    fc.constant(null),
  ),
  email: fc.oneof(
    fc
      .tuple(fc.stringMatching(/^[a-z0-9]{1,8}$/), fc.stringMatching(/^[a-z0-9]{1,8}$/))
      .map(([a, b]) => `${a}@${b}.com`),
    fc.constant(null),
  ),
  secret: fc.oneof(fc.string(), fc.constant(null)),
  token: fc.oneof(fc.string(), fc.constant(null)),
  withDefault: fc.string(),
};

/** Anything at all, so a wrong type and an out-of-range value are tried. */
const wild = fc.oneof(
  fc.jsonValue(),
  fc.string(),
  fc.double(),
  fc.integer(),
  fc.bigInt().map(String),
  fc.constantFrom(null, "", " ", "NaN"),
);

const needed = ["id", "name", "code", "status", "small", "qty", "big", "price"];

/** A body that fits every field, with at most one field replaced by anything and one key added. */
const body = fc
  .record(
    Object.fromEntries(
      Object.entries(fits).map(([key, fit]) => [
        key,
        needed.includes(key) ? fit : fc.option(fit, { nil: undefined, freq: 3 }),
      ]),
    ),
    { requiredKeys: needed },
  )
  .chain((row) =>
    fc
      .option(fc.tuple(fc.constantFrom(...Object.keys(fits)), wild), { nil: undefined, freq: 2 })
      .map((change) => (change === undefined ? row : { ...row, [change[0]]: change[1] })),
  )
  .chain((row) =>
    fc
      .oneof(
        { weight: 9, arbitrary: fc.constant(undefined) },
        { weight: 1, arbitrary: fc.stringMatching(/^[a-z]{1,4}$/) },
      )
      .map((extra) => (extra === undefined ? row : { ...row, [extra]: 1 })),
  );

/** The body a variant can accept: only the fields it knows. */
function shaped(
  row: Record<string, unknown>,
  keep: (key: string) => boolean,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([key]) => keep(key) || !(key in fits)));
}

const variants = [
  ["insert", insert, () => true],
  ["update", api.items.update, (key: string) => key !== "id"],
  [
    "pick",
    insert.pick("name", "qty", "price", "email"),
    (key: string) => ["name", "qty", "price", "email"].includes(key),
  ],
  [
    "omit",
    insert.omit("id", "code", "tags"),
    (key: string) => !["id", "code", "tags"].includes(key),
  ],
  ["strip", insert.strip(), () => true],
  ["update strip", api.items.update.strip(), (key: string) => key !== "id"],
] as const;

test("soundness: whatever validate accepts passes the JSON Schema of every target", async () => {
  let accepted = 0;
  const counts: Record<string, number> = {};
  for (const [label, which, keep] of variants) {
    const checks = TARGETS.map((target) => ({
      target,
      check: ajv(target).compile(input(target, which)),
    }));
    await fc.assert(
      fc.asyncProperty(body, async (row) => {
        const candidate = shaped(row, keep);
        const result = (await which["~standard"].validate(candidate)) as { issues?: unknown };
        if (result.issues !== undefined) return true;
        accepted += 1;
        counts[label] = (counts[label] ?? 0) + 1;
        for (const { target, check } of checks) {
          if (!check(JSON.parse(JSON.stringify(candidate)))) {
            throw new Error(`${label} ${target}: accepted ${JSON.stringify(candidate)}`);
          }
        }
        return true;
      }),
      { numRuns: 300 },
    );
  }
  // The property must reach the accepting branch, or it proves nothing.
  expect(accepted).toBeGreaterThan(100);
  for (const [label] of variants) expect(counts[label] ?? 0).toBeGreaterThan(20);
});

test("soundness holds for padded and uppercased text that a transform would fix", async () => {
  const rows = table("rows", {
    id: uuid(),
    status: text().picklist(["draft", "active"]).validate([v.trim(), v.lowercase()]),
    name: varchar(4).validate([v.trim()]),
    email: text().validate([v.trim(), v.lowercase(), v.email("email_invalid")]),
  });
  const built = validators(schema({ tables: [rows] }));
  const which = built.rows.insert;
  const check = ajv("draft-2020-12").compile(input("draft-2020-12", which));
  for (const candidate of [
    { id: ID, status: " Active ", name: "  ab  ", email: " A@B.com " },
    { id: ID, status: "ACTIVE", name: "abcdef", email: "a@b.com " },
    { id: ` ${ID} `, status: "draft", name: "ab", email: "a@b.com" },
  ]) {
    const result = (await which["~standard"].validate(candidate)) as { issues?: unknown };
    if (result.issues === undefined) expect(check(candidate)).toBe(true);
  }
});

test("obvious rejections agree with the schema", async () => {
  const check = ajv("draft-2020-12").compile(input("draft-2020-12"));
  const ok = {
    id: ID,
    name: "Plan",
    code: "abc",
    status: "draft",
    small: 1,
    qty: 2,
    big: "3",
    price: "4.50",
  };
  expect(check(ok)).toBe(true);
  expect(((await insert["~standard"].validate(ok)) as { issues?: unknown }).issues).toBeUndefined();
  for (const bad of [
    { ...ok, id: "nope" },
    { ...ok, name: "x" },
    { ...ok, name: "far too long" },
    { ...ok, status: "other" },
    { ...ok, qty: 1.5 },
    { ...ok, qty: 3_000_000_000 },
    { ...ok, qty: "2" },
    { ...ok, big: "x" },
    { ...ok, price: "1234567.00" },
    { ...ok, price: "1.234" },
    { ...ok, email: "no" },
    { ...ok, extra: 1 },
    { ...ok, locked: "x" },
    { ...ok, qty: null },
    { id: ID },
  ]) {
    expect(check(bad)).toBe(false);
    expect(
      ((await insert["~standard"].validate(bad)) as { issues?: unknown }).issues,
    ).toBeDefined();
  }
});
