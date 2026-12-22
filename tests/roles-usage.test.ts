/**
 * Namespace USAGE with every object grant, the signed-context getters for a role a policy names, and
 * the inherited-privilege rule. No database.
 */

import { expect, test } from "bun:test";

import { catalogHash, startupHash } from "../src/contracts/catalog/document.js";
import type { Catalog, GrantObject } from "../src/contracts/catalog/types.js";
import "../src/dialects/pg/policy.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { attachRoles, type RolesInput } from "../src/dialects/pg/role/index.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { global, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { schemaAdvice } from "../src/tooling/migrate/schema-rules.js";

const roles: RolesInput = {
  migration: { name: "oke_migrate" },
  app: { name: "oke_app" },
  console: { name: "oke_console", memberOf: ["app"] },
};

function grants(source: Catalog): string[] {
  return source.objects
    .filter((object): object is GrantObject => object.kind === "grant")
    .map((object) => {
      const target = object.identity.object;
      const ns = target.namespace.form === "static" ? target.namespace.name : "?";
      return `${object.identity.role} ${object.identity.privilege} ${target.kind} ${ns}.${target.name}`;
    })
    .sort();
}

test("a role with a table grant in a non-public namespace gets USAGE on that namespace", () => {
  const built = schema({
    tables: [table("runs", { id: t.integer().primaryKey() }), table("ops", { id: t.integer() })],
  });
  const placed = placeCatalog(built.catalog, "oke", new Map(), []);
  const lines = grants(
    attachRoles(placed, roles, undefined, new Map([["ops", { console: ["select"] }]])),
  );
  expect(lines).toContain("oke_console USAGE namespace oke.oke");
  expect(lines).toContain("oke_console SELECT table oke.ops");
  // The app role gets USAGE on a namespace that is not the one `roles apply` grants.
  expect(lines).toContain("oke_app USAGE namespace oke.oke");
  expect(lines.filter((line) => line.includes("USAGE namespace"))).toHaveLength(2);
  const home = grants(
    attachRoles(
      placed,
      roles,
      undefined,
      new Map([["ops", { console: ["select"] }]]),
      undefined,
      "oke",
    ),
  );
  expect(home).not.toContain("oke_app USAGE namespace oke.oke");
  expect(home).toContain("oke_console USAGE namespace oke.oke");
});

test("a role no table grants anything to gets no USAGE, and an empty list adds none", () => {
  const built = schema({
    tables: [table("audit", { id: t.integer().primaryKey() })],
  });
  const lines = grants(
    attachRoles(
      placeCatalog(built.catalog, "oke", new Map(), []),
      roles,
      undefined,
      new Map([["audit", { app: [], console: [] }]]),
    ),
  );
  expect(lines.filter((line) => line.startsWith("oke_console"))).toEqual([]);
});

test("Ask 6: grants { app: [], console: [select] } plans only the console grant and its USAGE", () => {
  const built = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    tables: [
      table(
        "audit",
        { id: t.integer().primaryKey() },
        {
          tenancy: global("engine log"),
          grants: { app: [], console: ["select"] },
        },
      ),
    ],
  });
  const options = new Map([["audit", { app: [], console: ["select"] }]]);
  const lines = grants(
    attachRoles(built.catalog, roles, undefined, options, undefined, "public"),
  ).filter((line) => line.includes("audit") || line.includes("namespace"));
  expect(lines).toEqual([
    "oke_console SELECT table public.audit",
    "oke_console USAGE namespace public.public",
  ]);
});

test("a role named in a policy gets EXECUTE on every signed-context function", () => {
  const session = sessionSettings(
    { principal: { type: "text" } },
    { signed: { keys: ["k".repeat(40)], maxAge: "30s" } },
  );
  const built = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session,
    tables: [
      table(
        "runs",
        { id: t.integer().primaryKey() },
        {
          tenancy: global("x"),
          policies: () => ({ own: { to: "console", using: true } }),
        },
      ),
    ],
  });
  const config: RolesInput = {
    migration: { name: "oke_migrate" },
    app: { name: "oke_app" },
    console: { name: "oke_console" },
  };
  const placed = placeCatalog(built.catalog, "oke", new Map(), []);
  // The policy role is resolved to its SQL name before attachRoles, as the project does.
  const resolved = {
    ...placed,
    objects: placed.objects.map((object) =>
      object.kind === "policy"
        ? {
            ...object,
            definition: { ...object.definition, roles: ["oke_console"] },
          }
        : object,
    ),
  } as Catalog;
  const lines = grants(attachRoles(resolved, config));
  const executes = lines.filter((line) => line.startsWith("oke_console EXECUTE function oke.okm_"));
  expect(executes.length).toBeGreaterThan(1);
  expect(executes.some((line) => line.includes("okm_ctx()"))).toBe(true);
  expect(lines).toContain("oke_console USAGE namespace oke.oke");
});

