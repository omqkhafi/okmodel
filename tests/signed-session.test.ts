/** The signed session without a database: the hash, the signer, the key rules, the policy text. */

import { createHmac, createHash } from "node:crypto";
import { expect, test } from "bun:test";

import { catalogHash, parseCatalog, serializeCatalog } from "../src/contracts/catalog/document.js";
import type { Catalog, FunctionDefinition } from "../src/contracts/catalog/types.js";
import { bareGetterCalls, tenantPolicyExpression } from "../src/contracts/catalog/policy.js";
import { OkmError } from "../src/contracts/error.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { sql as sqlText, t, schema, table } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { hex, hmacWithPads, pads, sha256 } from "../src/runtime/session/sha256.js";
import { createSigner, keyRows } from "../src/runtime/session/signed.js";
import { call, includes } from "../src/dialects/pg/expr/index.js";
import { printIndexText } from "../src/dialects/pg/index-print.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const KEY = "unit-test-signing-key-0123456789abcdef";

test("sha256 and the HMAC pads match node:crypto for every length around a block", () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000]) {
    const data = new Uint8Array(length).map((_, i) => (i * 7 + 3) % 256);
    expect(hex(sha256(data))).toBe(createHash("sha256").update(data).digest("hex"));
  }
  const key = new TextEncoder().encode(KEY);
  const body = new TextEncoder().encode('{"ts":1}');
  expect(hex(hmacWithPads(pads(key), body))).toBe(
    createHmac("sha256", KEY).update(body).digest("hex"),
  );
});

test("a signed context is kid.hex.json, ascii-escaped, empty with nothing to say", () => {
  const signer = createSigner({ keys: [KEY], maxAge: 30_000 }, new Set(["scopes"]));
  expect(signer.sign(undefined, undefined)).toBe("");
  const text = signer.sign(
    { value: "t1" },
    [
      ["name", "é"],
      ["scopes", '["a","b"]'],
    ],
    1000,
  );
  const [kid, sig, ...rest] = text.split(".");
  const body = rest.join(".");
  expect(kid).toBe(signer.kid);
  expect(sig).toBe(createHmac("sha256", KEY).update(body).digest("hex"));
  expect(JSON.parse(body)).toEqual({
    ts: 1000,
    tenant: "t1",
    s: { name: "é", scopes: ["a", "b"] },
  });
  expect(body).toContain("\\u00e9");
  expect(
    JSON.parse(signer.sign({ unscoped: "audit" }, undefined, 5).split(".").slice(2).join(".")),
  ).toEqual({
    ts: 5,
    unscoped: true,
  });
});

test("keys: at least one, at least 32 bytes, one row per distinct id, never the secret", () => {
  for (const bad of [[], ["short"], [42]]) {
    expect(() => keyRows(bad as never)).toThrow(OkmError);
  }
  const rows = keyRows([KEY, KEY, `${KEY}-2`]);
  expect(rows).toHaveLength(2);
  expect(rows[0]?.kid).toBe(createHash("sha256").update(KEY).digest("hex").slice(0, 16));
  expect(JSON.stringify(rows)).not.toContain(KEY);
});

test("a missing key is refused when sessionSettings() runs, before apply can see it", () => {
  for (const key of [undefined, "", 42]) {
    expect(() =>
      sessionSettings({ a: { type: "text" } }, { signed: { keys: [key as never] } }),
    ).toThrow(/signed\.keys\[0\] is missing/);
  }
  expect(() => sessionSettings({ a: { type: "text" } }, { signed: { keys: ["short"] } })).toThrow(
    /shorter than 32 bytes/,
  );
});

test("bareGetterCalls drops the schema and the quotes of a getter call", () => {
  expect(bareGetterCalls('( SELECT "app"."okm_ctx_tenant"() AS okm_ctx_tenant)')).toBe(
    bareGetterCalls("( SELECT okm_ctx_tenant() AS okm_ctx_tenant)"),
  );
});

test("a signed setting takes no name, a plain one needs it, hatches name a declared text setting", () => {
  expect(() =>
    sessionSettings(
      { a: { name: "app.a", type: "text" } } as never,
      {
        signed: { keys: [KEY] },
      } as never,
    ),
  ).toThrow(OkmError);
  expect(() =>
    sessionSettings(
      { n: { type: "int" } } as never,
      {
        signed: { keys: [KEY] },
        hatches: { by: "n", unscoped: ["x"] },
      } as never,
    ),
  ).toThrow(OkmError);
  expect(() =>
    sessionSettings({ a: { type: "text" } }, { signed: { keys: [KEY], maxAge: "0s" } }),
  ).toThrow(OkmError);
});

