/**
 * `validators(app).<table>.filters(spec)`: Standard Schema and JSON Schema for a list request.
 *
 * One table of requests runs against the Standard Schema call and against the JSON Schema of
 * every target, so the two accept the same requests. The issue keys are the ones the other
 * validators use.
 */

import { expect, test } from "bun:test";

import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as fc from "fast-check";

import { OkmError } from "../src/contracts/index.js";
import { one, schema, t, table } from "../src/dialects/pg/index.js";
import type { FilterSpec } from "../src/dialects/pg/table.js";
import { parseQuery } from "../src/dialects/pg/filter-parse.js";
import { validators } from "../src/runtime/validate/index.js";
import { SHAPES } from "../src/runtime/validate/filters.js";

type Target = "draft-2020-12" | "draft-07" | "openapi-3.0";
const TARGETS: readonly Target[] = ["draft-2020-12", "draft-07", "openapi-3.0"];

const owners = table("owners", {
  id: t.text().primaryKey(),
  name: t.text(),
  age: t.integer().nullable(),
});
const notes = table(
  "notes",
  {
    id: t.uuid().primaryKey(),
    title: t.text(),
    rank: t.integer(),
    score: t.real().nullable(),
    active: t.boolean(),
    price: t.numeric(8, 2),
    big: t.bigint(),
    meta: t.jsonb().nullable(),
    tags: t.text().array().nullable(),
    secret: t.text().hidden().nullable(),
    ownerId: t.text().references("owners"),
  },
  { relations: { owner: one("owners", "ownerId") } },
);
const app = schema({ tables: [notes, owners] });
const shapes = validators(app);

const SPEC: FilterSpec = {
  allow: {
    title: ["eq", "startsWith", "in"],
    rank: ["eq", "between", "gt"],
    score: ["lt"],
    active: ["eq"],
    price: ["lt", "between"],
    big: ["gte"],
    meta: ["hasKey", "eq"],
    tags: ["overlaps"],
    id: ["in"],
  },
  sort: ["title", "rank"],
  relations: { owner: ["name", "age"] },
};

const filters = shapes.notes.filters(SPEC);
const standard = filters["~standard"];

function ajv(target: Target) {
  return target === "draft-2020-12"
    ? new Ajv2020({ strict: false, allErrors: true })
    : new Ajv({ strict: false, allErrors: true });
}

const ID = "11111111-1111-4111-8111-111111111111";

/** A request, whether it passes, and the issue the Standard Schema call reports first. */
type Case = {
  readonly name: string;
  readonly body: unknown;
  readonly ok: boolean;
  readonly issue?: { readonly path: readonly string[]; readonly key: string };
};

