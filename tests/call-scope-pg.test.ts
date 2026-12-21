/**
 * A guarded call carries the scope of the client that makes it.
 *
 * Real Postgres. `for()` shows its tenant, `unscoped()` its trimmed reason,
 * and every raw form the `trusted()` reason as well. A child derived after
 * `guarded()` shows its own scope. A guard that refuses sends nothing
 * (`decision:a-guarded-call-carries-its-scope`).
 */

import { expect } from "bun:test";

import { open } from "../src/adapters/pg/postgresjs.js";
import type { Call } from "../src/contracts/calls.js";
import { guarded } from "../src/contracts/calls.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  countOnly,
  fragment,
  ident,
  raw,
  registerRawLock,
  schema,
  t,
  table,
  trusted,
} from "../src/dialects/pg/index.js";
import { rawStatementKey } from "../src/dialects/pg/raw-key.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { listen } from "../src/runtime/pg/listen.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy, compositeTenancy, global } from "../src/runtime/tenancy/index.js";
import { startWireCounter } from "./helpers/wire-counter.js";

const gate = await loadPostgresGate();

const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22";
const ORG = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c31";
const SHOP = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c32";
const SQL = "select 1 as n";

const settings = sessionSettings({
  actor: { name: "app.actor", type: "text" },
});

const columnApp = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [
    table("notes", { id: t.identity(), title: t.text() }),
    table("plans", { id: t.identity(), code: t.text() }, { tenancy: global("plans are shared") }),
  ],
});

const compositeApp = schema({
  casing: "snake",
  tenancy: compositeTenancy({ key: ["orgId", "shopId"], type: "uuid" }),
  tables: [table("shops", { id: t.identity(), name: t.text() })],
});

const integerApp = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "orgId", type: "integer" }),
  tables: [table("tallies", { id: t.identity(), name: t.text() })],
});

class IdRow {
  id = "";
}

type Scope = NonNullable<Call["scope"]>;

