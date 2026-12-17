/**
 * Validation rules, Standard Schema rules, and branded skip.
 *
 * These tests do not open a database. The write path is covered in
 * `validate-pg.test.ts`. A table validates its writes because it declares a
 * rule, and `validators(app)` is the request boundary.
 */

import { expect, test } from "bun:test";

import { t, schema, table } from "../src/dialects/pg/index.js";
import { v, validators } from "../src/runtime/validate/index.js";
import { rejection, stubClient } from "./validate-support.js";

const ID = "11111111-1111-4111-8111-111111111111";

const tasks = table(
  "tasks",
  {
    id: t.uuid(),
    title: t.varchar(8).validate([v.trim(), v.min(1, "title_required")]),
    status: t.text().picklist(["draft", "active"]),
    qty: t.integer(),
    email: t
      .text()
      .nullable()
      .validate([v.lowercase(), v.email("email_invalid")]),
    secret: t.text().sensitive(),
    token: t.text().hidden(),
  },
  {
    validate: [
      v.rule(
        (row: { readonly status?: string; readonly qty?: number }) => {
          return row.status !== "active" || (row.qty ?? 0) > 0;
        },
        "qty",
        "qty_required",
      ),
    ],
  },
);

const app = schema({ tables: [tasks] });
const shapes = validators(app);

test("a Zod-like and a Valibot-like schema validate a field", async () => {
  const zodLike = {
    "~standard": {
      version: 1 as const,
      vendor: "zod-like",
      validate(value: unknown) {
        if (typeof value === "string" && value.length >= 2) return { value };
        return { issues: [{ message: "zod_short" }] };
      },
    },
  };
  const valibotLike = {
    "~standard": {
      version: 1 as const,
      vendor: "valibot-like",
      async validate(value: unknown) {
        if (typeof value === "string" && value.includes("@")) return { value: value.trim() };
        return { issues: [{ message: "valibot_email", path: [{ key: "local" }] }] };
      },
    },
  };
  const built = schema({
    tables: [
      table("tasks", {
        title: t.text().validate([v.standard(zodLike)]),
        email: t.text().validate([v.standard(valibotLike)]),
      }),
    ],
  });
  const boundary = validators(built);
  const good = await boundary.tasks.insert.validate({ title: "ok", email: " a@b.c " });
  expect(good).toMatchObject({ title: "ok", email: "a@b.c" });
  expect(Object.isFrozen(good)).toBe(true);
  const issues = await boundary.tasks.insert.check({ title: "x", email: "nope" });
  expect(issues).toEqual([
    { path: ["title"], message: "zod_short" },
    { path: ["email", "local"], message: "valibot_email" },
  ]);
});

test("a branded insert is only valid for the table that sealed it", async () => {
  let posts = 0;
  let drafts = 0;
  const built = schema({
    tables: [
      table("drafts", {
        title: t.text().validate([
          v.min(1, "draft_short"),
          v.rule(
            () => {
              drafts += 1;
              return true;
            },
            "title",
            "draft_counted",
          ),
        ]),
      }),
      table("posts", {
        title: t.text().validate([
          v.min(8, "post_short"),
          v.rule(
            () => {
              posts += 1;
              return true;
            },
            "title",
            "post_counted",
          ),
        ]),
      }),
    ],
  });
  const db = stubClient(built);
  const boundary = validators(built);
  const branded = await boundary.drafts.insert.validate({ title: "short" });
  expect(drafts).toBe(1);
  const error = await rejection(db.posts.insert(branded));
  expect(error.code).toBe("OKM1200");
  expect(error.message).toContain("post_short");
  expect(posts).toBe(1);
  await boundary.drafts.insert.validate(branded);
  expect(drafts).toBe(1);
});

test("transforms run before checks, and a branded value is not checked again", async () => {
  let seen = 0;
  const built = schema({
    tables: [
      table("tasks", {
        title: t.varchar(8).validate([
          v.min(2, "short"),
          v.trim(),
          v.rule(
            () => {
              seen += 1;
              return true;
            },
            "title",
            "counted",
          ),
        ]),
      }),
    ],
  });
  const boundary = validators(built);
  const issues = await boundary.tasks.insert.check({ title: "  a" });
  expect(issues).toEqual([{ path: ["title"], message: "short" }]);
  expect(seen).toBe(1);
  const value = await boundary.tasks.insert.validate({ title: "  ab  " });
  expect(value).toMatchObject({ title: "ab" });
  expect(seen).toBe(2);
  await boundary.tasks.insert.validate(value);
  expect(seen).toBe(2);
});

