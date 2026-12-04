/**
 * What a transaction sends on the wire, and what it leaves behind.
 *
 * A counting relay sits between each driver (postgres.js, node-postgres, Bun.sql) and the primary.
 * It sees the SQL the server is asked to run and how many statements the server finishes
 * (`ReadyForQuery`). A one-statement `tx()` is `BEGIN`, the statement, and one message that holds
 * `COMMIT`, `RESET ALL`, the restore of the startup `search_path`, and `pg_advisory_unlock_all()`.
 * That used to be `COMMIT` and two release messages. A `batch()` still sends `COMMIT` on its own,
 * then one release message.
 *
 * Each case is its own test on each driver:
 *
 * - the wire shape of `tx()` and of a two-statement `batch()`
 * - an error in the first statement rolls back, surfaces the error an autocommit call gets, and
 *   leaves the connection out of a transaction
 * - `set_config(..., true)` and a session role apply before the first statement
 * - an aborted `tx()` leaves no open transaction
 * - a timed-out `tx()` leaves no open transaction
 *
 * The pooler layouts are proven in `tests/pooler-search-path-pg.test.ts`, which the CI `pooler`
 * job runs with `OKM_REQUIRE_POOLER=1`.
 */

import { expect } from "bun:test";
import postgres from "postgres";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { DRIVERS, driverRuns, type DriverName } from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { startCountProxy, type CountProxy } from "../packages/harness/src/proxy.js";
import { isolatedSchemaName } from "../packages/harness/src/schema-name.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { openRlsClient } from "./rls-matrix.js";

const gate = await loadPostgresGate();

const kv = table(
  "kv",
  { namespace: t.text(), key: t.text(), value: t.text() },
  { primaryKey: ["namespace", "key"] },
);
const stamped = table("stamped", { id: t.identity(), title: t.text() });
const app = schema({ casing: "snake", tables: [kv, stamped] });
const settings = sessionSettings({ userId: { name: "app.ns_user", type: "text" } });

const notes = table("notes", { id: t.identity(), title: t.text() });
const tenanted = schema({
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
});
const TENANT_A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";
const TENANT_B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22";

const WHERE = { where: { namespace: "ns", key: "k" } };

type Db = {
  kv: {
    one(options: object): Promise<unknown> & { sql(): Promise<{ text: string }> };
    insert(row: object, options?: object): Promise<unknown>;
  };
  stamped: { insert(row: object): Promise<unknown> };
  with(values: object): Db;
  tx<T>(options: object, body: (tx: Db) => Promise<T>): Promise<T>;
  tx<T>(body: (tx: Db) => Promise<T>): Promise<T>;
  batch(ops: readonly unknown[]): Promise<unknown>;
  connected: Promise<unknown>;
  close(): Promise<void>;
};

type Rig = {
  readonly db: Db;
  readonly proxy: CountProxy;
  readonly admin: postgres.Sql;
  readonly path: string;
  /** The one backend this client holds. */
  backend(): Promise<number>;
  /**
   * Whether `pid` is idle inside a transaction. A backend the driver closed is not.
   * The backend the client holds now is checked as well.
   */
  open(pid: number): Promise<boolean>;
  /** The release message a client with this startup path sends. */
  release(): string;
};