const CASES: readonly Case[] = [
  { name: "an empty request", body: {}, ok: true },
  { name: "eq as a scalar", body: { title: "ship", rank: 3, active: true }, ok: true },
  { name: "eq as null", body: { title: null }, ok: true },
  { name: "operators", body: { title: { startsWith: "a", in: ["a", "b"] } }, ok: true },
  { name: "inList on a field that allows in", body: { id: { inList: [ID] } }, ok: true },
  { name: "between", body: { rank: { between: [1, 9] } }, ok: true },
  { name: "a numeric in its string form", body: { price: { lt: "9.50" } }, ok: true },
  { name: "a bigint in its string form", body: { big: { gte: "9007199254740993" } }, ok: true },
  { name: "a free json operator", body: { meta: { hasKey: "a" } }, ok: true },
  { name: "a free eq on json", body: { meta: { eq: { a: [1] } } }, ok: true },
  { name: "an array overlap", body: { tags: { overlaps: ["a"] } }, ok: true },
  { name: "sort", body: { sort: "rank" }, ok: true },
  { name: "limit and after", body: { limit: 20, after: "abc" }, ok: true },
  { name: "after null", body: { after: null }, ok: true },
  { name: "a relation", body: { owner: { name: "ann", age: { gt: 3 } } }, ok: true },
  {
    name: "everything at once",
    body: { title: "a", sort: "title", limit: 1, after: "x" },
    ok: true,
  },
  {
    name: "an unknown key",
    body: { nope: 1 },
    ok: false,
    issue: { path: ["nope"], key: "unknown_key" },
  },
  {
    name: "a hidden column that is not allowed",
    body: { secret: "x" },
    ok: false,
    issue: { path: ["secret"], key: "unknown_key" },
  },
  {
    name: "a key of Object.prototype",
    body: { constructor: 1 },
    ok: false,
    issue: { path: ["constructor"], key: "unknown_key" },
  },
  {
    name: "an operator the field does not allow",
    body: { rank: { lt: 3 } },
    ok: false,
    issue: { path: ["rank", "lt"], key: "unknown_key" },
  },
  {
    name: "an operator that is not one",
    body: { title: { path: "a" } },
    ok: false,
    issue: { path: ["title", "path"], key: "unknown_key" },
  },
  {
    name: "a scalar on a field without eq",
    body: { score: 1 },
    ok: false,
    issue: { path: ["score"], key: "type" },
  },
  {
    name: "an empty operator object",
    body: { title: {} },
    ok: false,
    issue: { path: ["title"], key: "type" },
  },
  {
    name: "a wrong type",
    body: { rank: "3" },
    ok: false,
    issue: { path: ["rank"], key: "type" },
  },
  {
    name: "a fraction on an integer",
    body: { rank: 1.5 },
    ok: false,
    issue: { path: ["rank"], key: "type" },
  },
  {
    name: "an operator value of the wrong type",
    body: { price: { lt: 9.5 } },
    ok: false,
    issue: { path: ["price", "lt"], key: "type" },
  },
  {
    name: "a list that is not a list",
    body: { title: { in: "a" } },
    ok: false,
    issue: { path: ["title", "in"], key: "type" },
  },
  {
    name: "a list of the wrong type",
    body: { title: { in: ["a", 1] } },
    ok: false,
    issue: { path: ["title", "in"], key: "type" },
  },
  {
    name: "between with one bound",
    body: { rank: { between: [1] } },
    ok: false,
    issue: { path: ["rank", "between"], key: "type" },
  },
  {
    name: "a text operator on a number",
    body: { title: { startsWith: 1 } },
    ok: false,
    issue: { path: ["title", "startsWith"], key: "type" },
  },
  {
    name: "a sort outside the list",
    body: { sort: "secret" },
    ok: false,
    issue: { path: ["sort"], key: "picklist" },
  },
  {
    name: "a sort that is not text",
    body: { sort: 1 },
    ok: false,
    issue: { path: ["sort"], key: "type" },
  },
  {
    name: "a limit of zero",
    body: { limit: 0 },
    ok: false,
    issue: { path: ["limit"], key: "integer_range" },
  },
  {
    name: "a negative limit",
    body: { limit: -5 },
    ok: false,
    issue: { path: ["limit"], key: "integer_range" },
  },
  {
    name: "a limit with a fraction",
    body: { limit: 2.5 },
    ok: false,
    issue: { path: ["limit"], key: "integer_range" },
  },
  {
    name: "a limit past the safe integers",
    body: { limit: 2 ** 60 },
    ok: false,
    issue: { path: ["limit"], key: "integer_range" },
  },
  {
    name: "a limit that is text",
    body: { limit: "20" },
    ok: false,
    issue: { path: ["limit"], key: "type" },
  },
  {
    name: "an after that is a number",
    body: { after: 5 },
    ok: false,
    issue: { path: ["after"], key: "type" },
  },
  {
    name: "an after that is an object",
    body: { after: { id: 1 } },
    ok: false,
    issue: { path: ["after"], key: "type" },
  },
  {
    name: "a relation field the allowlist does not name",
    body: { owner: { id: "x" } },
    ok: false,
    issue: { path: ["owner", "id"], key: "unknown_key" },
  },
  {
    name: "a relation that is not an object",
    body: { owner: "ann" },
    ok: false,
    issue: { path: ["owner"], key: "type" },
  },
  {
    name: "a relation value of the wrong type",
    body: { owner: { age: "x" } },
    ok: false,
    issue: { path: ["owner", "age"], key: "type" },
  },
  { name: "an array", body: [], ok: false, issue: { path: [], key: "type" } },
  { name: "null", body: null, ok: false, issue: { path: [], key: "type" } },
  { name: "text", body: "title=a", ok: false, issue: { path: [], key: "type" } },
];

