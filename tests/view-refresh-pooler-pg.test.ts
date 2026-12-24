/**
 * A concurrent refresh behind a transaction pooler leaves no `app.unscoped` on the server connection.
 *
 * One PgBouncer in transaction mode with one server connection for the pool. The tables are owned
 * by a role under `FORCE ROW LEVEL SECURITY`, so the refresh needs `app.unscoped`. The application
 * role is a member of that owner, so it can refresh, and a plain client of the same role under
 * `rlsTenancy` reads only its own tenant. Client A refreshes while the statement runs
 * long enough for client B to queue behind it. The pooler serves B before A's next statement, so
 * a refresh that sets and clears the flag with separate autocommit statements hands B the flag.
 *
 * - success: B reads its own tenant's rows only and `current_setting('app.unscoped', true)` is not
 *   `on` on the server connection B gets
 * - failure: the same when the refresh fails midway on a duplicate row, and the error is the one
 *   the refresh maps, not a swallowed clear
 *
 * A missing `pgbouncer` binary fails these tests where `OKM_REQUIRE_POOLER=1` (the CI pooler job)
 * and is a printed skip elsewhere.
 */

import { expect } from "bun:test";
import postgres from "postgres";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { t, index, schema, table, sql } from "../src/dialects/pg/index.js";
import { materializedView } from "../src/dialects/pg/view/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { poolerGate, poolerRegistration, withPgbouncer } from "./pgbouncer.js";

