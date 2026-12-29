/**
 * `unscoped: false` on real Postgres, under `columnTenancy()` and `compositeTenancy()`.
 *
 * One table of cases runs under both, so a rule that only one tenancy holds fails for the
 * other. `payments` is closed. `accounts` is open and reaches it through a relation.
 */

import { expect } from "bun:test";

import { open } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { every, has, many, none, one, schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import {
  columnTenancy,
  compositeTenancy,
  type ColumnTenancy,
} from "../src/runtime/tenancy/index.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();
const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c51";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c52";
const PASSWORD = "closed";

const session = sessionSettings({});

function build(tenancy: ColumnTenancy) {
  return schema({
    tenancy,
    session,
    tables: [
      table(
        "accounts",
        { id: t.integer().primaryKey(), name: t.text() },
        { relations: { payments: many("payments", "accountId") } },
      ),
      table(
        "payments",
        {
          id: t.integer().primaryKey(),
          accountId: t.integer().references("accounts"),
          amount: t.integer(),
        },
        { unscoped: false, relations: { account: one("accounts", "accountId") } },
      ),
    ],
  });
}

const tenancies = [
  {
    name: "column",
    built: () => build(columnTenancy({ key: "tenantId", type: "uuid" })),
    one: { tenantId: A },
    keys: `"tenantId"`,
    values: (tenant: string) => `'${tenant}'`,
  },
  {
    name: "composite",
    built: () => build(compositeTenancy({ key: ["organizationId", "workspaceId"], type: "uuid" })),
    one: { organizationId: A, workspaceId: A },
    keys: `"organizationId", "workspaceId"`,
    values: (tenant: string) => `'${tenant}', '${tenant}'`,
  },
];

type Call = [name: string, run: (db: any) => unknown];

/** Every call that reaches the closed table. Each is OKM1703 on `unscoped()`. */
const refused: readonly Call[] = [
  ["find", (db) => db.payments.find({ limit: 5 })],
  ["one", (db) => db.payments.one({ where: { id: 1 } })],
  ["count", (db) => db.payments.count()],
  ["aggregate", (db) => db.payments.aggregate({ count: true })],
  ["page", (db) => db.payments.page({ orderBy: { id: "asc" }, limit: 5 })],
  ["update", (db) => db.payments.update({ where: { id: 1 }, set: { amount: 0 } })],
  ["delete", (db) => db.payments.delete({ where: { id: 1 } })],
  ["include", (db) => db.accounts.find({ include: { payments: { limit: 5 } }, limit: 5 })],
  ["relation filter", (db) => db.accounts.find({ where: { payments: has({ id: 1 }) }, limit: 5 })],
  [
    "count through every()",
    (db) => db.accounts.count({ where: { payments: every({ amount: 10 }) } }),
  ],
  [
    "update through a relation filter",
    (db) => db.accounts.update({ where: { payments: has({ id: 1 }) }, set: { name: "x" } }),
  ],
  [
    "delete through a relation filter",
    (db) => db.accounts.delete({ where: { payments: none({ id: 1 }) } }),
  ],
  ["batch", (db) => db.batch([db.payments.update({ where: { id: 1 }, set: { amount: 0 } })])],
  ["tx", (db) => db.tx((tx: any) => tx.payments.update({ where: { id: 1 }, set: { amount: 0 } }))],
];

/** An insert has no tenant to store on `unscoped()`, which is refused first, closed or not. */
const keyless: readonly Call[] = [
  ["insert", (db) => db.payments.insert({ id: 9, accountId: 1, amount: 1 })],
  [
    "upsert",
    (db) =>
      db.payments.insert(
        { id: 1, accountId: 1, amount: 1 },
        { onConflict: { on: "id", update: ["amount"] } },
      ),
  ],
];

for (const tenancy of tenancies) {
  postgresTest(
    gate,
    `${tenancy.name} tenancy: unscoped() cannot reach a closed table, and for() can`,
    async () => {
      const database = await createIsolatedDatabase();
      const role = `okm_closed_${crypto.randomUUID().slice(0, 8)}`;
      const login = `${role}_login`;
      const admin = openPostgres(database.url);
      const built = tenancy.built();
      try {
        await admin.unsafe(`create role ${role} nologin`);
        await admin.unsafe(`create role ${login} login password '${PASSWORD}' bypassrls`);
        const plan = planMigration({
          before: schema({ tables: [] }).catalog,
          after: built.catalog,
          name: "init",
        });
        for (const step of plan.steps) await admin.unsafe(step.sql);
        await admin.unsafe(`grant select on accounts, payments to ${role}`);
        await admin.unsafe(`grant ${role} to ${login}`);
        for (const [id, tenant] of [
          [1, A],
          [2, B],
        ] as const) {
          await admin.unsafe(
            `insert into accounts (id, name, ${tenancy.keys}) values (${String(id)}, 'n', ${tenancy.values(tenant)})`,
          );
          await admin.unsafe(
            `insert into payments (id, "accountId", amount, ${tenancy.keys}) values (${String(id)}, ${String(id)}, 10, ${tenancy.values(tenant)})`,
          );
        }

        const spy = counted(open({ url: database.url, max: 2 }));
        const db = connect(spy.pool, { schema: built }) as any;
        try {
          await db.connected;
          const all = db.unscoped("month-end report");
          // Open tables still read across tenants.
          expect(await all.accounts.count()).toBe(2);

          for (const [name, run] of refused) {
            const before = spy.sent();
            const error = await refusal(() => run(all));
            expect([name, error.code, error.fields().hatch]).toEqual([name, "OKM1703", "unscoped"]);
            // `tx()` begins before its callback makes the call.
            if (name !== "tx") expect([name, spy.sent()]).toEqual([name, before]);
          }
          for (const [name, run] of keyless) {
            const before = spy.sent();
            expect([name, (await refusal(() => run(all))).code]).toEqual([name, "OKM1701"]);
            expect([name, spy.sent()]).toEqual([name, before]);
          }
          const stored: unknown = await admin.unsafe("select amount from payments order by id");
          expect(stored).toEqual([{ amount: 10 }, { amount: 10 }]);

          const own = db.for(tenancy.one);
          expect(await own.payments.count()).toBe(1);
          expect((await own.payments.find({ limit: 5 })).map((row: any) => row.id)).toEqual([1]);
          expect(
            (await own.accounts.find({ include: { payments: { limit: 5 } }, limit: 5 }))[0]
              .payments,
          ).toHaveLength(1);
          await own.payments.insert({ id: 3, accountId: 1, amount: 1 });
          await own.payments.insert(
            { id: 3, accountId: 1, amount: 2 },
            { onConflict: { on: "id", update: ["amount"] } },
          );
          await own.payments.update({ where: { id: 3 }, set: { amount: 3 } });
          expect((await own.payments.one({ where: { id: 3 } }))?.amount).toBe(3);
          await own.payments.delete({ where: { id: 3 } });
          expect(await own.payments.count()).toBe(1);
        } finally {
          await db.close();
          await spy.pool.close();
        }

        // A typed-in text names its own tables, so the closed one refuses `readSql()` outright.
        const url = new URL(database.url);
        url.username = login;
        url.password = PASSWORD;
        const shut = counted(open({ url: url.toString(), max: 1 }));
        const reader = connect(shut.pool, { schema: built, session, readOnly: { role } }) as any;
        try {
          await reader.connected;
          const before = shut.sent();
          const error = await refusal(() =>
            reader.unscoped("console: sql").readSql("select count(*) from accounts"),
          );
          expect([error.code, error.fields().hatch]).toEqual(["OKM1703", "unscoped"]);
          expect(shut.sent()).toBe(before);
        } finally {
          await reader.close();
          await shut.pool.close();
        }
      } finally {
        await admin.end({ timeout: 5 });
        await database.close();
        const root = openPostgres();
        try {
          await root.unsafe(`drop role if exists ${login}`);
          await root.unsafe(`drop role if exists ${role}`);
        } finally {
          await root.end({ timeout: 5 });
        }
      }
    },
    120_000,
  );
}

postgresTest(
  gate,
  "composite tenancy: a key the table already names is not added twice",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      const built = schema({
        tenancy: compositeTenancy({ key: ["organizationId", "workspaceId"], type: "uuid" }),
        tables: [
          table(
            "parents",
            { id: t.integer(), slug: t.text() },
            {
              // The second key first: the reference has to pair the columns in this order.
              primaryKey: ["id", "workspaceId" as "id"],
              unique: { bySlug: ["organizationId" as "slug", "slug"] },
            },
          ),
          table("kids", {
            id: t.integer().primaryKey(),
            parentId: t.integer().references("parents"),
          }),
        ],
      });
      const plan = planMigration({
        before: schema({ tables: [] }).catalog,
        after: built.catalog,
        name: "init",
      });
      for (const step of plan.steps) await admin.unsafe(step.sql);
      await admin.unsafe(
        `insert into parents (id, slug, "organizationId", "workspaceId") values (1, 's', '${A}', '${B}')`,
      );
      await admin.unsafe(
        `insert into kids (id, "parentId", "organizationId", "workspaceId") values (1, 1, '${A}', '${B}')`,
      );
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

async function refusal(run: () => unknown): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** A pool that counts what reaches the driver. */
function counted(pool: DriverPool): { pool: DriverPool; sent: () => number } {
  let sent = 0;
  const seen = Object.assign(Object.create(pool) as DriverPool, pool, {
    execute: (...args: Parameters<DriverPool["execute"]>) => {
      sent += 1;
      return pool.execute(...args);
    },
    batch: (...args: Parameters<DriverPool["batch"]>) => {
      sent += 1;
      return pool.batch(...args);
    },
    reserve: () => {
      sent += 1;
      return pool.reserve!();
    },
  });
  return { pool: seen, sent: () => sent };
}