type Result = { readonly value?: unknown; readonly issues?: readonly unknown[] };

test("the call answers with the result itself, with no preload", () => {
  const hot = standard.validate({ title: "a" }) as Result;
  expect(hot).not.toBeInstanceOf(Promise);
  expect(hot).toEqual({ value: { title: "a" } });
});

test("the Standard Schema call passes and refuses each request with its key", async () => {
  for (const one of CASES) {
    const found = standard.validate(one.body) as Result;
    if (one.ok) {
      expect(found.issues, one.name).toBeUndefined();
      expect(found.value, one.name).toBe(one.body);
      continue;
    }
    const first = found.issues?.[0] as { path: string[]; message: string } | undefined;
    expect(first?.message, one.name).toBe(one.issue?.key);
    expect(first?.path, one.name).toEqual([...(one.issue?.path ?? [])]);
  }
});

test("the JSON Schema of every target accepts the requests the Standard Schema call accepts", () => {
  for (const target of TARGETS) {
    const check = ajv(target).compile(filters["~standard"].jsonSchema.input({ target }));
    for (const one of CASES) expect(check(one.body), `${target}: ${one.name}`).toBe(one.ok);
  }
});

test("a key with no value counts as absent, as a query that left it out does", async () => {
  const found = standard.validate({ title: "a", after: undefined, limit: undefined });
  expect((found as Result).issues).toBeUndefined();
});

