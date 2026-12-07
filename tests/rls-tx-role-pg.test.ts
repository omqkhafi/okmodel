/**
 * `tx()` under a session role and `rlsTenancy`.
 *
 * The role and policy check used to open its own `begin ... commit` on the pool
 * it was given. Inside `tx()` that pool is the connection the caller's
 * transaction holds, so the check's `commit` ended the caller's transaction and
 * the next statement failed. The check now runs on the client's own pool, once,
 * before the transaction reserves a connection. Each case runs on postgres.js,
 * node-postgres, Bun.sql, and PGlite as a role set by `sessionSettings`, with a
 * pool of one connection, so a check that waited for a second connection inside
 * the transaction would hang.
 */

import { expect } from "bun:test";

import { DRIVERS, driverRuns } from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { global, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { OkmError } from "../src/contracts/error.js";
import { openRlsClient, type RlsClient } from "./rls-matrix.js";

const gate = await loadPostgresGate();

const TENANT_A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";
const TENANT_B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22";

const notes = table("notes", { id: t.identity(), title: t.text() });
const countries = table(
  "countries",
  { id: t.identity(), name: t.text() },
  { tenancy: global("shared") },
);
const app = schema({
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes, countries],
});

type Writes = {
  notes: {
    insert(row: { title: string }): Promise<unknown>;
    find(args?: unknown): Promise<readonly { title: string }[]>;
  };
  countries: { insert(row: { name: string }): Promise<unknown> };
  tx<T>(fn: (tx: Writes) => Promise<T>): Promise<T>;
};

/** What a promise rejects with. A promise that resolves is a failure. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Rows the login role sees in a table, which row-level security does not hide from it. */
async function count(opened: RlsClient, name: string): Promise<number> {
  const rows = await opened.admin(`select count(*)::text from ${name}`);
  return Number(rows[0]![0]);
}