/** A client on `driver`, one connection, behind the counting relay. */
async function withRig(driver: DriverName, body: (rig: Rig) => Promise<void>): Promise<void> {
  const admin = postgres(primaryUrl(), { max: 1, onnotice: () => {} });
  const path = isolatedSchemaName();
  const proxy = await startCountProxy(primaryUrl());
  let pool: DriverPool | undefined;
  let db: Db | undefined;
  try {
    await admin.unsafe(`create schema ${path}`);
    await admin.unsafe(
      `create table ${path}.kv (namespace text not null, key text not null, value text not null, primary key (namespace, key))`,
    );
    await admin.unsafe(
      `create table ${path}.stamped (id bigint generated always as identity primary key, title text not null, actor text default nullif(current_setting('app.ns_user', true), ''))`,
    );
    await admin.unsafe(`insert into ${path}.kv values ('ns', 'k', 'v')`);
    const config = { url: proxy.url, max: 1, searchPath: path };
    const options = { schema: app, session: settings } as never;
    if (driver === "postgres.js") {
      pool = openPostgres(config);
      db = connectPostgres(pool, options) as unknown as Db;
    } else if (driver === "pg") {
      pool = openPg(config);
      db = connectPg(pool, options) as unknown as Db;
    } else {
      pool = openBun(config);
      db = connectBun(pool, options) as unknown as Db;
    }
    await db.connected;
    const held = pool;
    await body({
      db,
      proxy,
      admin,
      path,
      async backend() {
        return Number((await held.execute("select pg_backend_pid()")).rows[0]?.[0]);
      },
      async open(pid) {
        const now = Number((await held.execute("select pg_backend_pid()")).rows[0]?.[0]);
        const rows = await admin`
          select pid from pg_stat_activity
          where pid in (${pid}, ${now}) and state like 'idle in transaction%'`;
        return rows.length > 0;
      },
      release: () =>
        `RESET ALL; SELECT set_config('search_path', '${path}', false); SELECT pg_advisory_unlock_all()`,
    });
  } finally {
    await db?.close().catch(() => undefined);
    await proxy.close();
    await admin.unsafe(`drop schema if exists ${path} cascade`);
    await admin.end({ timeout: 5 });
  }
}

/** What a promise rejects with. A promise that resolves is a failure. */
async function rejection(promise: Promise<unknown>): Promise<OkmError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the promise to reject");
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

