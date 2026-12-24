/**
 * Pinning `DateStyle` adds nothing to the wire after startup: no `SET` frame
 * (decision:pin-datestyle-iso-and-check-the-other-decode-settings).
 *
 * A frame proxy counts the frontend messages after the startup packet. The pin adds no frame to
 * the startup check or to one read: it is a key in the startup packet, which the proxy does not
 * count, and the three `current_setting` reads ride in the existing startup query.
 */

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { startFrameProxy } from "../packages/harness/src/frame-proxy.js";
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
  tables: [table("moments", { id: t.integer().primaryKey(), at: t.timestamptz() })],
});

/**
 * What each driver sends for `connected` and one read, counted by message type. The one `Query` is
 * the startup check. postgres.js sent a second one before it knew parameter type 705: its own
 * `pg_type` load (decision:a-first-call-on-postgres-js-takes-one-connection).
 */
const EXPECTED = {
  postgresjs: { Bind: 1, Describe: 1, Execute: 1, Parse: 1, Query: 1, Sync: 1 },
  pg: { Bind: 1, Describe: 1, Execute: 1, Parse: 1, Query: 1, Sync: 1 },
  bun: { Bind: 1, Describe: 1, Execute: 1, Parse: 1, Query: 1, Sync: 1 },
} as const;

for (const driver of ["postgresjs", "pg", "bun"] as const) {
  postgresTest(
    gate,
    `${driver}: one connection, and the pin adds no frame to the startup check or a read`,
    async () => {
      const isolated = await createIsolatedDatabase();
      const proxy = await startFrameProxy(isolated.url);
      try {
        const admin = openAdmin(isolated.url);
        try {
          for (const statement of renderCatalog(app.catalog, "public")) {
            await admin.unsafe(statement);
          }
          await admin.unsafe("insert into moments (id, at) values (1, now())");
        } finally {
          await admin.end({ timeout: 5 });
        }
        const url = proxy.url;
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
          moments: { one(options: object): Promise<unknown> };
        };
        try {
          await db.connected;
          await db.moments.one({ where: { id: 1 } });
          expect(proxy.connections()).toBe(1);
          expect(proxy.frames()).toEqual(EXPECTED[driver]);
        } finally {
          await db.close();
        }
      } finally {
        await proxy.close();
        await isolated.close();
      }
    },
    60_000,
  );
}
