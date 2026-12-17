/**
 * Route shapes of `validators(app)`: `key`, `updateBy`, `insertIn`, and `scope`.
 *
 * Path values are text. A shape reads them by param name and returns them by
 * column name, coerced the way the column reads a body field. No database.
 */

import { describe, expect, test } from "bun:test";

import { index, schema, sql, t, table } from "../src/dialects/pg/index.js";
import { archivable } from "../src/runtime/traits/index.js";
import { validators } from "../src/runtime/validate/index.js";
import { rejection, thrown } from "./validate-support.js";

const orgs = table("orgs", { id: t.integer().primaryKey(), name: t.text() });
const projects = table("projects", {
  id: t.integer().primaryKey(),
  orgId: t.integer().references("orgs"),
  slug: t.text().unique(),
  name: t.text(),
});
const tasks = table(
  "tasks",
  {
    id: t.uuid().primaryKey(),
    projectId: t.integer().references("projects"),
    ownerId: t.integer().references("orgs").nullable(),
    orgId: t.integer(),
    slug: t.text(),
    code: t.text(),
    big: t.bigint({ as: "bigint" }),
    title: t.text(),
    done: t.boolean().default(false),
  },
  {
    unique: { orgSlug: ["orgId", "slug"] },
    indexes: (c) => [index(c.code).unique()],
  },
);
const links = table("links", {
  id: t.integer().primaryKey(),
  projectId: t.integer().references("projects"),
  note: t.text().nullable(),
});
const app = schema({ tables: [orgs, projects, tasks, links] });
const shapes = validators(app) as any;

const UUID = "0b6b8f5e-3c52-4b5f-9d3a-1c2d3e4f5a6b";

describe("key", () => {
  test("serial primary key", async () => {
    const key = shapes.projects.key();
    expect(await key.validate({ id: "42" })).toEqual({ id: 42 });
    expect(key.path).toEqual([{ param: "id", column: "id" }]);
  });

  test("uuid primary key is checked", async () => {
    const key = shapes.tasks.key();
    expect(await key.validate({ id: UUID })).toEqual({ id: UUID });
    const bad = await key.check({ id: "nope" });
    expect(bad).toEqual([{ path: ["id"], message: "uuid" }]);
  });

  test("a unique column, by name", async () => {
    const key = shapes.projects.key("slug");
    expect(await key.validate({ slug: "alpha" })).toEqual({ slug: "alpha" });
    expect(key.path).toEqual([{ param: "slug", column: "slug" }]);
  });

  test("a unique index with no predicate", async () => {
    expect(await shapes.tasks.key("code").validate({ code: "T-1" })).toEqual({
      code: "T-1",
    });
  });

  test("a composite unique key, by name", async () => {
    const key = shapes.tasks.key("orgId", "slug");
    expect(await key.validate({ orgId: "7", slug: "x" })).toEqual({
      orgId: 7,
      slug: "x",
    });
    expect(key.path).toEqual([
      { param: "orgId", column: "orgId" },
      { param: "slug", column: "slug" },
    ]);
  });

  test("param name to column", async () => {
    const key = shapes.tasks.key({ taskId: "id" });
    expect(await key.validate({ taskId: UUID })).toEqual({ id: UUID });
    expect(key.path).toEqual([{ param: "taskId", column: "id" }]);
    const composite = shapes.tasks.key({ org: "orgId", s: "slug" });
    expect(await composite.validate({ org: "3", s: "q" })).toEqual({
      orgId: 3,
      slug: "q",
    });
  });

  test("a key with a parent foreign key", async () => {
    const key = shapes.tasks.key({ projectId: "projectId", taskId: "id" });
    expect(await key.validate({ projectId: "5", taskId: UUID })).toEqual({
      id: UUID,
      projectId: 5,
    });
  });

  test("coercion", async () => {
    const key = shapes.projects.key();
    expect(await key.validate({ id: "-3" })).toEqual({ id: -3 });
    expect(await key.check({ id: "abc" })).toEqual([{ path: ["id"], message: "type" }]);
    expect(await key.check({ id: "99999999999" })).toEqual([
      { path: ["id"], message: "integer_range" },
    ]);
    expect(await key.check({ id: 42 })).toEqual([{ path: ["id"], message: "type" }]);
  });

  test("missing and unknown inputs", async () => {
    const key = shapes.projects.key();
    expect(await key.check({})).toEqual([{ path: ["id"], message: "required" }]);
    expect(await key.check({ id: "1", extra: "x" })).toEqual([
      { path: ["extra"], message: "unknown_key" },
    ]);
    expect(await key.check("1")).toEqual([{ path: [], message: "type" }]);
  });

  test("validate throws OKM1200 with the issues", async () => {
    const error = await rejection(shapes.projects.key().validate({ id: "x" }));
    expect(error.code).toBe("OKM1200");
    expect((error as any).issues).toEqual([{ path: ["id"], message: "type" }]);
  });

  test("is a Standard Schema", () => {
    const key = shapes.projects.key();
    expect(key["~standard"].vendor).toBe("okmodel");
    expect(key["~standard"].validate({ id: "9" })).toEqual({
      value: { id: 9 },
    });
    expect(key["~standard"].validate({ id: "z" })).toEqual({
      issues: [{ path: ["id"], message: "type" }],
    });
  });
});