postgresTest(
  gate,
  "a guard sees the scope of the client that makes the call",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    registerRawLock({
      version: 1,
      dialect: "postgres",
      catalogHash: "h",
      statements: {
        [rawStatementKey(SQL)]: {
          sql: SQL,
          kind: "read",
          params: [],
          columns: [{ name: "n", pgType: "integer", nullable: false }],
        },
      },
    });
    const seen: Call[] = [];
    const see = (call: Call): void => {
      seen.push(call);
    };
    const last = (): Call => {
      const call = seen.at(-1);
      if (call === undefined) throw new Error("the guard saw no call");
      return call;
    };
    try {
      for (const app of [columnApp, compositeApp, integerApp]) {
        for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
      }
      const db = connect(database.url, { schema: columnApp, session: settings });
      await db.connected;
      const flow = db.use(guarded(see));

      await flow.plans.count();
      expect(last()).toEqual({ kind: "read", method: "count", table: "plans" });
      expect(Object.hasOwn(last(), "scope")).toBe(false);

      await flow.for({ tenantId: A }).notes.count();
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A } });
      expect(Object.isFrozen(last().scope)).toBe(true);
      expect(Object.isFrozen(scopeOf(last()).tenant)).toBe(true);

      await flow.for({ tenantId: B }).notes.count();
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: B } });

      await db.for({ tenantId: A }).use(guarded(see)).notes.count();
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A } });

      await flow.unscoped("  migration  ").notes.count();
      expect(scopeOf(last())).toEqual({ unscoped: "migration" });

      const scoped = flow.for({ tenantId: A });
      await scoped.with({ actor: "ada" }).notes.count();
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A } });

      await scoped.use(guarded(() => undefined)).notes.count();
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A } });

      await scoped.tx(async (tx) => {
        await tx.notes.count();
      });
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A } });

      seen.length = 0;
      await scoped.batch([scoped.notes.insert({ title: "batched" })]);
      expect(seen.map((call) => call.method)).toEqual(["insert", "batch"]);
      const inserted = seen[0];
      if (inserted === undefined) throw new Error("insert was not guarded");
      expect(scopeOf(inserted)).toEqual({ tenant: { tenantId: A } });
      expect(last().method).toBe("batch");
      expect(last().table).toBeUndefined();
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A } });

      const sub = listen(scoped, "okm_scope", () => undefined);
      try {
        expect(last()).toEqual({
          kind: "read",
          method: "watch",
          scope: { tenant: { tenantId: A } },
        });
      } finally {
        await sub.stop();
      }

      const run = raw as unknown as (
        db: object,
        sql: string,
        params: readonly unknown[],
      ) => Promise<unknown>;
      let rootRaw: unknown;
      try {
        await run(flow, SQL, []);
      } catch (error) {
        rootRaw = error;
      }
      expect(rootRaw).toBeInstanceOf(Error);
      expect(last()).toEqual({ kind: "raw", method: "raw" });

      const open = trusted(flow.unscoped("migration"), "backfill");
      await run(open, SQL, []);
      expect(scopeOf(last())).toEqual({ unscoped: "migration", trusted: "backfill" });

      await run(trusted(flow.for({ tenantId: A }), "backfill"), SQL, []);
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A }, trusted: "backfill" });

      // Class raw on a tenant schema is OKM1702 without trusted(), after the guard saw the call.
      let bare: unknown;
      try {
        await raw(
          flow.for({ tenantId: A }).notes,
          IdRow,
          "read",
          fragment`select ${ident("id")} from notes`,
        );
      } catch (error) {
        bare = error;
      }
      expect((bare as { code?: string }).code).toBe("OKM1702");
      expect(last().table).toBe("notes");
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A } });
      expect(Object.hasOwn(scopeOf(last()), "trusted")).toBe(false);

      await raw(
        trusted(flow.for({ tenantId: A }), "backfill").notes,
        IdRow,
        "read",
        fragment`select ${ident("id")} from notes`,
      );
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A }, trusted: "backfill" });

      await raw(
        trusted(flow.for({ tenantId: A }).notes, "handle"),
        countOnly([]),
        "read",
        fragment`select ${ident("id")} from notes`,
      );
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A }, trusted: "handle" });

      await raw(
        flow.unscoped("migration").notes,
        IdRow,
        "read",
        fragment`select ${ident("id")} from notes`,
      );
      expect(scopeOf(last())).toEqual({ unscoped: "migration" });

      const shops = connect(database.url, { schema: compositeApp });
      await shops.connected;
      await shops.use(guarded(see)).for({ orgId: ORG, shopId: SHOP }).shops.count();
      expect(scopeOf(last())).toEqual({ tenant: { orgId: ORG, shopId: SHOP } });
      expect(Object.isFrozen(scopeOf(last()).tenant)).toBe(true);

      const tallies = connect(database.url, { schema: integerApp });
      await tallies.connected;
      await tallies.use(guarded(see)).for({ orgId: 7 }).tallies.count();
      expect(scopeOf(last())).toEqual({ tenant: { orgId: 7 } });

      expect(() => {
        (scopeOf(last()) as { tenant?: unknown }).tenant = { orgId: 8 };
      }).toThrow();

      await db.close();
      await shops.close();
      await tallies.close();
    } finally {
      registerRawLock(undefined);
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "a guard refuses an unscoped call before a statement is sent",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const relay = await startWireCounter(database.url);
    try {
      for (const statement of renderCatalog(columnApp.catalog, "public")) {
        await admin.unsafe(statement);
      }
      const pool = open({ url: relay.url, max: 1 });
      const db = connect(pool, { schema: columnApp });
      await db.connected;
      const allowed = new Set(["migration"]);
      const flow = db.use(
        guarded((call) => {
          const reason = call.scope?.unscoped;
          if (reason !== undefined && !allowed.has(reason)) {
            throw new Error(`unscoped not allowed: ${reason}`);
          }
        }),
      );
      relay.reset();
      expect(await flow.unscoped("migration").notes.count()).toBe(0);
      expect(relay.statements().length).toBeGreaterThan(0);
      relay.reset();
      let refused: unknown;
      try {
        await flow.unscoped("other").notes.count();
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(Error);
      if (refused instanceof Error) expect(refused.message).toBe("unscoped not allowed: other");
      expect(relay.statements()).toEqual([]);
      expect(relay.count().roundTrips).toBe(0);
      await db.close();
    } finally {
      await relay.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "countOnly carries the session scope and trusted, and a refusal sends nothing",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const relay = await startWireCounter(database.url);
    try {
      for (const statement of renderCatalog(columnApp.catalog, "public")) {
        await admin.unsafe(statement);
      }
      const pool = open({ url: relay.url, max: 1 });
      const seen: Call[] = [];
      const db = connect(pool, { schema: columnApp });
      await db.connected;
      const flow = db.use(
        guarded((call) => {
          seen.push(call);
        }),
      );
      const read = fragment`select ${ident("id")} from notes`;
      const last = (): Call => {
        const call = seen.at(-1);
        if (call === undefined) throw new Error("the guard saw no call");
        return call;
      };
      let bare: unknown;
      try {
        await raw(flow.for({ tenantId: A }).notes, countOnly([]), "read", read);
      } catch (caught) {
        bare = caught;
      }
      expect((bare as { code?: string }).code).toBe("OKM1702");
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A } });
      expect(Object.hasOwn(scopeOf(last()), "trusted")).toBe(false);

      expect(await raw(flow.unscoped("migration").notes, countOnly([]), "read", read)).toEqual({
        length: 0,
      });
      expect(scopeOf(last())).toEqual({ unscoped: "migration" });
      expect(Object.hasOwn(scopeOf(last()), "trusted")).toBe(false);

      expect(
        await raw(
          trusted(flow.for({ tenantId: A }), "backfill").notes,
          countOnly([]),
          "read",
          read,
        ),
      ).toEqual({ length: 0 });
      expect(scopeOf(last())).toEqual({ tenant: { tenantId: A }, trusted: "backfill" });

      const refused = db.use(
        guarded(() => {
          throw new Error("no count");
        }),
      );
      relay.reset();
      let error: unknown;
      try {
        await raw(trusted(refused.for({ tenantId: A }), "x").notes, countOnly([]), "read", read);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) expect(error.message).toBe("no count");
      expect(relay.statements()).toEqual([]);
      expect(relay.count().roundTrips).toBe(0);
      await db.close();
    } finally {
      await relay.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

function scopeOf(call: Call): Scope {
  if (call.scope === undefined) throw new Error(`${call.method} carried no scope`);
  return call.scope;
}
