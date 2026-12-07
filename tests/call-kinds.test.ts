/**
 * `callKinds` names every method a client can have, so a method added later
 * cannot slip past a guard unclassified.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import { callKinds, guarded, type CallGuard, type CallKind } from "../src/contracts/calls.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { READS, type GuardState } from "../src/contracts/guard.js";
import { connect } from "../src/runtime/pg/pglite.js";
import { app, TENANT_A, tenantApp } from "./call-guard-schema.js";

/** Members that hand back another client or handle. They are not calls. */
const HANDS_BACK = new Set([
  "withArchived",
  "onlyArchived",
  "called",
  "table",
  "tx",
  "for",
  "unscoped",
  "with",
  "guarded",
  "use",
]);

/** Members that run no statement. `statements` reads the pool's own counters. */
const SILENT = new Set(["close", "afterCommit", "statements"]);

type Bag = Record<string, unknown>;

/** Wraps `api` the way a client derived with `db.use(guarded(guard))` wraps a table handle. */
function guardTable(
  api: Record<string, unknown>,
  table: string,
  guard: CallGuard,
  presets: object | undefined,
  refuse: (error: unknown) => unknown,
): void {
  const state = (guarded(guard).use({}) as { readonly guard: GuardState }).guard;
  state.wrapTable(api, table, state, presets, refuse);
}

const handles: { readonly label: string; readonly bag: Bag }[] = [];
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
  const pool = await open();
  for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
  const db = (await connect(pool, { schema: app })) as unknown as Bag & {
    tx: (fn: (t: Bag) => Promise<void>) => Promise<void>;
  };
  closers.push(() => (db as unknown as { close(): Promise<void> }).close());
  handles.push({ label: "client", bag: db });
  for (const name of ["nodes", "cards", "notes"]) {
    handles.push({ label: `table ${name}`, bag: db[name] as Bag });
  }
  for (const [name, view] of Object.entries(db.views as Bag)) {
    handles.push({ label: `view ${name}`, bag: view as Bag });
  }
  await db.tx((t) => {
    handles.push({ label: "tx client", bag: t });
    handles.push({ label: "tx table", bag: t.nodes as Bag });
    return Promise.resolve();
  });
  const tenantPool = await open();
  for (const statement of renderCatalog(tenantApp.catalog, "public")) {
    await tenantPool.execute(statement);
  }
  const tenant = (await connect(tenantPool, { schema: tenantApp })) as unknown as Bag & {
    for: (input: object) => Bag;
  };
  closers.push(() => (tenant as unknown as { close(): Promise<void> }).close());
  handles.push({ label: "tenant client", bag: tenant });
  handles.push({ label: "scoped client", bag: tenant.for({ tenantId: TENANT_A }) });
});

afterAll(async () => {
  for (const close of closers) await close();
});

test("every method on a client, a table, a view, and a transaction is classified or hands back a handle", () => {
  const unclassified: string[] = [];
  for (const { label, bag } of handles) {
    for (const key of Object.keys(bag)) {
      if (typeof bag[key] !== "function") continue;
      if (key in callKinds || HANDS_BACK.has(key) || SILENT.has(key)) continue;
      unclassified.push(`${label}: ${key}`);
    }
  }
  expect(unclassified).toEqual([]);
});

test("every classified name is a kind a guard can read", () => {
  const kinds = new Set<CallKind>(["read", "write", "raw"]);
  for (const kind of Object.values(callKinds)) expect(kinds.has(kind)).toBe(true);
});

test("the names the brief calls out", () => {
  expect(callKinds.archive).toBe("write");
  expect(callKinds.find).toBe("read");
  expect(callKinds.raw).toBe("raw");
});

test("a method callKinds does not name is a write, so a read-only guard stays closed", () => {
  const seen: string[] = [];
  const api: Record<string, unknown> = { softDelete: () => "ran", find: () => "found" };
  guardTable(
    api,
    "things",
    (call) => void seen.push(`${call.kind} ${call.method}`),
    undefined,
    () => "refused",
  );
  expect((api.softDelete as () => string)()).toBe("ran");
  expect((api.find as () => string)()).toBe("found");
  expect(seen).toEqual(["write softDelete", "read find"]);
});

test("a preset name is not a call, even when callKinds would call it a write", () => {
  const seen: string[] = [];
  const api: Record<string, unknown> = { update: () => "ran" };
  guardTable(
    api,
    "things",
    (call) => void seen.push(call.method),
    { update: () => undefined },
    () => "refused",
  );
  expect((api.update as () => string)()).toBe("ran");
  expect(seen).toEqual([]);
});

test("the runtime's own read list and the kind it reports agree with callKinds for every key", () => {
  const names = READS.trim().split(" ");
  for (const [method, kind] of Object.entries(callKinds)) {
    expect(names.includes(method)).toBe(kind === "read");
    let seen: CallKind | undefined;
    const api: Record<string, unknown> = { [method]: () => undefined };
    guardTable(
      api,
      "nodes",
      (call) => {
        seen = call.kind;
      },
      undefined,
      () => undefined,
    );
    (api[method] as () => unknown)();
    expect(seen).toBe(kind);
  }
  for (const name of names) expect(callKinds).toHaveProperty(name, "read");
});