describe("bigint", () => {
  const items = table("items", { id: t.bigint({ as: "bigint" }).primaryKey() });
  const flat = table("flat", { id: t.bigint({ as: "number" }).primaryKey() });
  const text = table("text_items", { id: t.bigint().primaryKey() });
  const local = validators(schema({ tables: [items, flat, text] })) as any;

  test("reads as the column does", async () => {
    expect(await local.items.key().validate({ id: "9007199254740993" })).toEqual({
      id: 9007199254740993n,
    });
    expect(await local.flat.key().validate({ id: "12" })).toEqual({ id: 12 });
    expect(await local.text_items.key().validate({ id: "12" })).toEqual({
      id: "12",
    });
    expect(await local.items.key().check({ id: "1.5" })).toEqual([
      { path: ["id"], message: "integer_range" },
    ]);
  });
});

describe("updateBy", () => {
  test("key plus the set fields", async () => {
    const shape = shapes.projects.updateBy();
    expect(await shape.validate({ id: "4", name: "n" })).toEqual({
      id: 4,
      name: "n",
    });
    expect(await shape.validate({ id: "4" })).toEqual({ id: 4 });
  });

  test("a unique column and a mapped param", async () => {
    expect(await shapes.projects.updateBy("slug").validate({ slug: "a", name: "n" })).toEqual({
      slug: "a",
      name: "n",
    });
    expect(
      await shapes.tasks.updateBy({ taskId: "id" }).validate({ taskId: UUID, title: "t" }),
    ).toEqual({ id: UUID, title: "t" });
  });

  test("key and parent scope", async () => {
    const shape = shapes.tasks.updateBy({ pid: "projectId", taskId: "id" });
    const out = await shape.validate({
      pid: "2",
      taskId: UUID,
      title: "t",
      done: true,
    });
    expect(out).toEqual({ projectId: 2, id: UUID, title: "t", done: true });
    expect(Object.keys(out).slice(0, 2)).toEqual(["projectId", "id"]);
    expect(shape.path).toEqual([
      { param: "pid", column: "projectId" },
      { param: "taskId", column: "id" },
    ]);
  });

  test("the set cannot change a key or a mapped column", async () => {
    const shape = shapes.tasks.updateBy({
      projectId: "projectId",
      taskId: "id",
    });
    const found = await shape.check({
      projectId: "2",
      taskId: UUID,
      title: "t",
      id: UUID,
    });
    expect(found).toEqual([{ path: ["id"], message: "path_key" }]);
    const parent = shapes.tasks.updateBy({ pid: "projectId", taskId: "id" });
    expect(await parent.check({ pid: "2", taskId: UUID, projectId: 9 })).toEqual([
      { path: ["projectId"], message: "path_key" },
    ]);
  });

  test("a body field that does not exist, and the body's own checks", async () => {
    const shape = shapes.projects.updateBy();
    expect(await shape.check({ id: "1", nope: 1 })).toEqual([
      { path: ["nope"], message: "unknown_key" },
    ]);
    expect(await shape.check({ id: "1", name: 5 })).toEqual([{ path: ["name"], message: "type" }]);
  });

  test("a foreign key that is not mapped stays settable", async () => {
    expect(await shapes.projects.updateBy().validate({ id: "1", orgId: 3 })).toEqual({
      id: 1,
      orgId: 3,
    });
  });
});

