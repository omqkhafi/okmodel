import { stampSearchPath } from "../../../src/adapters/pg/search-path.js";
import { open as openPg } from "../../../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../../../src/adapters/pg/pglite.js";
import { open as openPostgres } from "../../../src/adapters/pg/postgresjs.js";
import type { Catalog } from "../../../src/contracts/catalog/types.js";
import type { DriverPool } from "../../../src/contracts/driver.js";
import { OkmError } from "../../../src/contracts/error.js";
import { renderCatalog } from "../../../src/dialects/pg/ddl.js";
import type { QuerySchema } from "../../../src/dialects/pg/model.js";
import { connect as connectPg } from "../../../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../../../src/runtime/pg/pglite.js";
import { named } from "../../../src/runtime/pg/named.js";
import { connect as connectPostgres } from "../../../src/runtime/pg/postgresjs.js";
import type { Connected } from "../../../src/runtime/types.js";
import { createIsolatedDatabase, openPostgres as openAdmin } from "./postgres.js";
import { isolatedSchemaName } from "./schema-name.js";
import { primaryUrl } from "./topology.js";

/** The four drivers the runtime ships. */
export const DRIVERS = ["postgres.js", "pg", "Bun.sql", "PGlite"] as const;

/** One of {@link DRIVERS}. */
export type DriverName = (typeof DRIVERS)[number];

/** What a driver needs beyond the schema. */
type MatrixOptions = {
  /** `prepared` forwarded to the pool. Not a PGlite option. */
  readonly prepared?: "named" | "unnamed";
  /**
   * Where the schema's tables and types are created.
   *
   * `public` is the namespace of a fresh database. `other` is a schema of its own, which the
   * client reaches through `search_path`. The default is `public` for PGlite and `other` for
   * the rest.
   */
  readonly namespace?: "public" | "other";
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

/** A connected client and what closes it and its database. */
export type Opened<S extends QuerySchema> = {
  readonly db: Connected<S, undefined>;
  /**
   * Connects another client over the same pool and database.
   *
   * It starts with an empty plan cache. `close` closes it with the first client.
   */
  fresh(): Promise<Connected<S, undefined>>;
  close(): Promise<void>;
};

/**
 * Applies the schema's DDL to a fresh database or schema and connects one client.
 *
 * postgres.js, pg, and Bun.sql use an isolated schema on the topology primary.
 * PGlite uses its own memory database. Every driver gets one connection so a
 * session setting a test makes is the one the next call reads. The caller
 * closes the result.
 *
 * @typeParam S - Schema
 * @param driver - Driver name
 * @param app - Schema to create and connect
 * @param options - Driver options
 * @returns The client and its `close`
 */
export async function openClient<const S extends QuerySchema & { readonly catalog: Catalog }>(
  driver: DriverName,
  app: S,
  options: MatrixOptions = {},
): Promise<Opened<S>> {
  const namespace = options.namespace ?? (driver === "PGlite" ? "public" : "other");
  if (driver === "PGlite") {
    const pool: DriverPool = await openPglite();
    const schemaName = namespace === "public" ? "public" : isolatedSchemaName();
    if (namespace === "other") {
      await pool.execute(`create schema ${schemaName}`);
      await pool.execute(`set search_path to ${schemaName}`);
      // `connect` names tables by the path the pool works in.
      stampSearchPath(pool, schemaName);
    }
    for (const statement of renderCatalog(app.catalog, schemaName)) await pool.execute(statement);
    const db = await connectPglite(pool, { schema: app });
    const extra: { close(): Promise<void> }[] = [];
    return {
      db: db as unknown as Connected<S, undefined>,
      async fresh() {
        const next = await connectPglite(pool, { schema: app });
        extra.push(next);
        return next as unknown as Connected<S, undefined>;
      },
      async close() {
        for (const next of extra) await next.close();
        await db.close();
        await pool.close();
      },
    };
  }
  const fresh = namespace === "public" ? await createIsolatedDatabase() : undefined;
  const url = fresh?.url ?? primaryUrl();
  const admin = openAdmin(url);
  const schemaName = fresh === undefined ? isolatedSchemaName() : "public";
  if (fresh === undefined) {
    await admin.unsafe(`create schema ${schemaName}`);
    await admin.unsafe(`set search_path to ${schemaName}`);
  }
  for (const statement of renderCatalog(app.catalog, schemaName)) await admin.unsafe(statement);
  const config = {
    url,
    searchPath: schemaName,
    max: 1,
    ...(options.prepared === "named" ? { prepared: named() } : {}),
  };
  const pool: DriverPool =
    driver === "postgres.js"
      ? openPostgres(config)
      : driver === "pg"
        ? openPg(config)
        : (await import("../../../src/adapters/pg/bunsql.js")).open(config);
  const attach = async () =>
    driver === "postgres.js"
      ? connectPostgres(pool, { schema: app })
      : driver === "pg"
        ? connectPg(pool, { schema: app })
        : (await import("../../../src/runtime/pg/bun.js")).connect(pool, { schema: app });
  const db = await attach();
  const extra: { close(): Promise<void> }[] = [];
  try {
    await db.connected;
  } catch (error) {
    await db.close().catch(() => undefined);
    await pool.close().catch(() => undefined);
    await dropNamespace(admin, schemaName, fresh);
    throw error;
  }
  return {
    db: db as unknown as Connected<S, undefined>,
    async fresh() {
      const next = await attach();
      extra.push(next);
      await next.connected;
      return next as unknown as Connected<S, undefined>;
    },
    async close() {
      for (const next of extra) await next.close();
      await db.close();
      await pool.close();
      await dropNamespace(admin, schemaName, fresh);
    },
  };
}

/**
 * Opens a client with {@link openClient}, runs `fn`, and closes everything.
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
  const opened = await openClient(driver, app, options);
  try {
    return await fn(opened.db);
  } finally {
    await opened.close();
  }
}

/** Drops the schema, or the whole database, and closes the admin connection. */
async function dropNamespace(
  admin: ReturnType<typeof openAdmin>,
  schemaName: string,
  fresh: { close(): Promise<void> } | undefined,
): Promise<void> {
  try {
    if (fresh === undefined) await admin.unsafe(`drop schema if exists ${schemaName} cascade`);
  } finally {
    await admin.end({ timeout: 5 });
    await fresh?.close();
  }
}

/**
 * Runs `run` and returns the `OkmError` it rejects with.
 *
 * @param run - A call that must fail
 * @returns The error. Any other failure, or none, throws
 */
export async function okmError(run: () => Promise<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected an OkmError");
}
