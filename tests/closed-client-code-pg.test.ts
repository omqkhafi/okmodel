/**
 * A call after `close()` is OKM1805 on every driver.
 *
 * Real Postgres. The call was never sent and the database is not down, so the
 * error is `unavailable` (HTTP 503) and never retryable. Before, postgres.js,
 * node-postgres and Bun.sql said `unavailable`, and a topology said OKM1120.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresjs } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl, replicaUrl } from "../packages/harness/src/topology.js";

const notes = table("closed_notes", {
  id: t.text().primaryKey(),
  title: t.text(),
});
const app = schema({ casing: "snake", tables: [notes] });
const gate = await loadPostgresGate();

type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  readonly closed_notes: {
    find(options: { limit: number }): PromiseLike<unknown>;
    insert(row: { id: string; title: string }): PromiseLike<unknown>;
  };
};

const DRIVERS: readonly {
  readonly name: string;
  readonly open: (name: string, http?: object) => Promise<Db>;
}[] = [
  {
    name: "postgres.js",
    open: async (name, http) =>
      connectPostgresjs(primaryUrl(), {
        schema: app,
        searchPath: name,
        max: 1,
        ...(http === undefined ? {} : { http }),
      }) as unknown as Db,
  },
  {
    name: "node-postgres",
    open: async (name, http) =>
      connectPg(primaryUrl(), {
        schema: app,
        searchPath: name,
        max: 1,
        ...(http === undefined ? {} : { http }),
      }) as unknown as Db,
  },
  {
    name: "bun.sql",
    open: async (name, http) =>
      connectBun(primaryUrl(), {
        schema: app,
        searchPath: name,
        max: 1,
        ...(http === undefined ? {} : { http }),
      }) as unknown as Db,
  },
  {
    name: "topology",
    open: async (name) =>
      connectPostgresjs(topology({ primary: primaryUrl(), replicas: [replicaUrl("a")] }), {
        schema: app,
        searchPath: name,
        max: 1,
      }) as unknown as Db,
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

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: a read and a write after close() are OKM1805, unavailable, 503, not retryable`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const db = await driver.open(name);
        await db.connected;
        await db.close();
        for (const run of [
          () => db.closed_notes.find({ limit: 1 }),
          () => db.closed_notes.insert({ id: "a", title: "x" }),
        ]) {
          const error = await failure(run);
          expect(error.code).toBe("OKM1805");
          expect(error.kind).toBe("unavailable");
          expect(error.retryable).toBe(false);
          expect(error.toHttp().status).toBe(503);
          expect(error.message).toContain("The client is closed");
          expect(error.fix.summary).toContain("close()");
        }
        const rows = await sql.unsafe(`select count(*)::int as n from ${name}.closed_notes`);
        expect(rows[0]?.n).toBe(0);
      });
    },
    60_000,
  );
}

postgresTest(
  gate,
  "a status override from connect({ errors }) keeps OKM1805 not retryable",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
      for (const driver of DRIVERS.slice(0, 3)) {
        const db = await driver.open(name, { transient: 504 });
        await db.connected;
        await db.close();
        const error = await failure(() => db.closed_notes.find({ limit: 1 }));
        expect(error.code, driver.name).toBe("OKM1805");
        expect(error.retryable, driver.name).toBe(false);
        // The driver option replaces the status at run time. The type names only the defaults.
        expect<number>(error.toHttp().status, driver.name).toBe(504);
      }
    });
  },
  60_000,
);

for (const driver of DRIVERS.slice(0, 3)) {
  postgresTest(
    gate,
    `${driver.name}: close() before the client ever connected leaves connected and the first call at OKM1805`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        // close() runs in the same tick as connect(), so the startup check has not settled.
        const db = await driver.open(name);
        await db.close();
        for (const run of [
          () => db.connected,
          () => db.closed_notes.find({ limit: 1 }),
          () => db.closed_notes.insert({ id: "a", title: "x" }),
        ]) {
          // `connected` resolves when the check beat the close. When it fails it is the same
          // error a call after close() gets, never the code-less retryable one.
          const outcome = await run().then(
            () => undefined,
            (error: unknown) => error,
          );
          if (outcome === undefined) continue;
          expect(outcome, driver.name).toBeInstanceOf(OkmError);
          const error = outcome as OkmError;
          expect(error.code, driver.name).toBe("OKM1805");
          expect(error.kind, driver.name).toBe("unavailable");
          expect(error.retryable, driver.name).toBe(false);
          expect(error.toHttp().status, driver.name).toBe(503);
        }
        const rows = await sql.unsafe(`select count(*)::int as n from ${name}.closed_notes`);
        expect(rows[0]?.n).toBe(0);
      });
    },
    60_000,
  );
}