describe("insertIn", () => {
  test("the path value is used", async () => {
    const shape = shapes.tasks.insertIn({ pid: "projectId" });
    const out = await shape.validate({
      pid: "7",
      id: UUID,
      orgId: 1,
      slug: "s",
      code: "c",
      big: "5",
      title: "t",
    });
    expect(out.projectId).toBe(7);
    expect(out.title).toBe("t");
    expect(shape.path).toEqual([{ param: "pid", column: "projectId" }]);
  });

  test("the body cannot set a mapped column", async () => {
    const shape = shapes.tasks.insertIn({ projectId: "projectId" });
    const found = await shape.check({
      projectId: "7",
      id: UUID,
      orgId: 1,
      slug: "s",
      code: "c",
      big: "5",
      title: "t",
    });
    expect(found).toEqual([]);
    const body = await shapes.tasks.insertIn({ pid: "projectId" }).check({
      pid: "7",
      projectId: 8,
      id: UUID,
      orgId: 1,
      slug: "s",
      code: "c",
      big: "5",
      title: "t",
    });
    expect(body).toEqual([{ path: ["projectId"], message: "path_key" }]);
  });

  test("a missing insert field is required, a missing param too", async () => {
    const shape = shapes.tasks.insertIn({ pid: "projectId" });
    const found = await shape.check({ id: UUID });
    expect(found).toContainEqual({ path: ["pid"], message: "required" });
    expect(found).toContainEqual({ path: ["title"], message: "required" });
    expect(found.some((item: any) => item.path[0] === "projectId")).toBe(false);
  });
});

describe("scope", () => {
  test("only the foreign key fields", async () => {
    const shape = shapes.tasks.scope({ projectId: "projectId" });
    expect(await shape.validate({ projectId: "3" })).toEqual({ projectId: 3 });
    expect(await shape.check({ projectId: "3", title: "x" })).toEqual([
      { path: ["title"], message: "unknown_key" },
    ]);
    expect(shape.path).toEqual([{ param: "projectId", column: "projectId" }]);
  });
});

describe("build-time errors", () => {
  test("a column that is not a unique key", () => {
    const error = thrown(() => shapes.tasks.key("title"));
    expect(error.code).toBe("OKM1104");
    expect(error.message).toContain("not the primary key or a unique index");
    expect(thrown(() => shapes.tasks.key("orgId")).code).toBe("OKM1104");
    expect(thrown(() => shapes.tasks.updateBy("title")).message).toContain(
      "not the primary key or a unique index",
    );
  });

  test("an extra column that is not a foreign key", () => {
    const error = thrown(() => shapes.tasks.key({ id: "id", slug: "slug" }));
    expect(error.code).toBe("OKM1120");
    expect(error.message).toContain("is not a foreign key");
    expect(thrown(() => shapes.tasks.updateBy({ id: "id", title: "title" })).message).toContain(
      "is not a foreign key",
    );
  });

  test("insertIn and scope take foreign keys only", () => {
    expect(thrown(() => shapes.tasks.insertIn({ slug: "slug" })).message).toContain(
      "is not a foreign key",
    );
    expect(thrown(() => shapes.tasks.scope({ id: "id" })).code).toBe("OKM1120");
    expect(thrown(() => shapes.tasks.scope()).code).toBe("OKM1120");
    expect(thrown(() => shapes.tasks.insertIn({})).code).toBe("OKM1120");
  });

  test("a column the table does not have, with a suggestion", () => {
    const error = thrown(() => shapes.tasks.key("slugg"));
    expect(error.code).toBe("OKM1120");
    expect(error.message).toContain("Did you mean `slug`?");
    expect(thrown(() => shapes.tasks.key({ a: "nope" })).code).toBe("OKM1120");
  });

  test("a bad call", () => {
    expect(thrown(() => shapes.tasks.key("id", { a: "id" })).code).toBe("OKM1120");
    expect(thrown(() => shapes.tasks.key({ a: "id" }, { b: "id" })).code).toBe("OKM1120");
    expect(thrown(() => shapes.tasks.key({ a: 1 })).code).toBe("OKM1120");
    expect(thrown(() => shapes.tasks.key("id", "id")).code).toBe("OKM1120");
    expect(thrown(() => shapes.tasks.key({ a: "id", b: "id" })).code).toBe("OKM1120");
    // a param named as another column is ambiguous
    expect(thrown(() => shapes.tasks.updateBy({ title: "id" })).code).toBe("OKM1120");
  });

  test("a table with no primary key", () => {
    const loose = table("loose", { a: t.text(), b: t.text() });
    const bare = validators(schema({ tables: [loose] })) as any;
    expect(thrown(() => bare.loose.key()).code).toBe("OKM1120");
  });
});

