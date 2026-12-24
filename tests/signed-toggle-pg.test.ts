/**
 * Switching a schema between unsigned and signed session context, with rows.
 *
 * Each step runs on its own, and a role that owns nothing reads after every one: no step may
 * leave a policy that names a function or a key table the plan has already dropped.
 */

import { expect } from "bun:test";

import "../src/dialects/pg/policy.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { open, connect } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { keyRows } from "../src/runtime/session/signed.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();

const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const KEY = "signed-toggle-test-key-0123456789abcdef";
const PASSWORD = "toggleapp";

const hatches = { by: "kind", unscoped: ["system"] } as const;
const tenancy = () => rlsTenancy({ key: "tenantId", type: "uuid" });
const payments = () => table("payments", { id: t.integer().primaryKey(), amount: t.integer() });

const unsignedSession = sessionSettings({ kind: { type: "text", name: "app.kind" } }, { hatches });
const signedSession = sessionSettings(
  { kind: { type: "text" } },
  { signed: { keys: [KEY], maxAge: "30s" }, hatches },
);
const unsigned = schema({ tenancy: tenancy(), session: unsignedSession, tables: [payments()] });
const signed = schema({ tenancy: tenancy(), session: signedSession, tables: [payments()] });

type Built = typeof unsigned;

function appUrl(url: string): string {
  const next = new URL(url);
  next.username = "toggle_app";
  next.password = PASSWORD;
  return next.toString();
}

async function run(admin: ReturnType<typeof openPostgres>, statements: readonly string[]) {
  for (const statement of statements) await admin.unsafe(statement);
}

/** Rows each tenant sees through the runtime. */
async function scoped(
  url: string,
  built: Built | typeof signed,
  session: unknown,
): Promise<[number, number]> {
  const db = connect(open({ url: appUrl(url), max: 1 }), {
    schema: built as Built,
    session: session as never,
  }) as never as {
    with(v: object): { for(v: object): { payments: { count(): Promise<number> } } };
    close?(): Promise<void>;
  };
  try {
    const client = db.with({ kind: "user" });
    return [
      await client.for({ tenantId: A }).payments.count(),
      await client.for({ tenantId: B }).payments.count(),
    ];
  } finally {
    await db.close?.();
  }
}

for (const [name, from, to] of [
  ["signed to unsigned", signed, unsigned],
  ["unsigned to signed", unsigned, signed],
] as const) {
  postgresTest(
    gate,
    `${name}: every step applies, reads never fail between steps, and reads stay scoped`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      const raw = openPostgres(appUrl(database.url));
      try {
        const install = planMigration({
          before: schema({ tables: [] }).catalog,
          after: from.catalog,
          name: "init",
        });
        await run(
          admin,
          install.steps.map((step) => step.sql),
        );
        if (from === signed) await run(admin, sessionKeySql("public", keyRows([KEY])));
        await run(admin, [
          "drop role if exists toggle_app",
          `create role toggle_app login password '${PASSWORD}' nosuperuser nobypassrls`,
          "grant usage on schema public to toggle_app",
          "grant select, insert on payments to toggle_app",
          `insert into payments (id, "tenantId", amount) values (1, '${A}', 1), (2, '${A}', 2), (3, '${B}', 3)`,
        ]);

        const plan = planMigration({ before: from.catalog, after: to.catalog, name });
        for (const step of plan.steps) {
          await admin.unsafe(step.sql);
          await raw.unsafe("select count(*) from payments");
        }
        if (to === signed) await run(admin, sessionKeySql("public", keyRows([KEY])));

        const session = to === signed ? signedSession : unsignedSession;
        expect(await scoped(database.url, to, session)).toEqual([2, 1]);
        const rows = await raw.unsafe("select count(*) from payments");
        expect(Number(rows[0]?.["count"])).toBe(0);
        if (to === signed) {
          // A raw setting is what the unsigned policies trusted. No write may still read it.
          await expect(
            raw.begin(async (tx) => {
              await tx.unsafe(`select set_config('app.tenant', '${B}', true)`);
              await tx.unsafe(
                `insert into payments (id, "tenantId", amount) values (4, '${B}', 4)`,
              );
            }),
          ).rejects.toThrow(/row-level security/);
        }
        const getters = await admin.unsafe(
          "select count(*) from pg_proc where proname like 'okm_ctx%'",
        );
        expect(Number(getters[0]?.["count"]) > 0).toBe(to === signed);
        const key = await admin.unsafe("select to_regclass('public.okm_session_keys')::text as t");
        expect(key[0]?.["t"] !== null).toBe(to === signed);
      } finally {
        await raw.end({ timeout: 5 });
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    120_000,
  );
}