for (const driver of DRIVERS.filter((name) => name !== "PGlite")) {
  const run = driverTest(gate, driver, driverRuns(driver));

  run(
    `${driver}: a one-statement tx() is BEGIN, the statement, and one message that commits and releases`,
    async () => {
      await withRig(driver, async (rig) => {
        const text = (await rig.db.kv.one(WHERE).sql()).text;
        await rig.db.tx((tx) => tx.kv.one(WHERE));
        rig.proxy.mark();
        await rig.db.tx((tx) => tx.kv.one(WHERE));
        const wire = rig.proxy.count();
        expect(wire.statements).toEqual(["BEGIN", text, `COMMIT; ${rig.release()}`]);
        expect(wire.syncs).toBe(3);
      });
    },
  );

  run(
    `${driver}: a two-statement batch() is BEGIN, both statements, COMMIT, and one release message`,
    async () => {
      await withRig(driver, async (rig) => {
        const ops = [
          rig.db.kv.insert({ namespace: "ns", key: "a", value: "1" }),
          rig.db.kv.insert({ namespace: "ns", key: "b", value: "2" }),
        ];
        rig.proxy.mark();
        await rig.db.batch(ops);
        const wire = rig.proxy.count();
        expect(wire.statements.length).toBe(5);
        expect(wire.statements[0]).toBe("BEGIN");
        expect(wire.statements[3]).toBe("COMMIT");
        expect(wire.statements[4]).toBe(rig.release());
        expect(wire.syncs).toBe(5);
      });
    },
  );

  run(
    `${driver}: an error in the first statement rolls back, keeps its kind, and leaves no open transaction`,
    async () => {
      await withRig(driver, async (rig) => {
        const pid = await rig.backend();
        const duplicate = { namespace: "ns", key: "k", value: "again" };
        const plain = await rejection(rig.db.kv.insert(duplicate));
        rig.proxy.mark();
        const inside = await rejection(rig.db.tx((tx) => tx.kv.insert(duplicate)));
        const wire = rig.proxy.count();
        expect(inside.code).toBe(plain.code);
        expect(inside.kind).toBe(plain.kind);
        expect(wire.statements[0]).toBe("BEGIN");
        expect(wire.statements.at(-2)).toBe("ROLLBACK");
        expect(wire.statements.at(-1)).toBe(rig.release());
        expect(wire.statements).not.toContain("COMMIT");
        expect(await rig.open(pid)).toBe(false);
        const rows = await rig.admin.unsafe(`select value from ${rig.path}.kv`);
        expect(rows.map((row) => row.value)).toEqual(["v"]);
        expect(await rig.db.kv.one(WHERE)).toEqual({ namespace: "ns", key: "k", value: "v" });
      });
    },
  );

  run(
    `${driver}: set_config(..., true) from with() applies before the first statement of tx()`,
    async () => {
      await withRig(driver, async (rig) => {
        await rig.db.with({ userId: "u-first" }).tx(async (tx) => {
          await tx.stamped.insert({ title: "first" });
        });
        await rig.db.with({ userId: "u-second" }).tx(async (tx) => {
          await tx.stamped.insert({ title: "second" });
        });
        const rows = await rig.admin.unsafe(
          `select title, actor from ${rig.path}.stamped order by id`,
        );
        expect(rows.map((row) => [row.title, row.actor])).toEqual([
          ["first", "u-first"],
          ["second", "u-second"],
        ]);
        // Neither value outlives its unit, so the release did not need to clear it.
        await rig.db.stamped.insert({ title: "outside" });
        const after = await rig.admin.unsafe(
          `select actor from ${rig.path}.stamped where title = 'outside'`,
        );
        expect(after[0]?.actor).toBeNull();
      });
    },
  );

  run(
    `${driver}: rlsTenancy and a session role apply before the first statement of tx()`,
    async () => {
      const opened = await openRlsClient(driver, tenanted);
      try {
        const as = (tenant: string) => opened.db.with({}).for({ tenantId: tenant });
        await as(TENANT_A).tx(async (tx: { notes: { insert(row: object): Promise<unknown> } }) => {
          await tx.notes.insert({ title: "mine" });
        });
        const mine = await as(TENANT_A).tx(
          (tx: { notes: { find(a: object): Promise<unknown[]> } }) => tx.notes.find({ limit: 10 }),
        );
        const theirs = await as(TENANT_B).tx(
          (tx: { notes: { find(a: object): Promise<unknown[]> } }) => tx.notes.find({ limit: 10 }),
        );
        expect(mine).toHaveLength(1);
        expect(theirs).toEqual([]);
        // The login owns the tables and sees every row. The role does not, so the role applied.
        const all = await opened.admin("select count(*)::text from notes");
        expect(all[0]?.[0]).toBe("1");
      } finally {
        await opened.close();
      }
    },
  );

  run(`${driver}: an aborted tx() rolls back and leaves no open transaction`, async () => {
    await withRig(driver, async (rig) => {
      const pid = await rig.backend();
      const controller = new AbortController();
      const caught = await rejection(
        rig.db.tx({ signal: controller.signal }, async (tx) => {
          await tx.kv.insert({ namespace: "ns", key: "aborted", value: "x" });
          controller.abort();
          await pause(300);
        }),
      );
      expect(caught.kind).toBe("cancelled");
      expect(await rig.open(pid)).toBe(false);
      const rows = await rig.admin.unsafe(`select key from ${rig.path}.kv order by key`);
      expect(rows.map((row) => row.key)).toEqual(["k"]);
      expect(await rig.db.kv.one(WHERE)).toEqual({ namespace: "ns", key: "k", value: "v" });
    });
  });

  run(
    `${driver}: a timed-out tx() rolls back (Bun.sql refuses the timeout) and leaves no open transaction`,
    async () => {
      await withRig(driver, async (rig) => {
        const pid = await rig.backend();
        const caught = await rejection(
          rig.db.tx({ timeout: 150 }, async (tx) => {
            await tx.kv.insert({ namespace: "ns", key: "slow", value: "x" });
            await pause(600);
          }),
        );
        // Bun.sql cannot abort a statement, so it refuses a `timeout` before the transaction does any work.
        if (driver === "Bun.sql") expect(caught.code).toBe("OKM1120");
        else expect(caught.kind).toBe("timeout");
        expect(await rig.open(pid)).toBe(false);
        const rows = await rig.admin.unsafe(`select key from ${rig.path}.kv order by key`);
        expect(rows.map((row) => row.key)).toEqual(["k"]);
        expect(await rig.db.kv.one(WHERE)).toEqual({ namespace: "ns", key: "k", value: "v" });
      });
    },
  );
}