test("an existing unwrapped policy plans as an alter, not a drop", () => {
  const notes = () => table("notes", { id: t.integer().primaryKey() });
  const now = schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), tables: [notes()] });
  const old = JSON.parse(JSON.stringify(now.catalog)) as typeof now.catalog;
  for (const object of old.objects) {
    if (object.kind === "policy" && object.identity.name.endsWith("_tenant")) {
      const bare = `("tenantId" = (NULLIF(current_setting('app.tenant'::text, true), ''::text))::uuid)`;
      (object.definition as { expression: string; check?: string }).expression = bare;
      (object.definition as { expression: string; check?: string }).check = bare;
    }
  }
  const plan = planMigration({ before: old, after: now.catalog, name: "wrap" });
  const sql = plan.steps.map((step) => step.sql).join("\n");
  expect(sql).toMatch(/alter policy "notes_tenant"/);
  expect(sql).not.toMatch(/drop policy/);
  expect(tenantPolicyExpression("tenantId", "uuid")).toContain("( SELECT ");
  void columnTenancy;
});

test("includes() casts a list call outside the subselect, and needs its array type", () => {
  const { handles } = sessionSettings(
    { scopes: { type: "text[]" }, principal: { type: "text" } },
    { signed: { keys: ["k".repeat(40)], maxAge: "30s" } },
  );
  const print = (value: unknown): string => printIndexText(value, (name) => name);
  expect(print(includes(handles.scopes, "a"))).toBe(
    `'a' = any ((select "public"."okm_ctx_scopes"())::text[])`,
  );
  expect(print(includes(call<readonly string[]>("app.scopes", t.text().array()), "a"))).toBe(
    "'a' = any ((select app.scopes())::text[])",
  );
  let refused: unknown;
  try {
    includes(call<readonly string[]>("app.scopes", t.text()), "a");
  } catch (error) {
    refused = error;
  }
  expect((refused as OkmError).code).toBe("OKM1120");
  expect((refused as OkmError).fix?.summary).toContain('call("app.scopes", t.text().array())');
});

/** Each function of a catalog, by name. */
function functionsOf(built: {
  readonly catalog: Catalog;
}): ReadonlyMap<string, FunctionDefinition> {
  return new Map(
    built.catalog.objects.flatMap((object) =>
      object.kind === "function"
        ? [[object.identity.name, object.definition as FunctionDefinition] as const]
        : [],
    ),
  );
}

function signedSchema() {
  return schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session: sessionSettings({ kind: { type: "text" } }, { signed: { keys: [KEY] } }),
    tables: [table("notes", { id: t.integer().primaryKey() })],
  });
}

test("the signer writes the unscoped flag in the form the getter looks for", () => {
  const signer = createSigner({ keys: [KEY], maxAge: 30_000 }, new Set());
  const flag = '"unscoped":true';
  expect(signer.sign({ unscoped: "audit" }, undefined)).toContain(flag);
  // A value that spells the flag is escaped, so it never reads as one.
  expect(signer.sign({ value: "t1" }, [["kind", flag]])).not.toContain(flag);
  expect(functionsOf(signedSchema()).get("okm_ctx_unscoped")?.body).toContain(`'${flag}'`);
});

test("the verifier and every getter are parallel safe, and none uses an unqualified nullif", () => {
  const functions = functionsOf(signedSchema());
  expect([...functions.keys()].toSorted((a, b) => a.localeCompare(b))).toEqual([
    "okm_ctx",
    "okm_ctx_kind",
    "okm_ctx_tenant",
    "okm_ctx_unscoped",
  ]);
  for (const definition of functions.values()) {
    expect(definition.parallel).toBe("safe");
    expect(definition.body).not.toMatch(/nullif|is (not )?distinct/i);
  }
});

test("parallel is in the catalog JSON, and a function without it keeps its hash", () => {
  const unmarked = [
    fn("double_it", {
      arguments: [{ name: "n", type: t.integer() }],
      returns: t.integer(),
      language: "sql",
      volatility: "immutable",
      body: sqlText`select n * 2`,
    }),
    fn("one", {
      returns: t.integer(),
      language: "plpgsql",
      body: sqlText`begin return 1; end`,
      dependsOn: [],
    }),
  ];
  // The hash 0.12.3 gave this schema.
  expect(catalogHash(schema({ tables: [], functions: unmarked }).catalog)).toBe(
    "9751a497351118c8456c449213a602be7f541152890c86cc0863d4137ac0da9a",
  );
  const marked = signedSchema().catalog;
  const read = parseCatalog(serializeCatalog(marked));
  expect(catalogHash(read)).toBe(catalogHash(marked));
  expect(functionsOf({ catalog: read }).get("okm_ctx")?.parallel).toBe("safe");
});

test("fn() refuses an unknown parallel marking, and any on a procedure", () => {
  const body = sqlText`select 1`;
  expect(() =>
    fn("one", { returns: t.integer(), language: "sql", parallel: "unsafe" as never, body }),
  ).toThrow(/parallel/);
  expect(() =>
    fn("run", { kind: "procedure", language: "sql", parallel: "safe" as never, body }),
  ).toThrow(/Procedure run has no parallel marking/);
});
