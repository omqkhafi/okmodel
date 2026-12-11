/**
 * A write or a `CALL` whose connection is lost after the statement was sent is OKM1402.
 *
 * Real Postgres behind a TCP relay that passes the statement to the server,
 * lets it commit, and drops the answer and the client socket. Before, that was
 * `unavailable`, retryable, "Retry the call.", and the row had been written. A
 * read, a write that never reached the server, and a write inside `tx()` keep
 * their kinds: nothing in them can have committed on its own. A class-raw write
 * (`raw(handle, Class, "write", fragment)`) is the same single statement: the
 * row is present, the error is OKM1402, and a retry is refused. So is a
 * procedure `run()` outside `tx()`: one `CALL` on the pool.
 *
 * Bun.sql sends a statement again only when the caller declared it a typed
 * read (`replay`). A raw read, a `merge`, and a volatile `select` run once.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import {
  fragment,
  ident,
  raw,
  schema,
  sql as sqlText,
  t,
  table,
} from "../src/dialects/pg/index.js";
import { connect as connectBun, open as openBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresjs } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { startCutProxy } from "../packages/harness/src/proxy.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const orders = table("lost_orders", {
  id: t.text().primaryKey(),
  total: t.integer(),
});

class LostOrder {
  id = "";
  total = 0;
}
const app = schema({ casing: "snake", tables: [orders] });
const gate = await loadPostgresGate();

type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Db) => Promise<R>): Promise<R>;
  readonly lost_orders: {
    insert(row: { id: string; total: number }): PromiseLike<unknown>;
    update(input: { where: { id: string }; set: { total: number } }): PromiseLike<unknown>;
    delete(input: { where: { id: string } }): PromiseLike<unknown>;
    find(options: { limit: number }): PromiseLike<unknown>;
  };
};

const DRIVERS: readonly {
  readonly name: string;
  readonly open: (url: string, searchPath: string) => Db;
}[] = [
  {
    name: "postgres.js",
    open: (url, searchPath) =>
      connectPostgresjs(url, {
        schema: app,
        searchPath,
        max: 1,
      }) as unknown as Db,
  },
  {
    name: "node-postgres",
    open: (url, searchPath) => connectPg(url, { schema: app, searchPath, max: 1 }) as unknown as Db,
  },
  {
    name: "bun.sql",
    open: (url, searchPath) =>
      connectBun(url, { schema: app, searchPath, max: 1 }) as unknown as Db,
  },
];

async function failure(run: () => PromiseLike<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the call to fail");
}

async function count(
  sql: { unsafe(text: string): PromiseLike<unknown> },
  name: string,
  id: string,
) {
  const rows = (await sql.unsafe(
    `select count(*)::int as n from ${name}.lost_orders where id = '${id}'`,
  )) as { n: number }[];
  return rows[0]?.n;
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: an insert, update and delete cut after the server ran them are OKM1402`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const proxy = await startCutProxy(primaryUrl());
        const db = driver.open(proxy.url, name);
        try {
          await db.connected;
          await db.lost_orders.insert({ id: "keep", total: 0 });
          await db.lost_orders.insert({ id: "gone", total: 0 });

          proxy.cutNext("insert into", "INSERT 0");
          const inserted = await failure(() => db.lost_orders.insert({ id: "lost", total: 1 }));
          expect(await count(sql, name, "lost"), "the row was written").toBe(1);
          expect(inserted.code).toBe("OKM1402");
          expect(inserted.kind).toBe("outcome_unknown");
          expect(inserted.retryable).toBe(false);
          expect(inserted.fix.summary).toContain("idempotency key");
          expect(inserted.toHttp().body.code).toBe("OKM1402");

          proxy.cutNext("update ", "UPDATE 1");
          const updated = await failure(() =>
            db.lost_orders.update({ where: { id: "keep" }, set: { total: 9 } }),
          );
          const total = (await sql.unsafe(
            `select total from ${name}.lost_orders where id = 'keep'`,
          )) as { total: number }[];
          expect(total[0]?.total, "the update ran").toBe(9);
          expect(updated.code).toBe("OKM1402");

          proxy.cutNext("delete from", "DELETE 1");
          const deleted = await failure(() => db.lost_orders.delete({ where: { id: "gone" } }));
          expect(await count(sql, name, "gone"), "the row was deleted").toBe(0);
          expect(deleted.code).toBe("OKM1402");
          expect([deleted.kind, deleted.retryable]).toEqual(["outcome_unknown", false]);
        } finally {
          await db.close().catch(() => undefined);
          await proxy.close();
        }
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a read cut mid-statement, a write that never connected, and a write in tx() stay unavailable`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const proxy = await startCutProxy(primaryUrl());
        const url = proxy.url;
        const db = driver.open(url, name);
        try {
          await db.connected;
          await db.lost_orders.insert({ id: "seed", total: 0 });

          proxy.cutNext("lost_orders", "SELECT ");
          // Bun.sql retries a read once on a dropped connection, so its read can succeed.
          const read = await Promise.resolve(db.lost_orders.find({ limit: 1 })).then(
            () => undefined,
            (error: unknown) => error as OkmError,
          );
          if (driver.name === "bun.sql") {
            if (read !== undefined)
              expect([read.code, read.retryable]).toEqual(["unavailable", true]);
          } else {
            expect(read).toBeInstanceOf(OkmError);
            expect([read?.code, read?.kind, read?.retryable]).toEqual([
              "unavailable",
              "unavailable",
              true,
            ]);
          }

          // A write inside tx() is rolled back with its connection, so a retry is safe.
          proxy.cutNext("insert into", "INSERT 0");
          const inside = await failure(() =>
            db.tx(
              (inner) =>
                inner.lost_orders.insert({
                  id: "in-tx",
                  total: 2,
                }) as Promise<unknown>,
            ),
          );
          expect(inside.kind).toBe("unavailable");
          expect(inside.retryable).toBe(true);
          expect(await count(sql, name, "in-tx")).toBe(0);
        } finally {
          await db.close().catch(() => undefined);
        }

        // Nothing listens any more: the statement never left this process.
        await proxy.close();
        const refused = driver.open(url, name);
        const never = await failure(async () => {
          await refused.connected;
          return refused.lost_orders.insert({ id: "never", total: 3 });
        });
        expect(never.code).not.toBe("OKM1402");
        expect(never.kind).toBe("unavailable");
        expect(never.retryable).toBe(true);
        await refused.close().catch(() => undefined);
        expect(await count(sql, name, "never")).toBe(0);
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a class-raw write cut after the server ran it is OKM1402`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const proxy = await startCutProxy(primaryUrl());
        const url = proxy.url;
        const db = driver.open(url, name);
        const insert = (handle: object, id: string, total: number) =>
          raw(
            handle,
            LostOrder,
            "write",
            fragment`insert into lost_orders (${ident("id")}, ${ident("total")}) values (${id}, ${total}) returning ${ident("id")}, ${ident("total")}`,
          );
        try {
          await db.connected;

          const placed = await insert(db.lost_orders, "raw-ok", 4);
          expect(placed, "a delivered reply resolves").toEqual([
            expect.objectContaining({ id: "raw-ok", total: 4 }),
          ]);
          expect(placed[0]).toBeInstanceOf(LostOrder);
          expect(await count(sql, name, "raw-ok")).toBe(1);

          proxy.cutNext("insert into", "INSERT 0");
          const lost = await failure(() => insert(db.lost_orders, "raw-lost", 1));
          expect(await count(sql, name, "raw-lost"), "the row was written").toBe(1);
          expect(lost.code).toBe("OKM1402");
          expect(lost.kind).toBe("outcome_unknown");
          expect(lost.retryable).toBe(false);
          expect(lost.fix.summary).toContain("idempotency key");

          proxy.cutNext("from lost_orders", "SELECT ");
          const read = await raw(
            db.lost_orders,
            LostOrder,
            "read",
            fragment`select ${ident("id")}, ${ident("total")} from lost_orders where ${ident("id")} = ${"raw-ok"}`,
          ).then(
            () => undefined,
            (error: unknown) => error as OkmError,
          );
          // A raw read is not replayed on any driver, Bun.sql included.
          expect(read).toBeInstanceOf(OkmError);
          expect([read?.code, read?.kind, read?.retryable]).toEqual([
            "unavailable",
            "unavailable",
            true,
          ]);

          proxy.cutNext("insert into", "INSERT 0");
          const inside = await failure(() =>
            db.tx((inner) => insert(inner.lost_orders, "raw-tx", 2)),
          );
          expect(inside.code).not.toBe("OKM1402");
          expect([inside.kind, inside.retryable]).toEqual(["unavailable", true]);
          expect(await count(sql, name, "raw-tx")).toBe(0);
        } finally {
          await db.close().catch(() => undefined);
        }

        await proxy.close();
        const refused = driver.open(url, name);
        const never = await failure(async () => {
          await refused.connected;
          return insert(refused.lost_orders, "raw-never", 3);
        });
        expect(never.code).not.toBe("OKM1402");
        expect([never.kind, never.retryable]).toEqual(["unavailable", true]);
        await refused.close().catch(() => undefined);
        expect(await count(sql, name, "raw-never")).toBe(0);
      });
    },
    60_000,
  );
}

type Runnable = {
  run(db: unknown, args: Record<string, unknown>): PromiseLike<unknown>;
};

/** Rows of `lost_calls` for one note: how many times the statement ran. */
async function ran(
  sql: { unsafe(text: string): PromiseLike<unknown> },
  name: string,
  note: string,
) {
  const rows = (await sql.unsafe(
    `select count(*)::int as n from ${name}.lost_calls where note = '${note}'`,
  )) as { n: number }[];
  return rows[0]?.n;
}

