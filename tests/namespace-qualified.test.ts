/**
 * Statements and DDL name their schema, so no search path decides which table is read.
 *
 * Nothing here needs a database: the checks read the text the builders print.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { catalog } from "../src/contracts/catalog/build.js";
import { table as catalogTable } from "../src/contracts/catalog/object.js";
import { policyObject } from "../src/contracts/catalog/policy.js";
import { viewObject } from "../src/contracts/catalog/view.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { external, many, one, schema, t, table } from "../src/dialects/pg/index.js";
import { feedFunctionBody, FEED_CHANGES_REF } from "../src/dialects/pg/watch-feed-ddl.js";
import { createClient } from "../src/runtime/client.js";
import { placeSchema, recordedExternals } from "../src/runtime/place.js";
import { watch } from "../src/runtime/pg/watch.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { externalHomes } from "../src/tooling/migrate/project.js";
import {
  replicationReport,
  type ReplicationReader,
} from "../src/tooling/migrate/replication-check.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function artifactDir(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-place-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const signals = table("oke_signals", { id: t.integer().primaryKey(), label: t.text() });
const reports = table("reports", {
  id: t.integer().primaryKey(),
  signalId: t.integer().references("oke_signals"),
});
const app = schema({ tables: [external(signals), reports] });

test("a model table prints its schema once, built with the model", () => {
  expect(app.model.reports?.ns).toBe("public");
  expect(app.model.reports?.ref).toBe('"public"."reports"');
  expect(app.model.oke_signals?.external).toBe(true);
  expect(app.model.reports?.external).toBeUndefined();
});

test("placeSchema moves a managed table to the catalog namespace and an external to its owner", () => {
  const dir = artifactDir({ externals: '{"oke_signals":"oke"}\n' });
  const placed = placeSchema(app, "billing", dir);
  expect(placed.model.reports?.ref).toBe('"billing"."reports"');
  expect(placed.model.oke_signals?.ref).toBe('"oke"."oke_signals"');
  // The schema value the app made is not touched.
  expect(app.model.reports?.ref).toBe('"public"."reports"');
  expect(app.model.oke_signals?.ref).toBe('"public"."oke_signals"');
});

test("placeSchema returns the schema itself when nothing moves", () => {
  expect(placeSchema(app, "public", artifactDir({}))).toBe(app);
});

test("an external with no recorded schema sits in the catalog namespace", () => {
  const placed = placeSchema(app, "billing", artifactDir({}));
  expect(placed.model.oke_signals?.ref).toBe('"billing"."oke_signals"');
});

test("a malformed externals file is OKM1122", () => {
  const dir = artifactDir({ externals: '["oke"]' });
  try {
    recordedExternals(dir);
    throw new Error("should have thrown");
  } catch (error) {
    expect((error as OkmError).code).toBe("OKM1122");
  }
});

const QUALIFIED_FEED = /okm_(changes|cursors|feed_floor|feed_leases)/g;

/** Every `okm_changes`, `okm_cursors`, `okm_feed_floor`, and `okm_feed_leases` in `text` is `"schema"."name"`. */
function unqualified(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(QUALIFIED_FEED)) {
    const before = text.slice(Math.max(0, match.index - 3), match.index);
    if (before !== '"."') found.push(match[0]);
  }
  return found;
}

test("a feed function body names okm_changes with its schema", () => {
  const body = feedFunctionBody({
    rel: "products",
    channel: "okm_watch_products",
    keys: [{ field: "id", sql: "id", type: "integer" }],
    tenant: undefined,
    push: true,
  });
  expect(body).toContain(FEED_CHANGES_REF);
  expect(unqualified(body)).toEqual([]);
  expect(body.match(/insert into "public"\."okm_changes"/g)?.length).toBe(5);
});

const products = table(
  "products",
  { id: t.integer().primaryKey(), tenantId: t.text() },
  { watch: watch({ feed: { keep: "1d" } }) },
);
const plain = table("plain", { id: t.integer().primaryKey() }, { watch: watch() });
const watched = schema({ casing: "snake", tables: [products, plain] });

function bodies(source: string[]): string[] {
  return source.filter((text) => text.length > 0);
}

