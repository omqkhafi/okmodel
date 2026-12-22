/**
 * A named watch on PGlite: one connection, and the lease is a row
 * (decision:feed-lease-is-a-fenced-row).
 */

import { expect, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { one, schema, table, t } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/pglite.js";
import { From, watch } from "../src/runtime/pg/watch.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { via } from "../src/runtime/tenancy/via.js";

const products = table(
  "products",
  { id: t.integer().primaryKey(), name: t.text() },
  { watch: watch({ notify: false, feed: { keep: "1d" } }) },
);
const audit = table("audit", { id: t.identity(), note: t.text() });
const app = schema({ casing: "snake", tables: [products, audit] });

test("a named watch on PGlite delivers insert, update, and delete, and resumes after stop()", async () => {
  const pool = await open();
  for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
  const db = await connect(pool, { schema: app });
  try {
    const index = new Map<number, string>();
    const start = () =>
      db.products.watch(
        "search",
        { from: From.start, maxLag: "30s" },
        {
          upsert: (row) => void index.set(row.id, row.name),
          delete: (key) => void index.delete(key.id as number),
        },
      );
    const first = start();
    // The first `run()` is the pass that started with the subscription.
    await first.run();
    await db.products.insert({ id: 1, name: "Lamp" });
    await db.products.insert({ id: 2, name: "Desk" });
    await first.run();
    expect([...index]).toEqual([
      [1, "Lamp"],
      [2, "Desk"],
    ]);
    await db.products.update({ where: { id: 1 }, set: { name: "Light" } });
    await db.products.delete({ where: { id: 2 } });
    await first.run();
    expect([...index]).toEqual([[1, "Light"]]);
    await first.stop();
    expect((await pool.execute("select 1 from okm_feed_leases")).rows).toEqual([]);

    await db.products.insert({ id: 3, name: "Chair" });
    const second = start();
    await second.run();
    await second.run();
    expect([...index]).toEqual([
      [1, "Light"],
      [3, "Chair"],
    ]);
    await second.stop();
  } finally {
    await db.close();
    await pool.close();
  }
}, 60_000);

test("transaction: true runs on PGlite, and stop() inside the handler releases after the batch", async () => {
  const pool = await open();
  for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
  const db = await connect(pool, { schema: app });
  try {
    await db.products.insert({ id: 1, name: "Lamp" });
    let calls = 0;
    const sub = db.products.watch(
      "audit",
      { from: From.start, maxLag: "30s", transaction: true },
      async (changes, { tx }) => {
        calls += 1;
        await tx.audit.insert({ note: String(changes.length) });
        await sub.stop();
      },
    );
    await sub.run();
    await sub.stop();
    expect(calls).toBe(1);
    expect((await db.audit.find({ limit: 10 })).map((row) => row.note)).toEqual(["1"]);
    const left = await pool.execute(
      `select (select count(*) from okm_feed_leases)::text,
         (select seq::text from okm_cursors where name = 'audit')`,
    );
    expect(left.rows[0]).toEqual(["0", "1"]);
  } finally {
    await db.close();
    await pool.close();
  }
}, 60_000);

test("on PGlite a cascade through a via() path keeps each child's tenant, and an idle pass writes nothing", async () => {
  const cascade = { onDelete: "cascade" } as const;
  const tenanted = schema({
    casing: "snake",
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    tables: [
      table("organizations", { id: t.integer().primaryKey() }),
      table(
        "tasks",
        {
          id: t.integer().primaryKey(),
          organizationId: t.integer().references("organizations", cascade),
        },
        {
          tenancy: via("organization"),
          relations: { organization: one("organizations", "organizationId") },
          watch: watch({ notify: false, feed: { keep: "1d" } }),
        },
      ),
    ],
  });
  const pool = await open();
  for (const statement of renderCatalog(tenanted.catalog, "public")) await pool.execute(statement);
  const db = await connect(pool, { schema: tenanted });
  try {
    const seen: string[] = [];
    const sub = db
      .for({ tenantId: "acme" })
      .tasks.watch("idx", { from: From.start, maxLag: "30s" }, (changes) => {
        for (const change of changes) {
          seen.push(`${change.op}:${String(change.key.id)}:${String(change.tenant?.tenantId)}`);
        }
      });
    await sub.run();
    await db.for({ tenantId: "acme" }).organizations.insert({ id: 1 });
    await db.for({ tenantId: "beta" }).organizations.insert({ id: 2 });
    await db.for({ tenantId: "acme" }).tasks.insert({ id: 10, organizationId: 1 });
    await db.for({ tenantId: "beta" }).tasks.insert({ id: 20, organizationId: 2 });
    await pool.execute("delete from organizations");
    await sub.run();
    expect(seen).toEqual(["insert:10:acme", "delete:10:acme"]);
    const row = async () =>
      (await pool.execute("select xmin::text from okm_feed_leases")).rows[0]?.[0];
    const held = await row();
    await sub.run();
    expect(await row()).toBe(held);
    await sub.stop();
  } finally {
    await db.close();
    await pool.close();
  }
}, 60_000);
