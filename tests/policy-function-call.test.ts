/**
 * A policy calls a function declared in `schema({ functions })` with a typed `fn()` call.
 *
 * Offline: how the call prints, what the policy records, which functions its text links to,
 * where placement puts the function and the call, and what a body-only change plans. The
 * closed loops on Postgres are in `policy-function-call-pg.test.ts`.
 */

import { expect, test } from "bun:test";

import { parseCatalog, serializeCatalog } from "../src/contracts/catalog/document.js";
import type { Catalog, PolicyObject } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { and, or } from "../src/dialects/pg/expr/index.js";
import { fn, type Routine } from "../src/dialects/pg/fn/index.js";
import { ident, schema, sql, table, t } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { lintPlan } from "../src/tooling/migrate/lint.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

function code(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof OkmError ? error.code : "other";
  }
  return "";
}

const session = sessionSettings({ userId: { name: "app.user_id", type: "uuid" } });

function routine(name: string, body: string, namespace?: string) {
  return fn(name, {
    arguments: [{ name: "owner", type: t.uuid() }],
    returns: t.boolean(),
    language: "sql",
    volatility: "stable",
    ...(namespace === undefined ? {} : { namespace }),
    body: sql`${body}`,
  });
}

const isMember = routine("is_member", "begin atomic select owner is not null; end");
const viewer = fn("viewer", {
  returns: t.uuid(),
  language: "sql",
  volatility: "stable",
  body: sql`begin atomic select gen_random_uuid(); end`,
});

type Policies = Parameters<typeof table>[2] extends infer O
  ? O extends { policies?: infer P }
    ? P
    : never
  : never;

function notes(policies: Policies, functions: readonly Routine[] = [isMember, viewer]) {
  return schema({
    functions,
    tables: [
      table(
        "notes",
        { id: t.integer().primaryKey(), ownerId: t.uuid(), level: t.integer() },
        { policies },
      ),
    ],
  });
}

function policy(built: { readonly catalog: Catalog }, name: string): PolicyObject {
  const found = built.catalog.objects.find(
    (object): object is PolicyObject => object.kind === "policy" && object.identity.name === name,
  );
  if (found === undefined) throw new Error(`missing ${name}`);
  return found;
}

test("a typed call prints as a value, as a boolean, and inside or() and and()", () => {
  const built = notes(() => ({
    value: { for: "select", using: { ownerId: viewer() } },
    boolean: { for: "update", using: isMember(ident("ownerId")) },
    either: { for: "delete", using: or([isMember(ident("ownerId")), { level: 1 }]) },
    together: { for: "insert", check: and([isMember(ident("ownerId")), { level: 2 }]) },
    handle: { for: "select", as: "restrictive", using: isMember(session.handles.userId) },
  }));
  expect(policy(built, "value").definition.expression).toBe(`"ownerId" = "public"."viewer"()`);
  expect(policy(built, "boolean").definition.expression).toBe(`"public"."is_member"("ownerId")`);
  expect(policy(built, "either").definition.expression).toBe(
    `(("public"."is_member"("ownerId")) or ("level" = 1))`,
  );
  expect(policy(built, "together").definition.expression).toBe(
    `("public"."is_member"("ownerId") and "level" = 2)`,
  );
  expect(policy(built, "handle").definition.expression).toContain(
    `"public"."is_member"((select nullif(current_setting('app.user_id', true), '')::uuid))`,
  );
});

test("a literal, null, and a nested call are arguments", () => {
  const two = fn("pick", {
    arguments: [
      { name: "a", type: t.text() },
      { name: "b", type: t.integer() },
      { name: "c", type: t.uuid() },
    ],
    returns: t.boolean(),
    language: "sql",
    volatility: "stable",
    body: sql`begin atomic select true; end`,
  });
  const built = notes(() => ({ p: { for: "select", using: two("it's", 3, null) } }), [two]);
  expect(policy(built, "p").definition.expression).toBe(`"public"."pick"('it''s', 3, null)`);
});

test("a policy records each function it calls once, and links to it", () => {
  const built = notes(() => ({
    p: {
      for: "update",
      using: or([isMember(ident("ownerId")), isMember(ident("ownerId"))]),
      check: isMember(ident("ownerId")),
    },
    q: { for: "select", using: { ownerId: viewer() } },
  }));
  const p = policy(built, "p");
  expect(p.definition.calls).toEqual([
    { namespace: { form: "static", name: "public" }, name: "is_member", argTypes: ["uuid"] },
  ]);
  expect(p.dependencies.map((edge) => edge.target)).toContainEqual({
    kind: "function",
    namespace: { form: "static", name: "public" },
    name: "is_member",
    argTypes: ["uuid"],
  });
  // `viewer` is not called by `p`.
  expect(
    p.dependencies.some((edge) => edge.target.kind === "function" && edge.target.name === "viewer"),
  ).toBe(false);
  expect(policy(built, "q").definition.calls?.map((call) => call.name)).toEqual(["viewer"]);
});

test("calls survive serialize and parse, and a policy without one has none", () => {
  const built = notes(() => ({
    p: { for: "select", using: isMember(ident("ownerId")) },
    q: { for: "select", using: { level: 1 } },
  }));
  const parsed = parseCatalog(serializeCatalog(built.catalog));
  expect(policy({ catalog: parsed }, "p").definition.calls?.[0]?.name).toBe("is_member");
  expect(policy({ catalog: parsed }, "p").dependencies).toEqual(policy(built, "p").dependencies);
  expect("calls" in policy(built, "q").definition).toBe(false);
  expect(serializeCatalog(parsed)).toBe(serializeCatalog(built.catalog));
});

