/**
 * A signed handle inside every helper of `okmodel/expr`: the policy links to the getter, and the
 * getter's name follows the namespace. A view and a `select` print the same call.
 *
 * The two tables below are checked against the source, so a node kind or a helper added later
 * fails here until it has a row. The closed loop on Postgres is `policy-signed-list-pg.test.ts`.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { catalogHash } from "../src/contracts/catalog/document.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { nodeOf } from "../src/dialects/pg/expr/brand.js";
import * as helpers from "../src/dialects/pg/expr/index.js";
import type { Expr } from "../src/dialects/pg/expr/index.js";
import type { Node } from "../src/dialects/pg/expr/node.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { ident, schema, sql, t, table } from "../src/dialects/pg/index.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import "../src/dialects/pg/policy.js";
import { view } from "../src/dialects/pg/view/index.js";
import { createClient } from "../src/runtime/client.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/rls.js";

const {
  add,
  and,
  atTimeZone,
  call,
  caseWhen,
  cast,
  coalesce,
  col,
  concat,
  currentUser,
  div,
  extract,
  field,
  includes,
  isEmptyRange,
  jsonText,
  length,
  lower,
  mod,
  mul,
  nullif,
  or,
  rangeAgg,
  setting,
  setweight,
  sub,
  toTsvector,
  upper,
} = helpers;

const session = sessionSettings(
  { scope: { type: "text" }, scopes: { type: "text[]" } },
  { signed: { keys: ["k".repeat(40)], maxAge: "30s" } },
);
const h = session.handles;
const tenancy = rlsTenancy({ key: "tenantId", type: "uuid" });

/** The handle with no TypeScript type. These tests read the printed text, and nothing runs it. */
const scope = h.scope as unknown as Expr<never, false, "stable">;

const named = fn("named", {
  arguments: [{ name: "v", type: t.text() }],
  returns: t.boolean(),
  language: "sql",
  volatility: "stable",
  body: sql`select v is not null`,
});

/** The policy `using` makes, in the namespace of a config. */
function policyOf(using: unknown, namespace = "app") {
  const built = schema({
    tenancy,
    session,
    functions: [named],
    tables: [
      table(
        "notes",
        { id: t.integer().primaryKey(), body: t.text() },
        { policies: () => ({ read: { as: "restrictive", for: "select", using: using as never } }) },
      ),
    ],
  });
  const found = placeCatalog(built.catalog, namespace, new Map()).objects.find(
    (object) => object.kind === "policy" && object.identity.name === "read",
  );
  if (found?.kind !== "policy") throw new Error("missing policy");
  const definition = found.definition as {
    readonly expression: string;
    readonly calls?: readonly { readonly name: string; readonly namespace: unknown }[];
  };
  const home = { form: "static", name: namespace } as const;
  return {
    text: definition.expression,
    calls: (definition.calls ?? [])
      .filter((item) => Bun.deepEquals(item.namespace, home))
      .map((item) => item.name),
    edges: found.dependencies.flatMap(({ target }) =>
      target.kind === "function" && Bun.deepEquals(target.namespace, home) ? [target.name] : [],
    ),
  };
}

/** Checks that a policy links to one function and names it in the config's schema only. */
function expectLink(using: unknown, name: string): void {
  const policy = policyOf(using);
  expect(policy.calls).toContain(name);
  expect(policy.edges).toContain(name);
  expect(policy.text).toContain(`"app"."${name}"(`);
  expect(policy.text).not.toContain("public");
  // The raw tenant setting, which a signed session never sets.
  expect(policy.text).not.toContain("app.tenant");
}

/** An expression over a node no helper builds from a handle: `range()` takes only columns. */
function over(node: Node): Expr {
  const expr = lower("x") as unknown as Record<symbol, Node>;
  expr[Symbol.for("okmodel.expr")] = node;
  return expr as unknown as Expr;
}

/** A handle in each operand of each node kind. `null` is a kind with no operand and no handle. */
const KINDS: Readonly<Record<Node["k"], readonly Expr[] | null>> = {
  col: null,
  lit: null,
  user: null,
  call: [scope],
  setting: [tenancy.tenant],
  field: [field(scope as never, "part")],
  op: [add(scope, 1), add(1, scope)],
  fn: [coalesce(scope, "x"), coalesce("x", scope)],
  range: [
    over({ k: "range", a: nodeOf(scope), b: { k: "lit", v: 1 }, bounds: "[)", ctor: "int4range" }),
    over({ k: "range", a: { k: "lit", v: 1 }, b: nodeOf(scope), bounds: "[)", ctor: "int4range" }),
  ],
  concat: [concat(scope, "x"), concat("x", scope)],
  cast: [cast(scope, "text")],
  json: [jsonText(scope, "key")],
  extract: [extract("year", scope)],
  tz: [atTimeZone(scope, "UTC")],
  case: [
    caseWhen([[{ body: scope }, "x"]], "y"),
    caseWhen([[{ id: 1 }, scope]], "y"),
    caseWhen([[{ id: 1 }, "x"]], scope),
  ],
  and: [and([scope, { id: 1 }]), and([{ id: 1 }, { body: scope }])],
  or: [or([scope, { id: 1 }]), or([{ id: 1 }, { body: scope }])],
  includes: [includes(h.scopes, scope), includes(setting("app.x", "text[]"), scope)],
};

