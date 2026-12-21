/**
 * A stock PgBouncer in transaction mode accepts the startup message and reads decode correctly
 * (decision:pin-datestyle-iso-and-check-the-other-decode-settings).
 *
 * The config is `pool_mode = transaction` and nothing else: no `ignore_startup_parameters`. PgBouncer
 * tracks `DateStyle` as a startup key, so the pin goes through, and the database's `DateStyle` is
 * German so a missing pin would show. `IntervalStyle` and `extra_float_digits` are not sent, because
 * PgBouncer refuses them (1.18 refuses `IntervalStyle`; the `extra_float_digits` key and `options`
 * fail with 08P01). Docker is needed to run PgBouncer, so a run without it skips.
 */

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { PGBOUNCER_IMAGES, startPgbouncer } from "../packages/harness/src/pgbouncer.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();

const app = schema({
  casing: "snake",
  tables: [
    table("moments", {
      id: t.integer().primaryKey(),
      d: t.date(),
      at: t.timestamptz({ mode: "date" } as never),
      x: t.double(),
    }),
  ],
});

/** A port the OS hands out now. A fixed one can sit in the ephemeral range and be held by another socket. */
function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

for (const version of Object.keys(PGBOUNCER_IMAGES) as (keyof typeof PGBOUNCER_IMAGES)[]) {
  for (const driver of ["postgresjs", "pg", "bun"] as const) {
    postgresTest(
      gate,
      `${driver} connects and reads dates correctly through a stock PgBouncer ${version} with DateStyle German on the database`,
      async () => {
        const isolated = await createIsolatedDatabase();
        const pooler = await startPgbouncer(version, 0, freePort(), isolated.url, true);
        try {
          const admin = openAdmin(isolated.url);
          try {
            for (const statement of renderCatalog(app.catalog, "public")) {
              await admin.unsafe(statement);
            }
            await admin.unsafe(
              "insert into moments (id, d, at, x) values (1, '2026-03-04', '2026-03-04 05:06:07+00', 0.1)",
            );
            const name = new URL(isolated.url).pathname.slice(1);
            await admin.unsafe(`alter database "${name}" set DateStyle = 'German'`);
          } finally {
            await admin.end({ timeout: 5 });
          }
          const url = pooler.url;
          const pool =
            driver === "postgresjs"
              ? openPostgres({ url, max: 1 })
              : driver === "pg"
                ? openPg({ url, max: 1 })
                : openBun({ url, max: 1 });
          const connect =
            driver === "postgresjs" ? connectPostgres : driver === "pg" ? connectPg : connectBun;
          const db = (await connect(pool as never, { schema: app })) as unknown as {
            connected: Promise<void>;
            close(): Promise<void>;
            moments: { one(options: object): Promise<Record<string, unknown>> };
          };
          try {
            await db.connected;
            const row = await db.moments.one({ where: { id: 1 } });
            expect(row["d"]).toBe("2026-03-04");
            expect((row["at"] as Date).toISOString()).toBe("2026-03-04T05:06:07.000Z");
            expect(row["x"]).toBe(0.1);
          } finally {
            await db.close();
          }
        } finally {
          await pooler.stop();
          await isolated.close();
        }
      },
      90_000,
    );
  }
}
