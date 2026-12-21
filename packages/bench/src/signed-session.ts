/**
 * What a signed session costs in the database, against the policies of the previous release.
 *
 * Three variants of the same table (100,000 rows, 10,000 in the tenant under test), read as a role
 * that owns nothing:
 *
 * - `bare`: the tenant policy as the previous release wrote it, `current_setting` with no `(select …)`.
 * - `wrapped`: the same setting inside `(select …)`, as the plain mode writes it now.
 * - `signed`: the verified context, `okm_ctx_tenant()` inside `(select …)`, with the context signed
 *   per transaction.
 *
 * Each row is a point read and a count of the tenant's 10,000 rows, median over `--runs` transactions
 * (default 300). The server has to be up (`bun run db:up`). Nothing fails on a number. One machine.
 *
 *   bun ./packages/bench/src/signed-session.ts [--runs 300]
 */

import { performance } from "node:perf_hooks";

import postgres from "postgres";

import { planMigration } from "../../../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../../../src/tooling/migrate/session-keys.js";
import { schema, table, t } from "../../../src/dialects/pg/index.js";
import { rlsTenancy } from "../../../src/runtime/tenancy/index.js";
import { sessionSettings } from "../../../src/runtime/session/index.js";
import { createSigner, keyRows } from "../../../src/runtime/session/signed.js";
import { createIsolatedDatabase, openPostgres } from "../../harness/src/postgres.js";

const KEY = "bench-signing-key-0123456789abcdefghij";
const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const flag = process.argv.indexOf("--runs");
const runs = flag < 0 ? 300 : Number(process.argv[flag + 1]);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const database = await createIsolatedDatabase();
const admin = openPostgres(database.url);
try {
  const session = sessionSettings({ kind: { type: "text" } }, { signed: { keys: [KEY] } });
  const built = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session,
    tables: [table("signed_rows", { id: t.integer().primaryKey(), n: t.integer() })],
  });
  const plan = planMigration({
    before: schema({ tables: [] }).catalog,
    after: built.catalog,
    name: "bench",
  });
  for (const step of plan.steps) await admin.unsafe(step.sql);
  for (const sql of sessionKeySql("public", keyRows([KEY]))) await admin.unsafe(sql);

  const tenantExpr = (read: string) => `"tenantId" = ${read}`;
  const variants: Record<string, string> = {
    bare: tenantExpr("(NULLIF(current_setting('app.tenant', true), ''))::uuid"),
    wrapped: tenantExpr("(select NULLIF(current_setting('app.tenant', true), '')::uuid)"),
    signed: tenantExpr("(select public.okm_ctx_tenant())"),
  };
  for (const name of ["bare", "wrapped"]) {
    await admin.unsafe(
      `create table ${name}_rows (id integer, "tenantId" uuid not null, n integer, primary key (id, "tenantId"))`,
    );
  }
  for (const name of ["bare", "wrapped", "signed"]) {
    const rows = `${name}_rows`;
    await admin.unsafe(
      `insert into ${rows} (id, "tenantId", n) select g, case when g % 10 = 0 then '${TENANT}'::uuid else gen_random_uuid() end, g from generate_series(1, 100000) g`,
    );
    await admin.unsafe(`alter table ${rows} enable row level security`);
    await admin.unsafe(`alter table ${rows} force row level security`);
    if (name !== "signed") {
      await admin.unsafe(
        `create policy ${name}_t on ${rows} for all using (${variants[name]}) with check (${variants[name]})`,
      );
    }
    await admin.unsafe(`analyze ${rows}`);
  }
  await admin.unsafe("drop role if exists bench_app");
  await admin.unsafe("create role bench_app login password 'bench' nosuperuser nobypassrls");
  await admin.unsafe("grant usage on schema public to bench_app");
  await admin.unsafe("grant select on bare_rows, wrapped_rows, signed_rows to bench_app");

  const url = new URL(database.url);
  url.username = "bench_app";
  url.password = "bench";
  const app = postgres(url.toString(), { max: 1 });
  const signer = createSigner({ keys: [KEY], maxAge: 30_000 }, new Set());
  const tenantOf = (name: string) =>
    name === "signed"
      ? ["select set_config('okm.ctx', $1, true)", () => signer.sign({ value: TENANT }, undefined)]
      : ["select set_config('app.tenant', $1, true)", () => TENANT];

  const rows: string[] = [];
  for (const name of ["bare", "wrapped", "signed"]) {
    const [setup, value] = tenantOf(name) as [string, () => string];
    const point: number[] = [];
    const count: number[] = [];
    for (let i = 0; i < runs + 20; i += 1) {
      for (const [sql, into] of [
        [`select n from ${name}_rows where id = 10`, point],
        [`select count(*) from ${name}_rows`, count],
      ] as const) {
        const start = performance.now();
        await app.begin(async (tx) => {
          await tx.unsafe(setup, [value()]);
          await tx.unsafe(sql);
        });
        if (i >= 20) into.push(performance.now() - start);
      }
    }
    rows.push(
      `${name.padEnd(8)} point ${median(point).toFixed(2)} ms   count(10k of 100k) ${median(count).toFixed(2)} ms`,
    );
  }
  console.log(
    `runs ${String(runs)} per row, one connection, whole transaction timed\n${rows.join("\n")}`,
  );
  await app.end({ timeout: 5 });
} finally {
  await admin.end({ timeout: 5 });
  await database.close();
}
