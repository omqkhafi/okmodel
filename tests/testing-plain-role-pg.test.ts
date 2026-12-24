/**
 * `testing()` runs a schema with row security as a role that owns nothing, on postgres.js,
 * node-postgres, and Bun.sql, and `connect()` installs `schema({ session })` by default
 * (decision:testing-runs-a-plain-role-and-applies-the-planner-steps).
 *
 * `REQUIRE_DOCKER=1 bun test tests/testing-plain-role-pg.test.ts`
 */

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { keyRows } from "../src/runtime/session/signed.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { testing } from "../src/tooling/testing/index.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import {
  A,
  calling,
  expectNothingLeft,
  fresh,
  scenario,
  sessionless,
  signed,
  unsigned,
  unsignedSession,
  watched,
} from "./testing-plain-role-fixtures.js";

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const PASSWORD = "plainrole";
const suffix = (): string => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** Runs `run` with a pool opener on an empty database, and drops the database. */
async function inDatabase(
  open: (config: { url: string; max: number }) => DriverPool,
  run: (opener: () => Promise<DriverPool>, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await run(() => Promise.resolve(open({ url: database.url, max: 2 })), database.url);
  } finally {
    await database.close();
  }
}

for (const [driver, open] of [
  ["postgres.js", openPostgres],
  ["node-postgres", openPg],
  ["Bun.sql", openBun],
] as const) {
  for (const [name, built] of [
    ["signed", signed],
    ["unsigned", unsigned as never as typeof signed],
  ] as const) {
    postgresTest(
      gate,
      `${driver}: a ${name} rlsTenancy schema writes, reads, and passes isolation()`,
      () => inDatabase(open, (opener) => scenario(opener, built)),
      120_000,
    );
  }

  postgresTest(
    gate,
    `${driver}: no session, a fn() policy here and in another namespace, and a failed call`,
    () =>
      inDatabase(open, async (opener) => {
        const h = await testing(opener(), { schema: sessionless });
        await h.db.for({ tenantId: A }).notes.insert({ title: "a" });
        expect(await h.db.for({ tenantId: A }).notes.count()).toBe(1);
        await h.close();

        for (const namespace of [undefined, "audit"]) {
          const memos = await testing(opener(), { schema: calling(namespace) });
          await memos.db.memos.insert({ id: 1, title: "short" });
          expect(await memos.db.memos.count()).toBe(1);
          await memos.close();
        }

        for (const failOn of [/^create policy/, /^grant select, insert/]) {
          const real = await opener();
          const { pool, roles } = watched(real, failOn);
          await expect(testing(pool, { schema: fresh("half") })).rejects.toThrow(
            "injected failure",
          );
          await expectNothingLeft(real, roles);
          await real.close();
        }
      }),
    120_000,
  );
}

postgresTest(
  gate,
  "connect() on a signed schema installs its session, and an explicit one wins",
  () =>
    inDatabase(openPostgres, async (opener, url) => {
      const admin = await opener();
      const app = `okm_plain_app_${suffix()}`;
      const plan = planMigration({
        before: schema({ tables: [] }).catalog,
        after: signed.catalog,
        name: "init",
      });
      for (const step of plan.steps) await admin.execute(step.sql);
      for (const sql of sessionKeySql(
        "public",
        keyRows(["plain-role-test-key-0123456789abcdef"]),
      )) {
        await admin.execute(sql);
      }
      await admin.execute(`create role ${app} login password '${PASSWORD}'`);
      try {
        await admin.execute(`grant select, insert on notes to ${app}`);
        await admin.execute(
          `insert into notes (id, "tenantId", title) values (gen_random_uuid(), '${A}', 'a')`,
        );
        const appUrl = new URL(url);
        appUrl.username = app;
        appUrl.password = PASSWORD;
        const db = connect(appUrl.toString(), { schema: signed, max: 1 });
        const rows = await db.for({ tenantId: A }).notes.find({ limit: 10 });
        expect(rows.map((row) => row.title)).toEqual(["a"]);
        await db.close();
        // The unsigned context sets no `okm.ctx`, so the signed policies show nothing.
        const other = connect(appUrl.toString(), {
          schema: signed,
          session: unsignedSession,
          max: 1,
        });
        expect(await other.for({ tenantId: A }).notes.find({ limit: 10 })).toEqual([]);
        await other.close();
      } finally {
        await admin.execute(`drop owned by ${app}`);
        await admin.execute(`drop role ${app}`);
        await admin.close();
      }
    }),
  120_000,
);

postgresTest(
  gate,
  "a role a policy names in `to` is granted to the harness role",
  () =>
    inDatabase(openPostgres, async (opener) => {
      const admin = await opener();
      const reader = `okm_plain_reader_${suffix()}`;
      await admin.execute(`create role ${reader} nologin`);
      try {
        const built = schema({
          tables: [
            table(
              "notes",
              { id: t.integer().primaryKey() },
              { policies: () => ({ readers: { for: "all", to: reader, using: { id: 1 } } }) },
            ),
          ],
        });
        const h = await testing(opener(), { schema: built });
        await h.db.notes.insert({ id: 1 });
        expect(await h.db.notes.count()).toBe(1);
        await h.close();
      } finally {
        await admin.execute(`drop role ${reader}`);
        await admin.close();
      }
    }),
  120_000,
);

postgresTest(
  gate,
  "a login that may not create roles keeps OKM1707 and makes no role",
  () =>
    inDatabase(openPostgres, async (opener, url) => {
      const admin = await opener();
      const login = `okm_plain_login_${suffix()}`;
      await admin.execute(`create role ${login} login password '${PASSWORD}' nocreaterole`);
      try {
        await admin.execute(`grant create, usage on schema public to ${login}`);
        const own = new URL(url);
        own.username = login;
        own.password = PASSWORD;
        const { pool, roles } = watched(openPostgres({ url: own.toString(), max: 1 }));
        const h = await testing(pool, { schema: sessionless });
        await expect(h.db.for({ tenantId: A }).notes.count()).rejects.toMatchObject({
          code: "OKM1707",
        });
        await h.close();
        expect(roles).toEqual([]);
      } finally {
        await admin.execute(`drop owned by ${login}`);
        await admin.execute(`drop role ${login}`);
        await admin.close();
      }
    }),
  120_000,
);