test("every okm_* table in a watch or feed function body is schema-qualified", () => {
  const functions = watched.catalog.objects.flatMap((object) =>
    object.kind === "function" ? [object.definition.body] : [],
  );
  expect(functions.length).toBeGreaterThan(1);
  for (const body of bodies(functions)) expect(unqualified(body)).toEqual([]);
  expect(functions.some((body) => body.includes(FEED_CHANGES_REF))).toBe(true);
});

test("the rendered DDL names the schema it creates the feed function in", () => {
  const text = renderCatalog(watched.catalog, "tenant_7").join("\n");
  expect(text).toContain('"tenant_7"."okm_changes"');
  expect(text).not.toContain('"public"."okm_changes"');
  for (const statement of renderCatalog(watched.catalog, "tenant_7")) {
    if (
      statement.startsWith("create or replace function") ||
      statement.startsWith("create function")
    ) {
      expect(unqualified(statement)).toEqual([]);
    }
  }
});

test("placement moves the feed function with the catalog namespace", () => {
  const placed = placeCatalog(watched.catalog, "billing", new Map());
  const feed = placed.objects.filter(
    (object) => object.kind === "function" && object.definition.body.includes("okm_changes"),
  );
  expect(feed.length).toBe(1);
  for (const object of feed) {
    if (object.kind !== "function") continue;
    expect(object.definition.body).toContain('"billing"."okm_changes"');
    expect(object.definition.body).not.toContain('"public"."okm_changes"');
  }
});

test("a schema with no external in another namespace keeps its catalog hash", () => {
  const plainApp = schema({ tables: [reports, signals] });
  // placeCatalog returns the catalog it was given, so the hash cannot move.
  expect(placeCatalog(plainApp.catalog, "public", new Map())).toBe(plainApp.catalog);
  expect(catalogHash(placeCatalog(plainApp.catalog, "public", new Map()))).toBe(
    catalogHash(plainApp.catalog),
  );
  // Golden, taken on the commit before this change: the model gained `ns` and `ref`, and the catalog
  // text did not move.
  expect(catalogHash(plainApp.catalog)).toBe(
    "ae811c19acd9cd0e0612693077ce90fedba0eb02961d897e14551beca592511d",
  );
});

test("a view and a policy over an external table in another schema name that schema", () => {
  const home = { form: "static" as const, name: "public" };
  const provenance = { origin: "file" as const, name: "test" };
  const objects = [
    catalogTable({ namespace: home, name: "oke_signals", owner: "external", provenance }),
    catalogTable({ namespace: home, name: "reports", provenance }),
    viewObject({
      namespace: home,
      name: "recent",
      columns: [{ name: "id", dataType: "integer" }],
      query: 'select t.* from "oke_signals" t join "reports" r on r.id = t.id',
      provenance,
    }),
    policyObject({
      parent: { namespace: home, name: "reports" },
      name: "reports_has",
      command: "select",
      expression: 'exists (select 1 from "oke_signals" where "oke_signals"."id" = "reports"."id")',
      force: true,
      provenance,
    }),
  ];
  const placed = placeCatalog(catalog(objects), "billing", new Map([["oke_signals", "oke"]]));
  const view = placed.objects.find((object) => object.kind === "view");
  const policy = placed.objects.find((object) => object.kind === "policy");
  if (view?.kind !== "view" || policy?.kind !== "policy") throw new Error("missing objects");
  // The outside table is named with its schema. The table in the catalog schema keeps the search path.
  expect(view.definition.query).toBe(
    'select t.* from "oke"."oke_signals" t join "reports" r on r.id = t.id',
  );
  expect(policy.definition.expression).toBe(
    'exists (select 1 from "oke"."oke_signals" where "oke_signals"."id" = "reports"."id")',
  );
  // `okm build` records where the outside table lives, and nothing for the catalog's own tables.
  expect(externalHomes(placed, "billing")).toEqual({ oke_signals: "oke" });
  expect(externalHomes(catalog(objects), "public")).toEqual({});
});

/** A reader that answers each guard query with the rows the test gives. */
function reader(rows: {
  readonly published?: readonly (readonly unknown[])[];
  readonly fed?: readonly (readonly unknown[])[];
  readonly disabled?: readonly (readonly unknown[])[];
}): ReplicationReader {
  return {
    execute: async (text) => {
      if (text.includes("pg_publication_tables")) return { rows: rows.published ?? [] };
      if (text.includes("pg_subscription_rel")) return { rows: rows.fed ?? [] };
      return { rows: rows.disabled ?? [] };
    },
  };
}