const getterOf = (kind: string): string =>
  kind === "setting" ? "okm_ctx_tenant" : "okm_ctx_scope";

test("the table of node kinds is the union in node.ts", () => {
  const source = readFileSync(join(import.meta.dir, "../src/dialects/pg/expr/node.ts"), "utf8");
  const declared = [...source.matchAll(/readonly k: "(\w+)"/g)].map((match) => match[1]!);
  expect(Object.keys(KINDS).sort()).toEqual([...new Set(declared)].sort());
});

for (const [kind, values] of Object.entries(KINDS)) {
  if (values === null) continue;
  test(`a handle inside a ${kind} node links the policy to its getter`, () => {
    for (const value of values) expectLink(value, getterOf(kind));
  });
  // `concat` is printed by the printer the expression carries, and `coalesce` by the index printer.
  test(`a handle inside a ${kind} node links at any depth`, () => {
    for (const value of values) {
      expectLink(concat(value as never, "x"), getterOf(kind));
      expectLink({ body: coalesce(value as never, "x") }, getterOf(kind));
      expectLink(or([includes(h.scopes, concat(value as never)), { id: 1 }]), getterOf(kind));
    }
  });
}

/** Every helper with a handle as an operand. `null` is one that takes no expression. */
const HELPERS: Readonly<Record<keyof typeof helpers, (() => Expr) | null>> = {
  add: () => add(scope, 1),
  and: () => and([scope]),
  atTimeZone: () => atTimeZone(scope, "UTC"),
  call: null,
  caseWhen: () => caseWhen([[{ id: 1 }, scope]], "y"),
  cast: () => cast(scope, "text"),
  coalesce: () => coalesce(scope, "x"),
  col: null,
  concat: () => concat(scope),
  currentUser: null,
  div: () => div(scope, 2),
  extract: () => extract("year", scope),
  field: () => field(scope as never, "part"),
  includes: () => includes(h.scopes, scope),
  isEmpty: null,
  isEmptyRange: () => isEmptyRange(scope),
  jsonText: () => jsonText(scope, "key"),
  length: () => length(scope),
  lower: () => lower(scope as Expr<string, false, "stable">),
  mod: () => mod(scope, 2),
  mul: () => mul(scope, 2),
  now: null,
  nullif: () => nullif(scope, "x"),
  or: () => or([scope]),
  range: null,
  rangeAgg: () => rangeAgg(scope),
  setting: null,
  settingList: null,
  setweight: () => setweight(scope, "A"),
  sub: () => sub(scope, 1),
  toTsvector: () => toTsvector("english", scope),
  upper: () => upper(scope as Expr<string, false, "stable">),
};

test("the table of helpers is what okmodel/expr exports", () => {
  const exported = Object.entries(helpers).flatMap(([name, value]) =>
    typeof value === "function" ? [name] : [],
  );
  expect(Object.keys(HELPERS).sort()).toEqual(exported.sort());
});

for (const [name, build] of Object.entries(HELPERS)) {
  if (build === null) continue;
  test(`${name}() keeps the link of a handle`, () => {
    expectLink(build(), "okm_ctx_scope");
  });
}

test("a named expression keeps the link", () => {
  expectLink(h.scope.as("s"), "okm_ctx_scope");
});

test("a typed function call inside a helper keeps its link, and so does a handle it takes", () => {
  for (const using of [
    and([named(ident("body")) as never, { id: 1 }]),
    or([named(ident("body")) as never, { id: 1 }]),
    // The outer printer is the one the expression carries.
    concat(cast(and([named(ident("body")) as never]), "text")),
    concat(caseWhen([[{ body: named(ident("body")) }, "x"]], "y")),
  ]) {
    expectLink(using, "named");
  }
  const both = and([named(coalesce(h.scope, "x") as never) as never]);
  expectLink(both, "named");
  expectLink(both, "okm_ctx_scope");
});