test("a typed call to a function schema({ functions }) does not declare is OKM1938", () => {
  const stray = routine("stray", "begin atomic select true; end");
  expect(
    code(() => notes(() => ({ p: { for: "select", using: stray(ident("ownerId")) } })).catalog),
  ).toBe("OKM1938");
  // The same call to a declared function is accepted.
  expect(
    code(
      () =>
        notes(() => ({ p: { for: "select", using: stray(ident("ownerId")) } }), [stray]).catalog,
    ),
  ).toBe("");
  // Raw sql text is the escape hatch.
  expect(
    code(() => notes(() => ({ p: { for: "select", using: sql`stray("ownerId")` } })).catalog),
  ).toBe("");
});

/** The functions `sql` text links to, by `schema.name`. */
function linked(text: string, functions: readonly Routine[]): string[] {
  const built = notes(() => ({ p: { for: "select", using: sql`${text}` } }), functions);
  return policy(built, "p")
    .dependencies.flatMap((edge) =>
      edge.target.kind === "function" && edge.target.namespace.form === "static"
        ? [`${edge.target.namespace.name}.${edge.target.name}`]
        : [],
    )
    .sort();
}

test("raw sql text links on an identifier boundary and with its schema", () => {
  const tenant = routine("tenant", "begin atomic select true; end");
  const other = routine("tenant", "begin atomic select false; end", "oke");
  // `xtenant(` is another function.
  expect(linked(`xtenant("ownerId")`, [tenant])).toEqual([]);
  expect(linked(`"xtenant"("ownerId")`, [tenant])).toEqual([]);
  expect(linked(`tenant("ownerId")`, [tenant])).toEqual(["public.tenant"]);
  expect(linked(`"tenant"("ownerId")`, [tenant])).toEqual(["public.tenant"]);
  // `public.tenant()` is not the function in `oke`, and `oke.tenant()` is not the one in `public`.
  expect(linked(`public.tenant("ownerId")`, [other])).toEqual([]);
  expect(linked(`"public"."tenant"("ownerId")`, [other])).toEqual([]);
  expect(linked(`public.tenant("ownerId")`, [tenant, other])).toEqual(["public.tenant"]);
  expect(linked(`oke.tenant("ownerId")`, [tenant, other])).toEqual(["oke.tenant"]);
  expect(linked(`"oke"."tenant"("ownerId")`, [tenant, other])).toEqual(["oke.tenant"]);
});

test("placement moves a default function and its call, and keeps a named namespace", () => {
  const member = routine("is_member", "begin atomic select owner is not null; end", "oke");
  const built = notes(
    () => ({
      p: { for: "select", using: { ownerId: viewer() } },
      q: { for: "update", using: member(ident("ownerId")) },
    }),
    [viewer, member],
  );
  const named = [
    {
      kind: "function" as const,
      namespace: { form: "static" as const, name: "oke" },
      name: "is_member",
      argTypes: ["uuid"],
    },
  ];
  const placed = placeCatalog(built.catalog, "app", new Map(), named);
  const homes = Object.fromEntries(
    placed.objects.flatMap((object) =>
      object.kind === "function" && object.identity.namespace.form === "static"
        ? [[object.identity.name, object.identity.namespace.name]]
        : [],
    ),
  );
  expect(homes).toEqual({ viewer: "app", is_member: "oke" });
  expect(policy({ catalog: placed }, "p").definition.expression).toBe(
    `"ownerId" = "app"."viewer"()`,
  );
  expect(policy({ catalog: placed }, "q").definition.expression).toBe(
    `"oke"."is_member"("ownerId")`,
  );
  // Every edge of the policy still points at an object the placed catalog has.
  const keys = new Set(placed.objects.map((object) => JSON.stringify(object.identity)));
  for (const object of placed.objects.filter((one) => one.kind === "policy")) {
    for (const edge of object.dependencies)
      expect(keys.has(JSON.stringify(edge.target))).toBe(true);
  }
  // Under `public` nothing moves, so a catalog without a config namespace keeps its text and hash.
  expect(placeCatalog(built.catalog, "public", new Map(), named)).toBe(built.catalog);
});

test("a body-only function change replaces the function and leaves its policies alone", () => {
  const before = notes(
    () => ({ p: { for: "select", using: isMember(ident("ownerId")) } }),
    [routine("is_member", "begin atomic select owner is not null; end")],
  );
  const after = notes(
    () => ({ p: { for: "select", using: isMember(ident("ownerId")) } }),
    [routine("is_member", "begin atomic select owner is not null and true; end")],
  );
  const plan = planMigration({ before: before.catalog, after: after.catalog, name: "body" });
  const text = plan.steps.map((step) => step.sql).join("\n");
  expect(text).toContain("create or replace function");
  expect(text).not.toMatch(/drop policy|create policy/i);
  const codes = lintPlan(plan, before.catalog, after.catalog).map((finding) => finding.code);
  expect(codes).not.toContain("OKM1550");
});

test("a function that is dropped and created again still recreates its policies", () => {
  const before = notes(
    () => ({ p: { for: "select", using: isMember(ident("ownerId")) } }),
    [routine("is_member", "begin atomic select owner is not null; end")],
  );
  // A new return type is not a replace: the function is dropped and created.
  const changed = fn("is_member", {
    arguments: [{ name: "owner", type: t.uuid() }],
    returns: t.integer(),
    language: "sql",
    volatility: "stable",
    body: sql`begin atomic select 1; end`,
  });
  const after = notes(
    () => ({ p: { for: "select", using: changed(ident("ownerId")) } }),
    [changed],
  );
  const text = planMigration({ before: before.catalog, after: after.catalog, name: "type" })
    .steps.map((step) => step.sql)
    .join("\n");
  expect(text).toMatch(/drop policy/i);
  expect(text).toMatch(/create policy/i);
});