describe("tenancy", () => {
  test("the tenant key is not a path field", async () => {
    const { columnTenancy } = await import("../src/runtime/tenancy/index.js");
    const boards = table("boards", {
      id: t.uuid().primaryKey(),
      title: t.text(),
    });
    const scoped = validators(
      schema({
        tables: [boards],
        tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      }),
    ) as any;
    const key = scoped.boards.key();
    expect(key.path).toEqual([{ param: "id", column: "id" }]);
    expect(await key.validate({ id: UUID })).toEqual({ id: UUID });
  });
});

describe("JSON Schema", () => {
  test("key: input is text by param, output is the column by name", () => {
    const key = shapes.tasks.key({ taskId: "id" });
    const input = key.jsonSchema();
    expect(input).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        taskId: {
          type: "string",
          format: "uuid",
          "x-okmodel": { in: "path", param: "taskId", column: "id" },
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    });
    const output = key["~standard"].jsonSchema.output({
      target: "draft-2020-12",
    });
    expect(Object.keys(output.properties)).toEqual(["id"]);
    expect(output.properties.id["x-okmodel"]).toEqual({
      in: "path",
      param: "taskId",
      column: "id",
    });
  });

  test("an integer key is digit text in and a number out", () => {
    const key = shapes.projects.key();
    expect(key.jsonSchema().properties.id).toEqual({
      type: "string",
      pattern: "^-?\\d+$",
      "x-okmodel": { in: "path", param: "id", column: "id" },
    });
    const output = key["~standard"].jsonSchema.output({ target: "draft-07" });
    expect(output.properties.id.type).toBe("integer");
    expect(output.$schema).toBe("http://json-schema.org/draft-07/schema#");
  });

  test("scope", () => {
    const json = shapes.tasks.scope({ projectId: "projectId" }).jsonSchema("openapi-3.0");
    expect(json.$schema).toBeUndefined();
    expect(json.required).toEqual(["projectId"]);
    expect(json.properties.projectId["x-okmodel"].in).toBe("path");
  });

  test("updateBy: path fields first, the update fields after, none required", () => {
    const json = shapes.tasks.updateBy({ pid: "projectId", taskId: "id" }).jsonSchema();
    expect(Object.keys(json.properties).slice(0, 2)).toEqual(["pid", "taskId"]);
    expect(json.required).toEqual(["pid", "taskId"]);
    expect(json.properties.title).toEqual({ type: "string" });
    expect(json.properties.projectId).toBeUndefined();
    expect(json.properties.id).toBeUndefined();
    expect(json.additionalProperties).toBe(false);
  });

  test("insertIn: the insert fields stay required, the mapped one moves to the path", () => {
    const json = shapes.tasks.insertIn({ pid: "projectId" }).jsonSchema();
    expect(json.required).toEqual(expect.arrayContaining(["pid", "title", "slug"]));
    expect(json.properties.projectId).toBeUndefined();
    expect(json.properties.pid["x-okmodel"]).toEqual({
      in: "path",
      param: "pid",
      column: "projectId",
    });
  });

  test("an unsupported target is OKM1203", () => {
    expect(thrown(() => shapes.tasks.key().jsonSchema("nope")).code).toBe("OKM1203");
  });
});