test("the text of a policy that already worked is the same", () => {
  const text = (using: unknown): string => policyOf(using, "public").text;
  const getter = (name: string): string => `(select "public"."okm_ctx_${name}"())`;
  expect(text({ body: h.scope })).toBe(`"body" = ${getter("scope")}`);
  expect(text({ tenantId: tenancy.tenant })).toBe(`"tenantId" = ${getter("tenant")}`);
  expect(text(includes(h.scopes, "a"))).toBe(`'a' = any (${getter("scopes")}::text[])`);
  // The element beside a signed list is spelled by the index printer.
  expect(text(includes(h.scopes, cast(col("id"), "text")))).toBe(
    `cast("id" as text) = any (${getter("scopes")}::text[])`,
  );
  expect(text(includes(setting("app.x", "text[]"), cast(col("id"), "text")))).toStartWith(
    `("id")::text = any (`,
  );
  // A call that no declaration backs stays the text its author wrote.
  expect(text(coalesce(call("auth.uid", t.uuid()), currentUser()))).toBe(
    "coalesce((select auth.uid()), (select current_user))",
  );
});

/** The one view of a signed schema, placed where a config's `namespace` puts it. */
function viewOf(where: unknown, namespace: string) {
  const notes = table("notes", { id: t.integer().primaryKey(), body: t.text() });
  const built = schema({
    tenancy,
    session,
    tables: [notes],
    views: [view("mine", { tables: [notes] }, (q) => q.notes.find({ where: where as never }))],
  });
  sealGenerated(built.catalog);
  const found = placeCatalog(built.catalog, namespace, new Map()).objects.find(
    (object) => object.kind === "view",
  );
  if (found?.kind !== "view") throw new Error("missing view");
  return {
    hash: catalogHash(built.catalog),
    text: found.definition.query.replace(/^.* where /, ""),
    edges: (found.uses ?? []).flatMap(({ target }) =>
      target.kind === "function" && target.namespace.form === "static"
        ? [`${target.namespace.name}.${target.name}`]
        : [],
    ),
  };
}

/** A view body's filter, and what it prints with `$` where the getter call goes. */
const VIEWS: readonly (readonly [string, unknown, string, string])[] = [
  ["a handle", { body: scope }, 't."body" = $', "okm_ctx_scope"],
  ["coalesce()", { body: coalesce(scope, "x") }, `t."body" = coalesce($, 'x')`, "okm_ctx_scope"],
  ["and([...])", and([{ body: scope }]), '(t."body" = $)', "okm_ctx_scope"],
  [
    "includes()",
    includes(h.scopes, col<string>("body")),
    't."body" = any ($::text[])',
    "okm_ctx_scopes",
  ],
  ["tenancy.tenant", { tenantId: tenancy.tenant }, 't."tenantId" = $', "okm_ctx_tenant"],
];

for (const [name, where, text, getter] of VIEWS) {
  test(`a view with ${name} calls the getter in the config's schema and links to it`, () => {
    for (const [namespace, call] of [
      ["public", `(select public.${getter}())`],
      ["app", `(select "app"."${getter}"())`],
    ] as const) {
      const made = viewOf(where, namespace);
      expect(made.text).toBe(text.replace("$", call));
      expect(made.edges).toContain(`${namespace}.${getter}`);
    }
  });
}

test("a view in public keeps the catalog hash it had", () => {
  expect(viewOf({ body: scope }, "public").hash).toBe(
    "33f40a89caaad19214eb4293f0736f64faacef116cb4336d111cb81a8a509174",
  );
});

/** A pool that records each statement, on a server new enough to connect to. */
function recording(seen: string[]): DriverPool {
  const none = { rows: [], count: 0, notices: [] };
  return {
    capabilities: { transactions: "full", stream: false, listen: false, cancel: false },
    execute(text: string) {
      seen.push(text);
      const version = text.includes("server_version_num");
      return Promise.resolve(
        version ? { ...none, rows: [["170000", "PostgreSQL 17", null]] } : none,
      );
    },
    batch(statements: readonly { readonly text: string }[]) {
      seen.push(...statements.map((item) => item.text));
      return Promise.resolve(statements.map(() => none));
    },
    stats: () => ({ size: 0, idle: 0, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  } as unknown as DriverPool;
}

test("a select calls the getter in the schema the client's catalog is in", async () => {
  const notes = table("notes", { id: t.integer().primaryKey() });
  const built = schema({ session, tables: [notes] });
  for (const [searchPath, call] of [
    ["public", "(select public.okm_ctx_scope())"],
    ["app", '(select "app"."okm_ctx_scope"())'],
  ] as const) {
    const seen: string[] = [];
    const db = createClient(built, recording(seen), { searchPath, session } as never);
    // Not a typed `select` yet, so the client is called without its types.
    await (db as any).notes.find({ select: [h.scope.as("p")], limit: 1 });
    expect(seen.join("\n")).toContain(`select (${call})::text from "${searchPath}"."notes"`);
  }
});