const PASSWORD = "refreshpooler";
const TENANT_A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9d01";
const TENANT_B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9d02";
const ROWS = [
  { id: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9d11", tenant: TENANT_A, title: "a1" },
  { id: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9d12", tenant: TENANT_A, title: "a2" },
  { id: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9d13", tenant: TENANT_B, title: "b1" },
];

const notes = table("notes", { id: t.uuid().primaryKey(), title: t.text() });

const listed = [
  { name: "tenant_id", type: t.uuid() },
  { name: "id", type: t.uuid() },
  { name: "title", type: t.text() },
];

/** `pg_sleep` keeps the statement running while client B queues behind it. */
const SLOW = "cross join lateral (select pg_sleep(0.5)) s";

const app = schema({
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
  views: [
    materializedView(
      "slow_totals",
      {
        tables: [],
        indexes: (columns) => [index(columns.id).unique()],
        refresh: "concurrently",
      },
      (q) =>
        q.sql({
          columns: listed,
          query: sql`select tenant_id, id, title from notes ${SLOW}`,
        }),
    ),
    // A row titled `dup` shows up twice, so the next concurrent refresh finds a duplicate key.
    materializedView(
      "doubled_totals",
      {
        tables: [],
        indexes: (columns) => [index(columns.id).unique()],
        refresh: "concurrently",
      },
      (q) =>
        q.sql({
          columns: listed,
          query: sql`select tenant_id, id, title from notes ${SLOW}
            union all select tenant_id, id, title from notes where title = 'dup'`,
        }),
    ),
  ],
});

const gate = await loadPostgresGate();
const pooler = await poolerGate();

/** What client B read while the refresh ran and after it. */
type Seen = {
  readonly during: { readonly titles: readonly string[]; readonly flag: string | null };
  readonly after: { readonly titles: readonly string[]; readonly flag: string | null };
  readonly refresh: unknown;
};

/**
 * Runs one refresh through the pooler with client B queued behind it.
 *
 * @param view - Which view to refresh
 * @param prepare - Statements the admin runs after the view is populated and before the refresh
 */
async function refreshBehindPooler(
  view: "slowTotals" | "doubledTotals",
  prepare: readonly string[],
): Promise<Seen> {
  return withPostgresSchema(async (admin, schemaName) => {
    for (const statement of renderCatalog(app.catalog, schemaName)) await admin.unsafe(statement);
    const role = `a_${schemaName}`;
    const owner = `o_${schemaName}`;
    const primary = new URL(primaryUrl());
    try {
      await admin.unsafe(`create role ${owner} nologin nosuperuser nobypassrls`);
      await admin.unsafe(
        `create role ${role} login password '${PASSWORD}' nosuperuser nobypassrls`,
      );
      // The application role refreshes as a member of the owner. It is not the owner itself, so
      // `rlsTenancy` accepts it, and the refresh query still runs as the owner under FORCE.
      await admin.unsafe(`grant ${owner} to ${role}`);
      await admin.unsafe(`grant connect on database okm to ${role}`);
      await admin.unsafe(`grant usage, create on schema ${schemaName} to ${owner}`);
      await admin.unsafe(`grant usage on schema ${schemaName} to ${role}`);
      await admin.unsafe(`alter role ${role} set search_path to ${schemaName}`);
      await admin.unsafe(`alter table ${schemaName}.notes owner to ${owner}`);
      for (const name of ["slow_totals", "doubled_totals"]) {
        await admin.unsafe(`alter materialized view ${schemaName}.${name} owner to ${owner}`);
      }
      for (const row of ROWS) {
        await admin.unsafe(
          `insert into ${schemaName}.notes (id, tenant_id, title) values ('${row.id}', '${row.tenant}', '${row.title}')`,
        );
      }
      await admin.unsafe(`refresh materialized view ${schemaName}.slow_totals`);
      await admin.unsafe(`refresh materialized view ${schemaName}.doubled_totals`);
      for (const statement of prepare) {
        await admin.unsafe(statement.replaceAll("{schema}", schemaName));
      }

      let seen: Seen | undefined;
      await withPgbouncer(
        0,
        async (base) => {
          const url = new URL(base);
          url.pathname = "/rls";
          const a = connect(url.toString(), { schema: app, max: 1 });
          // Client B: a plain client of the same role that scopes itself the way `rlsTenancy` does.
          const b = postgres(url.toString(), { max: 1, onnotice: () => {} });
          try {
            await a.connected;
            const read = async (): Promise<{ titles: string[]; flag: string | null }> =>
              b.begin(async (tx) => {
                await tx`select set_config('app.tenant', ${TENANT_A}, true)`;
                const rows = await tx<{ title: string }[]>`select title from notes order by title`;
                const [flag] = await tx<{ flag: string | null }[]>`
                  select current_setting('app.unscoped', true) as flag
                `;
                return { titles: rows.map((row) => row.title), flag: flag?.flag ?? null };
              });

            const refreshing = a
              .for({ tenantId: TENANT_A })
              .views[view].refresh()
              .then(
                () => "ok" as unknown,
                (error: unknown) => error,
              );
            await untilRefreshRuns(admin, role);
            // B queues behind the refresh, and the pooler serves it before A's next statement.
            const during = await read();
            const refresh = await refreshing;
            const after = await read();
            seen = { during, after, refresh };
          } finally {
            await a.close();
            await b.end({ timeout: 1 });
          }
        },
        {
          poolSize: 1,
          databases: `rls = host=${primary.hostname} port=${primary.port} dbname=okm user=${role} password=${PASSWORD}`,
        },
      );
      if (seen === undefined) throw new Error("the pooler body did not run");
      return seen;
    } finally {
      await admin.unsafe(`alter table if exists ${schemaName}.notes owner to current_user`);
      for (const name of ["slow_totals", "doubled_totals"]) {
        await admin.unsafe(
          `alter materialized view if exists ${schemaName}.${name} owner to current_user`,
        );
      }
      await admin.unsafe(`drop role if exists ${role}`).catch(() => undefined);
      await admin.unsafe(`drop role if exists ${owner}`).catch(() => undefined);
    }
  });
}

/** Waits until a `refresh materialized view` statement of `role` is active. */
async function untilRefreshRuns(admin: postgres.Sql, role: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const rows = await admin`
      select 1 from pg_stat_activity
      where usename = ${role} and state = 'active' and query ilike 'refresh materialized view%'
    `;
    if (rows.length > 0) return;
    await Bun.sleep(20);
  }
  throw new Error("the refresh never started");
}

poolerRegistration(pooler, "a concurrent refresh behind a pooler", () => {
  postgresTest(
    gate,
    "a concurrent refresh leaves no app.unscoped for the next client of the server connection",
    async () => {
      const seen = await refreshBehindPooler("slowTotals", []);
      expect(seen.refresh).toBe("ok");
      expect(seen.during.titles).toEqual(["a1", "a2"]);
      expect(seen.after.titles).toEqual(["a1", "a2"]);
      expect(seen.during.flag).not.toBe("on");
      expect(seen.after.flag).not.toBe("on");
    },
    60_000,
  );

  postgresTest(
    gate,
    "a concurrent refresh that fails midway leaves no app.unscoped and reports the failure",
    async () => {
      const seen = await refreshBehindPooler("doubledTotals", [
        "update {schema}.notes set title = 'dup' where title = 'a1'",
      ]);
      expect(seen.refresh).toBeInstanceOf(OkmError);
      expect(seen.during.titles).toEqual(["a2", "dup"]);
      expect(seen.after.titles).toEqual(["a2", "dup"]);
      expect(seen.during.flag).not.toBe("on");
      expect(seen.after.flag).not.toBe("on");
    },
    60_000,
  );
});
