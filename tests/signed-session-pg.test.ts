/**
 * The signed session context on real Postgres, as a role that owns nothing.
 *
 * A raw `set` of any setting must not widen what the app role sees. A forged, stale, or unknown-key
 * context is refused with a `forbidden` error. A hatch outside the allowed kinds is refused at the call.
 */

import { expect } from "bun:test";

import { catalogHash } from "../src/contracts/catalog/document.js";
import "../src/dialects/pg/policy.js";
import { OkmError } from "../src/contracts/error.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { createSigner, keyRows } from "../src/runtime/session/signed.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { or } from "../src/dialects/pg/expr/index.js";
import { global, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { open, connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();

const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const KEY = "signed-session-test-key-0123456789abcdef";
const OTHER = "another-signing-key-0123456789abcdefgh";
const PASSWORD = "signedapp";

const session = sessionSettings(
  { principal: { type: "text" }, kind: { type: "text" }, scopes: { type: "text[]" } },
  {
    signed: { keys: [KEY], maxAge: "30s" },
    hatches: { by: "kind", unscoped: ["system", "operator"] },
  },
);

const payments = table("payments", { id: t.integer().primaryKey(), amount: t.integer() });
const ledger = table(
  "ledger",
  { id: t.integer().primaryKey(), amount: t.integer() },
  { unscoped: false },
);
const countries = table(
  "countries",
  { id: t.integer().primaryKey(), name: t.text() },
  { tenancy: global("shared") },
);

const tenancy = rlsTenancy({ key: "tenantId", type: "uuid" });
const kinds = table(
  "kinds",
  { id: t.integer().primaryKey(), tenantId: t.uuid().nullable(), name: t.text() },
  {
    tenancy: global("shared"),
    policies: () => ({
      read: {
        for: "select",
        to: "public",
        using: or([{ tenantId: tenancy.tenant }, { tenantId: null }]),
      },
      write: { for: "all", to: "public", using: { tenantId: tenancy.tenant } },
    }),
  },
);

const built = schema({
  tenancy,
  session,
  tables: [payments, ledger, countries, kinds],
});

function appUrl(url: string): string {
  const next = new URL(url);
  next.username = "signed_app";
  next.password = PASSWORD;
  return next.toString();
}

async function install(url: string, keys: readonly string[] = [KEY]): Promise<void> {
  const admin = openPostgres(url);
  try {
    const plan = planMigration({
      before: schema({ tables: [] }).catalog,
      after: built.catalog,
      name: "init",
    });
    for (const step of plan.steps) await admin.unsafe(step.sql);
    for (const sql of sessionKeySql("public", keyRows(keys))) await admin.unsafe(sql);
    await admin.unsafe("drop role if exists signed_app");
    await admin.unsafe(
      `create role signed_app login password '${PASSWORD}' nosuperuser nobypassrls`,
    );
    await admin.unsafe("grant usage on schema public to signed_app");
    await admin.unsafe(
      "grant select, insert, update, delete on payments, ledger, countries, kinds to signed_app",
    );
    await admin.unsafe(
      `insert into payments (id, "tenantId", amount) values (1, '${A}', 10), (2, '${A}', 20), (3, '${B}', 30)`,
    );
    await admin.unsafe(
      `insert into kinds (id, "tenantId", name) values (1, '${A}', 'own'), (2, '${B}', 'theirs'), (3, null, 'shared')`,
    );
    await admin.unsafe(
      `insert into ledger (id, "tenantId", amount) values (1, '${A}', 1), (2, '${B}', 2)`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
}

async function code(promise: Promise<unknown>): Promise<OkmError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

postgresTest(
  gate,
  "signed session: raw settings do not widen, forged contexts are refused, hatches are listed",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await install(database.url);
      const url = appUrl(database.url);
      const raw = openPostgres(url);
      try {
        // No context: nothing.
        expect(Number((await raw.unsafe("select count(*) from payments"))[0]?.count)).toBe(0);
        // A raw set of any name, in a transaction, widens nothing.
        for (const [name, value] of [
          ["app.unscoped", "on"],
          ["app.tenant", A],
          ["okm.unscoped", "true"],
          ["okm.tenant", A],
        ] as const) {
          const rows = await raw.begin(async (tx) => {
            await tx.unsafe(`select set_config('${name}', '${value}', true)`);
            return tx.unsafe("select count(*) from payments");
          });
          expect(Number(rows[0]?.count)).toBe(0);
        }
        const ctx = async (value: string): Promise<unknown> =>
          raw.begin(async (tx) => {
            await tx.unsafe(`select set_config('okm.ctx', '${value.replaceAll("'", "''")}', true)`);
            return tx.unsafe("select count(*) from payments");
          });
        const refused = async (value: string): Promise<{ code: string; detail: string }> => {
          try {
            await ctx(value);
          } catch (error) {
            const e = error as { code?: string; detail?: string };
            return { code: e.code ?? "", detail: e.detail ?? "" };
          }
          throw new Error("expected refusal");
        };
        expect(await refused("garbage")).toEqual({ code: "42501", detail: "reason=signature" });
        expect(await refused("0000000000000000.ab.{}")).toEqual({
          code: "42501",
          detail: "reason=signature",
        });
      } finally {
        await raw.end({ timeout: 5 });
      }

      const db = connect(open({ url, max: 2 }), { schema: built, session });
      try {
        const a = (
          db as never as { with(v: object): { for(v: object): any; unscoped(r: string): any } }
        ).with({
          principal: "u1",
          kind: "user",
          scopes: ["x"],
        });
        expect(await a.for({ tenantId: A }).payments.count()).toBe(2);
        expect(await a.for({ tenantId: B }).payments.count()).toBe(1);
        // kind=user is not a listed hatch kind.
        const denied = await code(
          Promise.resolve().then(() => a.unscoped("report").payments.count()),
        );
        expect(denied.code).toBe("OKM1703");
        const sys = (db as any).with({ principal: "s", kind: "system", scopes: [] });
        expect(await sys.unscoped("month-end").payments.count()).toBe(3);
        // `unscoped:false`: even a listed kind is refused.
        const closed = await code(Promise.resolve().then(() => sys.unscoped("x").ledger.count()));
        expect(closed.code).toBe("OKM1703");
      } finally {
        await (db as any).close?.();
      }
    } finally {
      await database.close();
    }
  },
  300_000,
);

const signer = (key: string, now?: number) => ({
  sign: (tenant: { value: string } | { unscoped: string } | undefined) =>
    createSigner({ keys: [key], maxAge: 30_000 }, new Set()).sign(tenant, undefined, now),
});

postgresTest(
  gate,
  "signed session: tampered, unsigned, forged, stale, and unknown-key contexts are refused; the context ends with the transaction",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await install(database.url);
      const raw = openPostgres(appUrl(database.url));
      try {
        const count = async (value: string | undefined, sql = "select count(*) from payments") =>
          raw.begin(async (tx) => {
            if (value !== undefined) {
              await tx.unsafe("select set_config('okm.ctx', $1, true)", [value]);
            }
            return Number((await tx.unsafe(sql))[0]?.count);
          });
        const refusal = async (value: string): Promise<string> => {
          try {
            await count(value);
          } catch (error) {
            return (error as { detail?: string }).detail ?? "";
          }
          return "none";
        };
        const good = signer(KEY).sign({ value: A });
        expect(await count(good)).toBe(2);
        expect(await count(undefined)).toBe(0);
        // The context ended with the transaction.
        expect(await count(undefined)).toBe(0);
        // Verifier with no context returns null.
        const verifier = await raw.unsafe("select public.okm_ctx() is null as empty");
        expect(verifier[0]?.empty).toBe(true);
        // Tampered tenant, forged unscoped flag, unsigned, wrong key, unknown kid, stale.
        const [kid, sig, body] = [
          good.split(".")[0] as string,
          good.split(".")[1] as string,
          good.slice(good.indexOf(".", good.indexOf(".") + 1) + 1),
        ];
        expect(await refusal(`${kid}.${sig}.${body.replace(A, B)}`)).toBe("reason=signature");
        expect(
          await refusal(`${kid}.${sig}.${body.replace('"tenant":"' + A + '"', '"unscoped":true')}`),
        ).toBe("reason=signature");
        expect(await refusal(`{"ts":${Date.now()},"unscoped":true}`)).toBe("reason=signature");
        expect(await refusal(`${kid}.${"0".repeat(64)}.${body}`)).toBe("reason=signature");
        expect(await refusal(signer(OTHER).sign({ value: B }))).toBe("reason=key");
        expect(await refusal(signer(KEY, Date.now() - 120_000).sign({ value: A }))).toBe(
          "reason=stale",
        );
        expect(await refusal(signer(KEY, Date.now() + 120_000).sign({ value: A }))).toBe(
          "reason=stale",
        );
        // Unscoped read crosses tenants, an unscoped write does not.
        const unscoped = signer(KEY).sign({ unscoped: "audit" });
        expect(await count(unscoped)).toBe(3);
        const write = await raw.begin(async (tx) => {
          await tx.unsafe("select set_config('okm.ctx', $1, true)", [unscoped]);
          return tx.unsafe("update payments set amount = 0 returning id");
        });
        expect(write.length).toBe(0);
        // A session-level set is overridden by the unit's own context, and a SET of a non-signed name does nothing.
        await raw.unsafe(
          `select set_config('okm.ctx', '${signer(KEY).sign({ unscoped: "x" })}', false)`,
        );
        expect(await count(signer(KEY).sign({ value: B }))).toBe(1);
        // Not even the session-level value is read when the unit sets its own empty context.
        expect(await count("")).toBe(0);
        await raw.unsafe("reset okm.ctx");
        const admin = openPostgres(database.url);
        await admin.unsafe("create schema evil");
        await admin.unsafe("grant all on schema evil to signed_app");
        await admin.end({ timeout: 5 });
        // The search_path operator attack: a custom operator and a hostile search_path change nothing.
        const attack = await raw
          .begin(async (tx) => {
            await tx.unsafe(
              "create function evil.arrow(jsonb, text) returns text language sql as $$ select 'x' $$",
            );
            await tx.unsafe(
              "create operator evil.->> (leftarg = jsonb, rightarg = text, function = evil.arrow)",
            );
            await tx.unsafe("set local search_path to evil, pg_catalog, public");
            await tx.unsafe("select set_config('okm.ctx', $1, true)", [
              signer(KEY).sign({ value: A }),
            ]);
            return Number((await tx.unsafe("select count(*) from public.payments"))[0]?.count);
          })
          .catch((error: unknown) => (error as Error).message);
        expect(attack).toBe(2);
        // Keys the table does not hold fail; the table is not readable by the app role.
        await expect(raw.unsafe("select * from okm_session_keys")).rejects.toThrow(
          /permission denied/,
        );
      } finally {
        await raw.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  300_000,
);

postgresTest(
  gate,
  "signed session: a global table with tenancy.tenant policies shows own and shared rows",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await install(database.url);
      const raw = openPostgres(appUrl(database.url));
      try {
        const names = await raw.begin(async (tx) => {
          await tx.unsafe("select set_config('okm.ctx', $1, true)", [
            signer(KEY).sign({ value: A }),
          ]);
          return tx.unsafe("select name from kinds order by id");
        });
        expect(names.map((row) => row.name)).toEqual(["own", "shared"]);
        expect(await raw.unsafe("select name from kinds")).toHaveLength(1);
      } finally {
        await raw.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  300_000,
);

postgresTest(
  gate,
  "signed session: key sync keeps listed ids, deletes unlisted, refuses an empty list, and stays out of the hash",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await install(database.url);
      const admin = openPostgres(database.url);
      try {
        const kids = async () =>
          (await admin.unsafe("select kid from okm_session_keys order by kid")).map((r) => r.kid);
        const both = keyRows([OTHER, KEY]);
        for (const sql of sessionKeySql("public", both)) await admin.unsafe(sql);
        expect(await kids()).toEqual(both.map((r) => r.kid).sort());
        const only = keyRows([OTHER]);
        for (const sql of sessionKeySql("public", only)) await admin.unsafe(sql);
        expect(await kids()).toEqual(only.map((r) => r.kid));
        expect(() => sessionKeySql("public", [])).toThrow(OkmError);
        // The rows hold pads, never the secret.
        const dump = JSON.stringify(await admin.unsafe("select * from okm_session_keys"));
        expect(dump).not.toContain(OTHER);
      } finally {
        await admin.end({ timeout: 5 });
      }
      const rotated = sessionSettings(
        { principal: { type: "text" }, kind: { type: "text" }, scopes: { type: "text[]" } },
        {
          signed: { keys: [OTHER, KEY], maxAge: "30s" },
          hatches: { by: "kind", unscoped: ["system", "operator"] },
        },
      );
      const again = schema({
        tenancy,
        session: rotated,
        tables: [payments, ledger, countries, kinds],
      });
      expect(catalogHash(again.catalog)).toBe(catalogHash(built.catalog));
    } finally {
      await database.close();
    }
  },
  300_000,
);