test("a publication that includes an okm_* table is OKM1807", async () => {
  let thrown: unknown;
  try {
    await replicationReport(reader({ published: [["everything", "okm_changes"]] }), "public");
  } catch (error) {
    thrown = error;
  }
  expect((thrown as OkmError).code).toBe("OKM1807");
  expect((thrown as OkmError).message).toContain("okm_changes in publication everything");
});

test("a subscription that feeds a table of the schema is a warning", async () => {
  const report = await replicationReport(
    reader({
      fed: [
        ["from_primary", "orders"],
        ["from_primary", "customers"],
      ],
    }),
    "public",
  );
  expect(report.findings.map((item) => [item.severity, item.code, item.place])).toEqual([
    ["warning", "OKM1808", "subscription from_primary"],
  ]);
  expect(report.findings[0]?.reason).toContain("orders, customers");
  expect(report.information).toEqual([]);
});

test("a disabled okm_watch_* trigger is reported", async () => {
  const report = await replicationReport(
    reader({ disabled: [["orders", "okm_watch_insert"]] }),
    "billing",
  );
  expect(report.findings).toEqual([]);
  expect(report.information.length).toBe(1);
  expect(report.information[0]).toContain("okm_watch_insert on orders is disabled");
  expect(report.information[0]).toContain(
    "alter table billing.orders enable trigger okm_watch_insert",
  );
});

test("a schema with nothing replicated reports nothing", async () => {
  const report = await replicationReport(reader({}), "public");
  expect(report).toEqual({ findings: [], information: [] });
});

/** A pool that answers nothing: the statements are read from `.sql()`, and none is sent. */
const quiet = {
  capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
  execute: () => Promise.resolve({ rows: [], count: 0, notices: [] }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
} as DriverPool;

const owned = table(
  "oke_signals",
  { id: t.integer().primaryKey(), label: t.text() },
  { relations: { reports: many("reports", "signalId") } },
);
const filed = table(
  "reports",
  { id: t.integer().primaryKey(), signalId: t.integer().references("oke_signals") },
  { relations: { signal: one("oke_signals", "signalId") } },
);
const billing = schema({ tables: [external(owned), filed] });

test("reads, writes, and includes print the schema of each table", async () => {
  const dir = artifactDir({ namespace: "billing\n", externals: '{"oke_signals":"oke"}\n' });
  const db = createClient(billing, quiet, { ownsPool: false, catalogDir: dir });
  const read = await db.oke_signals.find({ limit: 1 }).sql();
  expect(read.text).toContain('from "oke"."oke_signals"');
  expect(read.text).not.toContain('"public"');
  const included = await db.reports.find({ include: { signal: true }, limit: 1 }).sql();
  expect(included.text).toContain('from "billing"."reports"');
  expect(included.text).toContain('from "oke"."oke_signals"');
  const reverse = await db.oke_signals.find({ include: { reports: { limit: 5 } }, limit: 1 }).sql();
  expect(reverse.text).toContain('from "billing"."reports"');
  const insert = db.oke_signals.insert({ id: 1, label: "x" }).sql();
  const wrote = (await insert).statements.map((item) => item.text).join("\n");
  expect(wrote).toContain('insert into "oke"."oke_signals"');
  const update = (await db.oke_signals.update({ where: { id: 1 }, set: { label: "y" } }).sql())
    .statements;
  expect(update.map((item) => item.text).join("\n")).toContain('update "oke"."oke_signals"');
  const remove = (await db.reports.delete({ where: { id: 1 } }).sql()).statements;
  expect(remove.map((item) => item.text).join("\n")).toContain('delete from "billing"."reports"');
  await db.close();
});

test("a schema in public prints public, and a same-named table elsewhere cannot be read instead", async () => {
  const db = createClient(billing, quiet, { ownsPool: false, catalogDir: artifactDir({}) });
  const read = await db.reports.find({ limit: 1 }).sql();
  expect(read.text).toContain('from "public"."reports"');
  await db.close();
});