describe("path metadata", () => {
  test("is frozen", () => {
    const key = shapes.tasks.key({ taskId: "id" });
    expect(Object.isFrozen(key)).toBe(true);
    expect(Object.isFrozen(key.path)).toBe(true);
    expect(Object.isFrozen(key.path[0])).toBe(true);
  });

  test("a passing value is frozen", async () => {
    expect(Object.isFrozen(await shapes.projects.key().validate({ id: "1" }))).toBe(true);
  });
});

describe("no cost until called", () => {
  test("a table that never calls a route shape does not read its keys", () => {
    let calls = 0;
    const lazy = table(
      "lazy",
      { id: t.integer().primaryKey(), code: t.text() },
      {
        indexes: (c) => {
          calls += 1;
          return [index(c.code).unique()];
        },
      },
    );
    const built = schema({ tables: [lazy] });
    const before = calls;
    const api = validators(built) as any;
    void api.lazy.insert;
    expect(calls).toBe(before);
    api.lazy.key("code");
    expect(calls).toBeGreaterThan(before);
  });
});

describe("partial unique indexes", () => {
  const accounts = table(
    "accounts",
    {
      id: t.integer().primaryKey(),
      email: t.text(),
      status: t.text(),
      name: t.text(),
    },
    {
      indexes: (c) => [
        index(c.email)
          .unique()
          .where(sql`status = 'active'`),
      ],
    },
  );
  const docs = table(
    "docs",
    { id: t.integer().primaryKey(), slug: t.text().unique(), title: t.text() },
    { traits: [archivable()] },
  );
  const folders = table("folders", {
    id: t.integer().primaryKey(),
    name: t.text(),
  });
  const pages = table(
    "pages",
    {
      id: t.integer().primaryKey(),
      folderId: t.integer().references("folders"),
      slug: t.text(),
      title: t.text(),
    },
    { unique: { folderSlug: ["folderId", "slug"] }, traits: [archivable()] },
  );
  const plain = table(
    "plain",
    { id: t.integer().primaryKey(), code: t.text() },
    { indexes: (c) => [index(c.code).unique()] },
  );
  const built = validators(schema({ tables: [accounts, docs, folders, pages, plain] })) as any;

  test("an archivable unique key reads one live row", async () => {
    expect(await built.docs.key("slug").validate({ slug: "a" })).toEqual({
      slug: "a",
    });
    const shape = built.docs.updateBy("slug");
    expect(await shape.validate({ slug: "a", title: "t" })).toEqual({
      slug: "a",
      title: "t",
    });
  });

  test("a composite archivable unique with its foreign-key parent", async () => {
    const key = built.pages.key("folderId", "slug");
    expect(await key.validate({ folderId: "2", slug: "x" })).toEqual({
      folderId: 2,
      slug: "x",
    });
    expect(
      await built.pages
        .key({ folderId: "folderId", slug: "slug" })
        .check({ folderId: "2", slug: "x" }),
    ).toEqual([]);
  });

  test("a plain unique index counts", async () => {
    expect(await built.plain.key("code").validate({ code: "c" })).toEqual({
      code: "c",
    });
  });

  test("a partial unique index with another predicate is OKM1104 and names it", () => {
    for (const call of [
      () => built.accounts.key("email"),
      () => built.accounts.updateBy("email"),
    ]) {
      const error = thrown(call);
      expect(error.code).toBe("OKM1104");
      expect(error.message).toContain(
        "The unique index on email holds only where status = 'active'.",
      );
      expect(error.message).toContain("Accepted: (id).");
    }
  });
});