test("roles and grants leave schema(), catalogHash and startupHash alone", () => {
  const built = schema({
    tables: [table("runs", { id: t.integer().primaryKey() })],
  });
  const before = [catalogHash(built.catalog), startupHash(built.catalog)] as const;
  attachRoles(built.catalog, roles, undefined, new Map([["runs", { console: ["select"] }]]));
  expect([catalogHash(built.catalog), startupHash(built.catalog)]).toEqual([...before]);
  const withGrants = schema({
    tables: [table("runs", { id: t.integer().primaryKey() }, { grants: { console: ["select"] } })],
  });
  expect(catalogHash(withGrants.catalog)).toBe(before[0]);
  expect(startupHash(withGrants.catalog)).toBe(before[1]);
});

const members: RolesInput = {
  migration: { name: "m" },
  app: { name: "a" },
  console: { name: "c", memberOf: ["app"] },
};

function findings(
  grantsOption: Record<string, unknown>,
  config: RolesInput,
  name = "oke_runs",
): string[] {
  const built = schema({
    tables: [table(name, { id: t.integer().primaryKey() }, { grants: grantsOption as never })],
  });
  return schemaAdvice(built, [], {}, config)
    .advice.filter((item) => item.code === "OKM2133")
    .map((item) => item.reason);
}

test("inherited-privilege fires for a member of a role, by key", () => {
  expect(findings({ app: "write", console: [] }, members)).toEqual([
    "console is a member of app and inherits DELETE, INSERT, SELECT, UPDATE on oke_runs; `console: []` does not remove it. Use memberOf { inherit: false }, or drop the key.",
  ]);
  expect(findings({ app: "write", console: ["select"] }, members)[0]).toContain(
    "inherits DELETE, INSERT, UPDATE on oke_runs",
  );
});

test("inherited-privilege reads a member written with options, and a chain", () => {
  const chain: RolesInput = {
    ...members,
    viewer: { name: "v", memberOf: [{ role: "console", set: true }] },
  };
  const out = findings({ app: ["delete"], console: ["select"], viewer: [] }, chain);
  expect(
    out.some((line) => line.startsWith("console is a member of app and inherits DELETE")),
  ).toBe(true);
  expect(out.some((line) => line.startsWith("viewer is a member of app and console"))).toBe(true);
});

test("inherited-privilege counts pg_read_all_data and pg_write_all_data", () => {
  const reader: RolesInput = {
    ...members,
    console: { name: "c", memberOf: ["pg_read_all_data"] },
  };
  expect(findings({ console: [] }, reader)[0]).toContain(
    "member of pg_read_all_data and inherits SELECT",
  );
  expect(findings({ console: ["select"] }, reader)).toEqual([]);
  const writer: RolesInput = {
    ...members,
    console: { name: "c", memberOf: ["pg_write_all_data"] },
  };
  expect(findings({ console: ["select"] }, writer)[0]).toContain("inherits DELETE, INSERT, UPDATE");
});

test("inherited-privilege is silent for inherit: false and for a table that does not name the member", () => {
  const off: RolesInput = {
    ...members,
    console: { name: "c", memberOf: [{ role: "app", inherit: false }] },
  };
  expect(findings({ app: "write", console: [] }, off)).toEqual([]);
  expect(findings({ app: "write" }, members)).toEqual([]);
  const built = schema({
    tables: [table("plain", { id: t.integer().primaryKey() })],
  });
  expect(schemaAdvice(built, [], {}, members).advice.map((item) => item.code)).not.toContain(
    "OKM2133",
  );
});