test("onInsert and onUpdate limit rules", async () => {
  const built = schema({
    tables: [
      table("tasks", {
        title: t
          .text()
          .validate([v.onInsert(), v.min(2, "insert_min"), v.onUpdate(), v.min(4, "update_min")]),
      }),
    ],
  });
  const boundary = validators(built);
  expect(await boundary.tasks.insert.check({ title: "ab" })).toEqual([]);
  expect(await boundary.tasks.insert.check({ title: "a" })).toEqual([
    { path: ["title"], message: "insert_min" },
  ]);
  expect(await boundary.tasks.update.validate({ title: "abcd" })).toMatchObject({
    title: "abcd",
  });
  const failed = await rejection(boundary.tasks.update.validate({ title: "abc" }));
  expect(failed.code).toBe("OKM1200");
  expect(failed.issues).toEqual([{ path: ["title"], message: "update_min" }]);
});

test("check returns issues in column order and does not throw OKM1200", async () => {
  const issues = await shapes.tasks.insert.check({
    id: ID,
    title: "  too-long!",
    status: "nope",
    qty: 1.5,
    email: "Nope",
    secret: "s3cret-value",
    token: "hide-me",
  });
  expect(issues.map((issue) => issue.message)).toEqual([
    "too_long",
    "picklist",
    "integer_range",
    "email_invalid",
  ]);
  const text = JSON.stringify(issues);
  expect(text.includes("s3cret-value")).toBe(false);
  expect(text.includes("hide-me")).toBe(false);
  const failed = await rejection(
    shapes.tasks.insert.validate({ id: ID, secret: "s3cret-value" } as never),
  );
  expect(failed.code).toBe("OKM1200");
  expect(failed.category).toBe("input");
  expect(JSON.stringify(failed).includes("s3cret-value")).toBe(false);
});

test("a guarded field is refused and pick keeps only the named fields", async () => {
  const built = schema({
    tables: [
      table(
        "tasks",
        {
          title: t.text(),
          note: t.text().guarded(),
          extra: t.text().nullable(),
        },
        { validate: [v.derived()] },
      ),
    ],
  });
  const boundary = validators(built);
  const refused = await rejection(
    boundary.tasks.insert.check({ title: "a", note: "nope" } as never),
  );
  expect(refused.code).toBe("OKM1190");
  const issues = await boundary.tasks.insert.omit("extra").check({});
  expect(issues).toEqual([{ path: ["title"], message: "required" }]);
  const picked = await boundary.tasks.insert.pick("extra").check({});
  expect(picked).toEqual([]);
});

test("a list prefixes issues with the row index", async () => {
  const issues = await shapes.tasks.insert.check([
    {
      id: ID,
      title: "ok",
      status: "draft",
      qty: 0,
      secret: "s3cret-value",
      token: "hide-me",
    },
    { id: ID, status: "draft", qty: 1, secret: "s3cret-value", token: "hide-me" },
  ]);
  expect(issues).toEqual([{ path: [1, "title"], message: "required" }]);
});

test("a table validates its writes when it declares a rule, and not otherwise", async () => {
  expect(app.model.tasks?.validate).toBeDefined();
  const bare = schema({ tables: [table("tasks", { title: t.text() })] });
  expect(bare.model.tasks?.validate).toBeUndefined();
  const empty = schema({
    tables: [table("tasks", { title: t.text().validate([]) }, { validate: [] })],
  });
  expect(empty.model.tasks?.validate).toBeUndefined();
  const field = schema({
    tables: [table("tasks", { title: t.text().validate([v.trim()]) })],
  });
  expect(field.model.tasks?.validate).toBeDefined();
  const row = schema({
    tables: [table("tasks", { title: t.text() }, { validate: [v.derived()] })],
  });
  expect(row.model.tasks?.validate).toBeDefined();
  // The boundary exists for a table with no rule too.
  expect(await validators(bare).tasks.insert.check({ title: "ok" })).toEqual([]);
});

test("OKM1200 message names the first failing field and its reason (QA-L12)", async () => {
  const built = schema({
    tables: [
      table("tasks", {
        title: t.text().validate([v.onUpdate(), v.min(4, "update_min")]),
      }),
    ],
  });
  const failed = await rejection(validators(built).tasks.update.validate({ title: "abc" }));
  expect(failed.code).toBe("OKM1200");
  expect(failed.message).toBe("Validation failed: title update_min");
});
