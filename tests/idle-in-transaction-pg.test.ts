/**
 * `timeouts.idleInTransaction` fails as OKM1849, and the fix names the cause.
 *
 * Real Postgres. Before, the error was the bare code `timeout`, retryable, and
 * "Retry the call." though the callback would sit idle again.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const jobs = table("idle_jobs", { id: t.text().primaryKey() });
const app = schema({ casing: "snake", tables: [jobs] });
const gate = await loadPostgresGate();

postgresTest(
  gate,
  "an idle tx() callback fails as OKM1849: timeout, 503, not retryable, and rolls back",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
      const db = connect(primaryUrl(), {
        schema: app,
        searchPath: name,
        max: 2,
        timeouts: { idleInTransaction: 150 },
      });
      try {
        await db.connected;
        const error = await db
          .tx(async (tx) => {
            await tx.idle_jobs.insert({ id: "first" });
            // Not a database call: the transaction sits idle.
            await new Promise((resolve) => setTimeout(resolve, 600));
            await tx.idle_jobs.insert({ id: "second" });
          })
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(OkmError);
        const idle = error as OkmError;
        expect(idle.code).toBe("OKM1849");
        expect(idle.kind).toBe("timeout");
        expect(idle.retryable).toBe(false);
        expect(idle.toHttp().status).toBe(503);
        expect(idle.message).toContain("150 ms");
        expect(idle.message).toContain("timeouts.idleInTransaction");
        expect(idle.fix.summary).toBe(
          "Move awaits that are not database calls out of the tx() callback, or raise timeouts.idleInTransaction.",
        );
        const rows = (await sql.unsafe(`select count(*)::int as n from ${name}.idle_jobs`)) as {
          n: number;
        }[];
        expect(rows[0]?.n).toBe(0);

        // Database calls keep the clock stopped, so a busy callback is not idle.
        await db.tx(async (tx) => {
          await tx.idle_jobs.insert({ id: "a" });
          await tx.idle_jobs.insert({ id: "b" });
        });
        expect(await db.idle_jobs.count()).toBe(2);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);
