/**
 * `tx()` commits and clears the session in one message, and leaves nothing for the next caller.
 *
 * On postgres.js, node-postgres, and Bun.sql, with one connection (`max: 1`) so the next caller is
 * the same backend. A transaction does what raw SQL can do: `set_config(..., false)` (the same
 * effect as `SET`), a session advisory lock, and a session-level `statement_timeout`. After a commit,
 * a rollback, and a commit the server refuses (a deferred foreign key), the next call on that
 * connection must find the defaults, no advisory lock, and the client's own `search_path`.
 *
 * The wire is read through a counting relay. A successful commit is `BEGIN`, the work, and one
 * message that holds `COMMIT` and the clearing statements. A failed commit sends that message too:
 * the server stops at `COMMIT`, so the clearing runs in the release that follows. A rollback is
 * `ROLLBACK` on its own, then the clearing.
 */

import { expect } from "bun:test";
import postgres from "postgres";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { fragment, raw, schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { DRIVERS, driverRuns, type DriverName } from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { startCountProxy, type CountProxy } from "../packages/harness/src/proxy.js";
import { isolatedSchemaName } from "../packages/harness/src/schema-name.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

const child = table("child", { id: t.integer().primaryKey(), parentId: t.integer() });
const app = schema({ casing: "snake", tables: [child] });

class Text {
  value = "";
}

type Db = {
  child: { insert(row: object): Promise<unknown>; one(options: object): Promise<unknown> };
  tx<T>(body: (tx: Db) => Promise<T>): Promise<T>;
  connected: Promise<unknown>;
  close(): Promise<void>;
};

type Rig = {
  readonly db: Db;
  readonly pool: DriverPool;
  readonly proxy: CountProxy;
  readonly path: string;
  /** What the connection holds now, read on that same connection. */
  leftovers(): Promise<{
    readonly leak: string;
    readonly timeout: string;
    readonly locks: number;
    readonly path: string;
    readonly inTransaction: boolean;
  }>;
};

/** What a transaction leaves on the connection when nothing clears it. */
async function dirty(tx: Db): Promise<void> {
  const reach = tx as unknown as { child: object };
  await raw(
    reach.child,
    Text,
    "read",
    fragment`select set_config('app.leak', 'dirty', false) as value`,
  );
  await raw(
    reach.child,
    Text,
    "read",
    fragment`select set_config('statement_timeout', '4242', false) as value`,
  );
  await raw(reach.child, Text, "read", fragment`select pg_advisory_lock(91077)::text as value`);
}

async function withRig(driver: DriverName, body: (rig: Rig) => Promise<void>): Promise<void> {
  const admin = postgres(primaryUrl(), { max: 1, onnotice: () => {} });
  const path = isolatedSchemaName();
  const proxy = await startCountProxy(primaryUrl());
  let pool: DriverPool | undefined;
  let db: Db | undefined;
  try {
    await admin.unsafe(`create schema ${path}`);
    await admin.unsafe(
      `create table ${path}.child (id integer primary key, parent_id integer not null, constraint child_parent foreign key (parent_id) references ${path}.child (id) deferrable initially deferred)`,
    );
    const config = { url: proxy.url, max: 1, searchPath: path };
    if (driver === "postgres.js") {
      pool = openPostgres(config);
      db = connectPostgres(pool, { schema: app }) as unknown as Db;
    } else if (driver === "pg") {
      pool = openPg(config);
      db = connectPg(pool, { schema: app }) as unknown as Db;
    } else {
      pool = openBun(config);
      db = connectBun(pool, { schema: app }) as unknown as Db;
    }
    await db.connected;
    const held = pool;
    await body({
      db,
      pool,
      proxy,
      path,
      async leftovers() {
        const row = (
          await held.execute(
            `select coalesce(current_setting('app.leak', true), '') as leak,
                    current_setting('statement_timeout') as timeout,
                    (select count(*) from pg_locks where locktype = 'advisory' and pid = pg_backend_pid())::int as locks,
                    current_setting('search_path') as path,
                    (select now() <> statement_timestamp()) as in_tx`,
          )
        ).rows[0] as readonly unknown[];
        return {
          leak: String(row[0]),
          timeout: String(row[1]),
          locks: Number(row[2]),
          path: String(row[3]),
          inTransaction: row[4] === "t" || row[4] === true,
        };
      },
    });
  } finally {
    await db?.close().catch(() => undefined);
    await proxy.close();
    await admin.unsafe(`drop schema if exists ${path} cascade`);
    await admin.end({ timeout: 5 });
  }
}

async function rejection(promise: Promise<unknown>): Promise<OkmError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the promise to reject");
}