/** A table with an identity key, two procedures that insert one row, and a volatile function. */
async function callsSchema(
  sql: { unsafe(text: string): PromiseLike<unknown> },
  name: string,
): Promise<{ readonly plain: Runnable; readonly withOut: Runnable }> {
  for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
  await sql.unsafe(
    `create table ${name}.lost_calls (id int generated always as identity primary key, note text not null)`,
  );
  await sql.unsafe(
    `create procedure ${name}.add_call(note text) language plpgsql as $$ #variable_conflict use_variable\n begin insert into ${name}.lost_calls (note) values (note); end $$`,
  );
  await sql.unsafe(
    `create procedure ${name}.add_call_out(note text, out made int) language plpgsql as $$ #variable_conflict use_variable\n begin insert into ${name}.lost_calls (note) values (note) returning id into made; end $$`,
  );
  await sql.unsafe(
    `create function ${name}.touch() returns int language sql volatile as $$ insert into ${name}.lost_calls (note) values ('select') returning id $$`,
  );
  const body = sqlText`begin null; end`;
  const plain = fn("add_call", {
    kind: "procedure",
    namespace: name,
    arguments: [{ name: "note", type: t.text() }],
    language: "plpgsql",
    dependsOn: [],
    body,
  }) as unknown as Runnable;
  const withOut = fn("add_call_out", {
    kind: "procedure",
    namespace: name,
    arguments: [
      { name: "note", type: t.text() },
      { name: "made", type: t.integer(), mode: "out" },
    ],
    language: "plpgsql",
    dependsOn: [],
    body,
  }) as unknown as Runnable;
  return { plain, withOut };
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: a procedure run() cut after the server ran it is OKM1402 and ran once`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        const { plain, withOut } = await callsSchema(sql, name);
        const proxy = await startCutProxy(primaryUrl());
        const url = proxy.url;
        const db = driver.open(url, name);
        try {
          await db.connected;
          await plain.run(db, { note: "ok" });
          expect(await ran(sql, name, "ok"), "a delivered reply resolves").toBe(1);

          for (const [label, proc, note] of [
            ["no OUT", plain, "lost"],
            ["OUT", withOut, "lost-out"],
          ] as const) {
            proxy.cutNext("call ", "CALL");
            const lost = await failure(() => proc.run(db, { note }));
            expect(await ran(sql, name, note), `${label}: the procedure ran exactly once`).toBe(1);
            expect(lost.code).toBe("OKM1402");
            expect(lost.kind).toBe("outcome_unknown");
            expect(lost.retryable).toBe(false);
            expect(lost.fix.summary).toContain("idempotency key");
          }

          // Inside tx() the rollback settles it: a retry is safe.
          proxy.cutNext("call ", "CALL");
          const inside = await failure(() =>
            db.tx((inner) => plain.run(inner, { note: "in-tx" }) as Promise<unknown>),
          );
          expect(inside.code).not.toBe("OKM1402");
          expect([inside.kind, inside.retryable]).toEqual(["unavailable", true]);
          expect(await ran(sql, name, "in-tx")).toBe(0);
        } finally {
          await db.close().catch(() => undefined);
        }

        // Nothing listens any more: the CALL never left this process.
        await proxy.close();
        const refused = driver.open(url, name);
        const never = await failure(async () => {
          await refused.connected;
          return plain.run(refused, { note: "never" });
        });
        expect(never.code).not.toBe("OKM1402");
        expect([never.kind, never.retryable]).toEqual(["unavailable", true]);
        await refused.close().catch(() => undefined);
        expect(await ran(sql, name, "never")).toBe(0);
      });
    },
    60_000,
  );
}

const bun = DRIVERS.find((driver) => driver.name === "bun.sql");

if (bun !== undefined) {
  postgresTest(
    gate,
    "bun.sql: only a typed read is sent again; a raw volatile select runs once",
    async () => {
      await withPostgresSchema(async (sql, name) => {
        await callsSchema(sql, name);
        const proxy = await startCutProxy(primaryUrl());
        const db = bun.open(proxy.url, name);
        try {
          await db.connected;
          await db.lost_orders.insert({ id: "seed", total: 0 });

          // A raw read is not a typed read: it is not sent again, and it is retryable.
          proxy.cutNext("touch()", "SELECT ");
          const volatile = await failure(() =>
            raw(
              db.lost_orders,
              LostOrder,
              "read",
              fragment`select touch()::text as id, 0 as total`,
            ),
          );
          expect(await ran(sql, name, "select"), "the function ran once, not twice").toBe(1);
          expect([volatile.code, volatile.kind, volatile.retryable]).toEqual([
            "unavailable",
            "unavailable",
            true,
          ]);

          // A typed read is declared replayable: the cut reply is sent again and it succeeds.
          proxy.cutNext("lost_orders", "SELECT ");
          const rows = await db.lost_orders.find({ limit: 1 });
          expect(rows).toEqual([expect.objectContaining({ id: "seed" })]);
        } finally {
          await db.close().catch(() => undefined);
          await proxy.close();
        }
      });
    },
    60_000,
  );
}

if (bun !== undefined) {
  postgresTest(
    gate,
    "bun.sql: the adapter sends a statement again only when the caller sets replay",
    async () => {
      await withPostgresSchema(async (sql, name) => {
        await callsSchema(sql, name);
        const proxy = await startCutProxy(primaryUrl());
        const pool = openBun({ url: proxy.url, max: 1 });
        // `on false` never matches, so every execution of the merge inserts one row.
        const merge = `merge into ${name}.lost_calls c using (values ($1::text)) v(note) on false when not matched then insert (note) values (v.note)`;
        try {
          proxy.cutNext("merge into", "MERGE");
          const once = await pool.execute(merge, ["no-replay"]).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(once, "the lost reply is an error").toBeInstanceOf(Error);
          expect(await ran(sql, name, "no-replay"), "absent, the merge is sent once").toBe(1);

          proxy.cutNext("merge into", "MERGE");
          await pool.execute(merge, ["replay"], { replay: true }).catch(() => undefined);
          const sent = await ran(sql, name, "replay");
          expect(sent, "replay: true allows one more send, never two").toBeGreaterThanOrEqual(1);
          expect(sent).toBeLessThanOrEqual(2);
        } finally {
          await pool.close().catch(() => undefined);
          await proxy.close();
        }
      });
    },
    60_000,
  );
}