for (const driver of DRIVERS) {
  const run = driverTest(gate, driver, driverRuns(driver));

  const open = (max?: number) => openRlsClient(driver, app, max === undefined ? {} : { max });
  const scoped = (opened: RlsClient, key: string): Writes =>
    opened.db.with({}).for({ tenantId: key });

  run(
    `${driver}: tx() writes a global table and a tenant table in one commit`,
    async () => {
      const opened = await open();
      try {
        await scoped(opened, TENANT_A).tx(async (tx) => {
          await tx.countries.insert({ name: "NO" });
          await tx.notes.insert({ title: "mine" });
        });
        expect(await count(opened, "countries")).toBe(1);
        expect(await count(opened, "notes")).toBe(1);
        const mine = await scoped(opened, TENANT_A).notes.find({ limit: 10 });
        const theirs = await scoped(opened, TENANT_B).notes.find({ limit: 10 });
        expect(mine.map((row) => row.title)).toEqual(["mine"]);
        expect(theirs).toEqual([]);
      } finally {
        await opened.close();
      }
    },
    60_000,
  );

  run(
    `${driver}: a throw inside tx() rolls back every write and reaches the caller`,
    async () => {
      const opened = await open();
      try {
        const failure = new Error("stop here");
        const caught = await rejection(
          scoped(opened, TENANT_A).tx(async (tx) => {
            await tx.countries.insert({ name: "NO" });
            await tx.notes.insert({ title: "mine" });
            throw failure;
          }),
        );
        expect(caught).toBe(failure);
        expect(await count(opened, "countries")).toBe(0);
        expect(await count(opened, "notes")).toBe(0);
        // The connection is usable and holds no open transaction.
        await scoped(opened, TENANT_A).notes.insert({ title: "after" });
        expect(await count(opened, "notes")).toBe(1);
      } finally {
        await opened.close();
      }
    },
    60_000,
  );

  run(
    `${driver}: a nested tx() is a savepoint, and a throw in it rolls back only its own writes`,
    async () => {
      const opened = await open();
      try {
        await scoped(opened, TENANT_A).tx(async (tx) => {
          await tx.countries.insert({ name: "NO" });
          await tx.notes.insert({ title: "outer" });
          const inner = new Error("inner");
          const caught = await rejection(
            tx.tx(async (nested) => {
              await nested.notes.insert({ title: "inner" });
              throw inner;
            }),
          );
          expect(caught).toBe(inner);
          await tx.tx(async (nested) => {
            await nested.notes.insert({ title: "kept" });
          });
        });
        const titles = (await scoped(opened, TENANT_A).notes.find({ limit: 10 }))
          .map((row) => row.title)
          .toSorted();
        expect(titles).toEqual(["kept", "outer"]);
        expect(await count(opened, "countries")).toBe(1);
      } finally {
        await opened.close();
      }
    },
    60_000,
  );

  run(
    `${driver}: a change from another tenant while a tx() is open lands on its own and the tx() commits`,
    async () => {
      const opened = await open(2);
      try {
        const inside = scoped(opened, TENANT_A).tx(async (tx) => {
          await tx.countries.insert({ name: "NO" });
          await pause(40);
          await tx.notes.insert({ title: "inside" });
          return "committed";
        });
        await pause(10);
        const outside = scoped(opened, TENANT_B).notes.insert({ title: "outside" });
        const other = scoped(opened, TENANT_B).tx(async (tx) => {
          await tx.countries.insert({ name: "SE" });
          await tx.notes.insert({ title: "other" });
        });
        expect(await inside).toBe("committed");
        await outside;
        await other;
        expect(await count(opened, "countries")).toBe(2);
        const a = await scoped(opened, TENANT_A).notes.find({ limit: 10 });
        const b = await scoped(opened, TENANT_B).notes.find({ limit: 10 });
        expect(a.map((row) => row.title)).toEqual(["inside"]);
        expect(b.map((row) => row.title).toSorted()).toEqual(["other", "outside"]);
      } finally {
        await opened.close();
      }
    },
    60_000,
  );

  run(
    `${driver}: the role and policy check runs once per client across every tx(), tenant, and statement`,
    async () => {
      const opened = await open();
      try {
        expect(opened.checks()).toBe(0);
        await scoped(opened, TENANT_A).tx(async (tx) => {
          await tx.notes.insert({ title: "one" });
          await tx.tx(async (nested) => {
            await nested.notes.insert({ title: "nested" });
          });
        });
        expect(opened.checks()).toBe(1);
        await scoped(opened, TENANT_A).tx(async (tx) => {
          await tx.notes.insert({ title: "two" });
        });
        await scoped(opened, TENANT_B).tx(async (tx) => {
          await tx.countries.insert({ name: "NO" });
          await tx.notes.insert({ title: "three" });
        });
        await scoped(opened, TENANT_A).notes.insert({ title: "four" });
        await scoped(opened, TENANT_A).notes.find({ limit: 10 });
        expect(opened.checks()).toBe(1);
      } finally {
        await opened.close();
      }
    },
    60_000,
  );

  run(
    `${driver}: an unscoped tx() that scopes inside runs on a one-connection pool and checks once`,
    async () => {
      const opened = await open(1);
      try {
        await opened.db.tx(async (tx: Writes & { for(input: { tenantId: string }): Writes }) => {
          await tx.for({ tenantId: TENANT_A }).countries.insert({ name: "NO" });
          await tx.for({ tenantId: TENANT_A }).notes.insert({ title: "mine" });
          await tx.for({ tenantId: TENANT_B }).notes.insert({ title: "theirs" });
        });
        expect(await count(opened, "notes")).toBe(2);
        expect(opened.checks()).toBe(1);
      } finally {
        await opened.close();
      }
    },
    60_000,
  );

  run(
    `${driver}: a role that owns the tenant tables is refused with OKM1707 before the transaction begins`,
    async () => {
      const opened = await openRlsClient(driver, app, { owner: true });
      try {
        const error = await rejection(
          scoped(opened, TENANT_A).tx(async (tx) => {
            await tx.notes.insert({ title: "never" });
          }),
        );
        expect(error).toBeInstanceOf(OkmError);
        expect((error as OkmError).code).toBe("OKM1707");
        expect((error as OkmError).message).toContain(
          "can turn row-level security off or change the policies",
        );
        expect((error as OkmError).message).toContain("FORCE ROW LEVEL SECURITY");
        expect((error as OkmError).fix.summary).not.toContain("okm seed");
        expect(await count(opened, "notes")).toBe(0);
      } finally {
        await opened.close();
      }
    },
    60_000,
  );
}