for (const driver of DRIVERS.filter((name) => name !== "PGlite")) {
  const run = driverTest(gate, driver, driverRuns(driver));
  const clean = (path: string) => ({
    leak: "",
    timeout: "0",
    locks: 0,
    path,
    inTransaction: false,
  });

  run(
    `${driver}: a committed tx() leaves no setting, no advisory lock, and sends one commit message`,
    async () => {
      await withRig(driver, async (rig) => {
        await rig.db.tx(async (tx) => {
          await dirty(tx);
          await tx.child.insert({ id: 1, parentId: 1 });
        });
        rig.proxy.mark();
        await rig.db.tx(async (tx) => {
          await dirty(tx);
          await tx.child.insert({ id: 2, parentId: 2 });
        });
        const wire = rig.proxy.count();
        expect(wire.statements.at(-1)).toBe(
          `COMMIT; RESET ALL; SELECT set_config('search_path', '${rig.path}', false); SELECT pg_advisory_unlock_all()`,
        );
        expect(wire.statements).not.toContain("COMMIT");
        expect(wire.statements.filter((text) => text.startsWith("RESET ALL"))).toEqual([]);
        expect(await rig.leftovers()).toEqual(clean(rig.path));
      });
    },
  );

  run(
    `${driver}: a rolled-back tx() leaves no setting and no advisory lock, and ROLLBACK stays on its own`,
    async () => {
      await withRig(driver, async (rig) => {
        rig.proxy.mark();
        const failure = new Error("stop");
        const caught = await rig.db
          .tx(async (tx) => {
            await dirty(tx);
            throw failure;
          })
          .catch((error: unknown) => error);
        expect(caught).toBe(failure);
        const wire = rig.proxy.count();
        expect(wire.statements).toContain("ROLLBACK");
        expect(wire.statements.some((text) => text.startsWith("COMMIT"))).toBe(false);
        expect(wire.statements.at(-1)).toMatch(/^RESET ALL; .*pg_advisory_unlock_all\(\)$/);
        expect(await rig.leftovers()).toEqual(clean(rig.path));
      });
    },
  );

  run(
    `${driver}: a tx() whose commit fails leaves no setting and no advisory lock, and the clearing still runs`,
    async () => {
      await withRig(driver, async (rig) => {
        rig.proxy.mark();
        const caught = await rejection(
          rig.db.tx(async (tx) => {
            await dirty(tx);
            // The foreign key is deferred, so the server refuses it at COMMIT.
            await tx.child.insert({ id: 7, parentId: 999 });
          }),
        );
        expect(caught.code).not.toBe("OKM1401");
        const wire = rig.proxy.count();
        const at = wire.statements.findIndex((text) => text.startsWith("COMMIT"));
        expect(at).toBeGreaterThan(0);
        // The server stopped at COMMIT, so the clearing is the release that came after it.
        expect(wire.statements.at(-1)).toMatch(/^RESET ALL; .*pg_advisory_unlock_all\(\)$/);
        expect(await rig.leftovers()).toEqual(clean(rig.path));
        const rows = await rig.pool.execute("select count(*)::int from child");
        expect(Number(rows.rows[0]?.[0])).toBe(0);
      });
    },
  );

  run(
    `${driver}: the next tx() on the connection runs normally after each of the three`,
    async () => {
      await withRig(driver, async (rig) => {
        await rig.db.tx(async (tx) => {
          await tx.child.insert({ id: 1, parentId: 1 });
        });
        await rig.db
          .tx(async () => {
            throw new Error("stop");
          })
          .catch(() => undefined);
        await rejection(
          rig.db.tx(async (tx) => {
            await tx.child.insert({ id: 9, parentId: 999 });
          }),
        );
        const seen = await rig.db.tx((tx) => tx.child.one({ where: { id: 1 } }));
        expect(seen).toEqual({ id: 1, parentId: 1 });
        expect(await rig.leftovers()).toEqual(clean(rig.path));
      });
    },
  );
}
