import { open as openBun } from "../../../src/adapters/pg/bunsql.js";
import { open as openPg } from "../../../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../../../src/adapters/pg/pglite.js";
import { open as openPostgres } from "../../../src/adapters/pg/postgresjs.js";
import type { Catalog } from "../../../src/contracts/catalog/types.js";
import type { DriverPool } from "../../../src/contracts/driver.js";
import { renderCatalog } from "../../../src/dialects/pg/ddl.js";
import type { QuerySchema } from "../../../src/dialects/pg/model.js";
import { connect as connectBun } from "../../../src/runtime/pg/bun.js";
import { connect as connectPg } from "../../../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../../../src/runtime/pg/pglite.js";
import { connect as connectPostgres } from "../../../src/runtime/pg/postgresjs.js";
import type { Connected } from "../../../src/runtime/types.js";
import { withPostgresSchema } from "./postgres.js";
import { primaryUrl } from "./topology.js";

/** The four drivers the runtime ships. */
export const DRIVERS = ["postgres.js", "pg", "Bun.sql", "PGlite"] as const;

/** One of {@link DRIVERS}. */
export type DriverName = (typeof DRIVERS)[number];

/** What a driver needs beyond the schema. */
export type MatrixOptions = {
  /** `prepared` forwarded to the pool. Not a PGlite option. */
  readonly prepared?: "named" | "unnamed";
};

/**
 * Reports whether `driver` can run in this process.
 *
 * Bun.sql runs only under Bun.
 *
 * @param driver - Driver name
 * @returns `false` for Bun.sql outside Bun
 */
export function driverRuns(driver: DriverName): boolean {
  return driver !== "Bun.sql" || typeof Bun !== "undefined";
}

/**
 * Applies the schema's DDL to a fresh database or schema, connects one client,
 * runs `fn`, and closes everything.
 *
 * postgres.js, pg, and Bun.sql use an isolated schema on the topology primary.
 * PGlite uses its own memory database. Every driver gets one connection so a
 * session setting a test makes is the one the next call reads.
 *
 * @typeParam S - Schema
 * @typeParam T - Result of `fn`
 * @param driver - Driver name
 * @param app - Schema to create and connect
 * @param fn - Receives the client
 * @param options - Driver options
 * @returns Whatever `fn` returns
 */
export async function withClient<const S extends QuerySchema & { readonly catalog: Catalog }, T>(
  driver: DriverName,
  app: S,
  fn: (db: Connected<S, undefined>) => Promise<T>,
  options: MatrixOptions = {},
): Promise<T> {
  if (driver === "PGlite") {
    const pool: DriverPool = await openPglite();
    try {
      for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
      const db = await connectPglite(pool, { schema: app });
      try {
        return await fn(db as unknown as Connected<S, undefined>);
      } finally {
        await db.close();
      }
    } finally {
      await pool.close();
    }
  }
  return withPostgresSchema(async (sql, schemaName) => {
    for (const statement of renderCatalog(app.catalog, schemaName)) await sql.unsafe(statement);
    const url = primaryUrl();
    const pool = {
      url,
      searchPath: schemaName,
      max: 1,
      ...(options.prepared !== undefined ? { prepared: options.prepared } : {}),
    };
    const db =
      driver === "postgres.js"
        ? connectPostgres(openPostgres(pool), { schema: app })
        : driver === "pg"
          ? connectPg(openPg(pool), { schema: app })
          : connectBun(openBun(pool), { schema: app });
    try {
      await db.connected;
      return await fn(db as unknown as Connected<S, undefined>);
    } finally {
      await db.close();
    }
  });
}
