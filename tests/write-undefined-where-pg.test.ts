/**
 * An `undefined` in a write filter is refused before SQL (OKM1129).
 *
 * Real Postgres. The repro is 1,000 orders, 200 of them Ali's: a filter of
 * `{ id: undefined, customer: "Ali" }` used to update all 200. `find` and `count`
 * still drop that key. `one` and `exists` refuse it, the same way a write does.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  t,
  and,
  gt,
  has,
  inList,
  many,
  not,
  one,
  or,
  schema,
  table,
} from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { LIST, TASK, TENANT_A, tenantApp } from "./archive-schema.js";

const gate = await loadPostgresGate();

const customers = table(
  "customers",
  { id: t.text().primaryKey(), name: t.text() },
  { relations: { orders: many("orders", "customerId") } },
);

const orders = table(
  "orders",
  {
    id: t.text().primaryKey(),
    customer: t.text(),
    customerId: t.text().nullable().references("customers"),
    total: t.integer(),
    sku: t.text().nullable().unique(),
  },
  { relations: { owner: one("customers", "customerId") } },
);

const app = schema({ casing: "snake", tables: [customers, orders] });

async function refusal(run: () => PromiseLike<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the write to be refused");
}

async function seeded<T>(run: (db: ReturnType<typeof open>) => Promise<T>): Promise<T> {
  return withPostgresSchema(async (sql, name) => {
    for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
    const db = open(name);
    try {
      await db.connected;
      await db.customers.insert({ id: "c1", name: "Ali" });
      const rows = [];
      for (let index = 0; index < 1000; index += 1) {
        rows.push({
          id: `o${String(index).padStart(4, "0")}`,
          customer: index % 5 === 0 ? "Ali" : "Bo",
          customerId: index % 5 === 0 ? "c1" : null,
          total: index,
        });
      }
      await db.orders.insert(rows);
      return await run(db);
    } finally {
      await db.close();
    }
  });
}

function open(searchPath: string) {
  return connect(primaryUrl(), { schema: app, searchPath, max: 2 });
}

postgresTest(
  gate,
  "update with { id: undefined, customer } changes no row (200 of 1,000 before)",
  async () => {
    await seeded(async (db) => {
      const error = await refusal(() =>
        db.orders.update({
          where: { id: undefined as never, customer: "Ali" },
          set: { total: -1 },
        }),
      );
      expect(error.code).toBe("OKM1129");
      expect(error.message).toContain("orders");
      expect(error.message).toContain("where.id");
      expect(error.message).toContain("leave id out");
      expect(await db.orders.count({ where: { total: -1 } })).toBe(0);
      // A read keeps "undefined adds no predicate".
      const read = await db.orders.find({
        where: { id: undefined, customer: "Ali" } as never,
        limit: 1000,
      });
      expect(read).toHaveLength(200);
      expect(
        await db.orders.count({
          where: { id: undefined, customer: "Ali" } as never,
        }),
      ).toBe(200);
      const oneHole = await refusal(() =>
        db.orders.one({
          where: { id: "o0000", customer: undefined } as never,
        }),
      );
      expect(oneHole.code).toBe("OKM1129");
      const existsHole = await refusal(() =>
        db.orders.exists({
          where: { id: "o0000", customer: undefined } as never,
        }),
      );
      expect(existsHole.code).toBe("OKM1129");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "every write verb refuses an undefined key and changes no row",
  async () => {
    await seeded(async (db) => {
      const hole = { customer: undefined } as never;
      expect(
        (await refusal(() => db.orders.update({ where: hole, set: { total: -1 } }))).code,
      ).toBe("OKM1129");
      expect((await refusal(() => db.orders.delete({ where: hole }))).code).toBe("OKM1129");
      expect(
        (await refusal(() => db.orders.update([{ where: hole, set: { total: -1 } }]))).code,
      ).toBe("OKM1129");
      expect(
        (await refusal(() => db.orders.update([{ id: undefined, set: { total: -1 } } as never])))
          .code,
      ).toBe("OKM1129");
      expect(await db.orders.count()).toBe(1000);
      expect(await db.orders.count({ where: { total: -1 } })).toBe(0);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a key set to undefined is refused inside and, or, not and operator values",
  async () => {
    await seeded(async (db) => {
      const wheres = [
        and([{ customer: "Ali" }, { id: undefined }]),
        or([{ customer: "Ali" }, { id: undefined }]),
        not({ id: undefined }),
        { total: gt(undefined as never) },
        { id: inList(["o0001", undefined] as never) },
        { customer: "Ali", owner: has({ name: undefined } as never) },
      ];
      for (const where of wheres) {
        const error = await refusal(() => db.orders.delete({ where: where as never }));
        expect(error.code).toBe("OKM1129");
      }
      expect(await db.orders.count()).toBe(1000);
    });
  },
  60_000,
);

postgresTest(
  gate,
  ".all(reason) is still the way to write every row, and a plain filter still works",
  async () => {
    await seeded(async (db) => {
      const hole = { id: undefined } as never;
      const all = await db.orders
        .update({ where: hole, set: { total: -2 } })
        .all("reset the fixture");
      expect(all.count).toBe(1000);
      const one = await db.orders.update({
        where: { id: "o0001" },
        set: { total: 7 },
      });
      expect(one.count).toBe(1);
      const gone = await db.orders.delete({
        where: { customer: "Bo", total: 7 },
      });
      expect(gone.count).toBe(1);
      const empty = await refusal(() => db.orders.delete({ where: {} }));
      expect(empty.code).toBe("OKM1102");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "the key of an upsert is refused when it is undefined",
  async () => {
    await seeded(async (db) => {
      const error = await refusal(() =>
        db.orders.insert(
          { id: "o0001", customer: "Ali", total: 5, sku: undefined },
          { onConflict: { on: "sku", update: ["total"] } },
        ),
      );
      expect(error.code).toBe("OKM1129");
      expect(error.message).toContain("sku");
      const listed = await refusal(() =>
        db.orders.insert(
          [
            { id: "n1", customer: "Ali", total: 5, sku: "a" },
            { id: "n2", customer: "Ali", total: 5, sku: undefined },
          ],
          { onConflict: { on: "sku", update: ["total"] } },
        ),
      );
      expect(listed.code).toBe("OKM1129");
      expect(await db.orders.count()).toBe(1000);
      const kept = await db.orders.insert(
        { id: "n3", customer: "Ali", total: 5, sku: "k" },
        { onConflict: { on: "sku", update: ["total"] } },
      );
      expect(kept.id).toBe("n3");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "archive and restore refuse an undefined key on a plain and a tenant table",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      for (const statement of renderCatalog(tenantApp.catalog, name)) await sql.unsafe(statement);
      const db = connect(primaryUrl(), {
        schema: tenantApp,
        searchPath: name,
        max: 1,
      });
      try {
        await db.connected;
        const scoped = db.for({ tenantId: TENANT_A });
        await scoped.orgs.insert({ id: LIST, name: "Acme" });
        await scoped.tasks.insert({ id: TASK, title: "ship", orgId: LIST });
        const archive = await refusal(() =>
          scoped.orgs.archive({
            where: { id: undefined, name: "Acme" } as never,
          }),
        );
        expect(archive.code).toBe("OKM1129");
        const restore = await refusal(() =>
          scoped.tasks.restore({ where: { title: undefined } as never }),
        );
        expect(restore.code).toBe("OKM1129");
        const update = await refusal(() =>
          scoped.tasks.update({
            where: { id: undefined, title: "ship" } as never,
            set: { title: "x" },
          }),
        );
        expect(update.code).toBe("OKM1129");
        expect(await scoped.orgs.onlyArchived().count()).toBe(0);
        expect(await scoped.tasks.count({ where: { title: "ship" } })).toBe(1);
        const done = await scoped.orgs.archive({ where: { id: LIST } });
        expect(done.count).toBe(1);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);