test("both accept the same random requests", async () => {
  const keys = [
    "title",
    "rank",
    "price",
    "meta",
    "tags",
    "owner",
    "sort",
    "limit",
    "after",
    "secret",
    "constructor",
  ];
  const ops = ["eq", "in", "inList", "between", "lt", "gt", "startsWith", "hasKey", "overlaps"];
  const scalar = fc.oneof(
    fc.string(),
    fc.integer(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.boolean(),
    fc.constant(null),
  );
  const value: fc.Arbitrary<unknown> = fc.oneof(
    scalar,
    fc.array(scalar, { maxLength: 3 }),
    fc.dictionary(fc.constantFrom(...ops), fc.oneof(scalar, fc.array(scalar, { maxLength: 3 })), {
      maxKeys: 2,
    }),
    fc.dictionary(
      fc.constantFrom("name", "age", "id"),
      fc.oneof(scalar, fc.dictionary(fc.constantFrom(...ops), scalar, { maxKeys: 2 })),
      { maxKeys: 2 },
    ),
  );
  const request = fc.dictionary(fc.constantFrom(...keys), value, { maxKeys: 4 });
  const checks = TARGETS.map((target) =>
    ajv(target).compile(filters["~standard"].jsonSchema.input({ target })),
  );
  fc.assert(
    fc.property(request, (body) => {
      const ok = (standard.validate(body) as Result).issues === undefined;
      for (const check of checks) expect(check(body)).toBe(ok);
    }),
    { numRuns: 3000 },
  );
});

test("the JSON Schema closes the object and writes each target's marker", () => {
  const draft = filters["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  expect(draft.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  expect(draft.additionalProperties).toBe(false);
  expect(Object.keys(draft.properties as object).sort()).toEqual(
    [
      "active",
      "after",
      "big",
      "id",
      "limit",
      "meta",
      "owner",
      "price",
      "rank",
      "score",
      "sort",
      "tags",
      "title",
    ].sort(),
  );
  expect(filters["~standard"].jsonSchema.input({ target: "draft-07" }).$schema).toBe(
    "http://json-schema.org/draft-07/schema#",
  );
  const open = filters["~standard"].jsonSchema.output({ target: "openapi-3.0" });
  expect(open.$schema).toBeUndefined();
  expect(open.properties).toMatchObject({
    after: { type: "string", nullable: true },
    limit: { type: "integer", minimum: 1 },
    sort: { type: "string", enum: ["title", "rank"] },
  });
  // A fresh object each call.
  expect(filters["~standard"].jsonSchema.input({ target: "draft-07" })).not.toBe(
    filters["~standard"].jsonSchema.input({ target: "draft-07" }),
  );
});

test("a value the column type does not pin down is named under x-okmodel", () => {
  const found = filters["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  const note = found["x-okmodel"] as {
    validation: string;
    unchecked: { field: string; key: string }[];
  };
  expect(note.validation).toBe("partial");
  expect(note.unchecked).toContainEqual({ field: "meta", key: "eq" });
  expect(note.unchecked).toContainEqual({ field: "tags", key: "overlaps" });
  expect(note.unchecked).not.toContainEqual({ field: "meta", key: "hasKey" });
  expect(note.unchecked).not.toContainEqual({ field: "rank", key: "eq" });
});

test("any other target is OKM1203", () => {
  for (const target of ["draft-04", "", undefined]) {
    try {
      filters["~standard"].jsonSchema.input({ target: target as string });
      throw new Error("expected OKM1203");
    } catch (error) {
      expect(error).toBeInstanceOf(OkmError);
      expect((error as OkmError).code).toBe("OKM1203");
    }
  }
});

test("the allowlist is checked as filters() checks it", () => {
  const code = (spec: FilterSpec): string | undefined => {
    try {
      shapes.notes.filters(spec);
    } catch (error) {
      return error instanceof OkmError ? error.code : String(error);
    }
    return undefined;
  };
  expect(code({ allow: { secret: ["eq"] } })).toBe("OKM1123");
  expect(code({ sort: ["secret"] })).toBe("OKM1123");
  expect(code({ allow: { title: ["path" as never] } })).toBe("OKM1120");
  expect(code({ allow: { limit: ["eq"] } })).toBe("OKM1120");
  expect(code({ allow: { after: ["eq"] } })).toBe("OKM1120");
  expect(code({ allow: { title: ["eq"] }, sort: ["title"] })).toBeUndefined();
});

test("a table with no rule has a filters validator too", () => {
  const bare = validators(schema({ tables: [table("bare", { id: t.text().primaryKey() })] }));
  const found = bare.bare.filters({ allow: { id: ["eq"] } });
  expect(found["~standard"].validate({ id: "a" })).toEqual({ value: { id: "a" } });
});

test("filters(spec).jsonSchema(target) is the JSON Schema of the request", () => {
  for (const target of TARGETS) {
    expect(filters.jsonSchema(target)).toEqual(filters["~standard"].jsonSchema.input({ target }));
  }
  expect(filters.jsonSchema()).toEqual(
    filters["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
  );
});

test("the shapes cover every operator parse applies", () => {
  const applied: string[] = [];
  for (const op of Object.keys(SHAPES)) {
    try {
      parseQuery({ f: [op] }, [], {});
      applied.push(op);
    } catch {
      // not an operator parse applies
    }
  }
  expect(applied.sort()).toEqual(Object.keys(SHAPES).sort());
  for (const op of [
    "path",
    "matches",
    "similar",
    "wordSimilar",
    "distance",
    "similarity",
    "headline",
    "and",
    "or",
  ]) {
    expect(Object.hasOwn(SHAPES, op)).toBe(false);
    expect(() => parseQuery({ f: [op] }, [], {})).toThrow(OkmError);
  }
});
