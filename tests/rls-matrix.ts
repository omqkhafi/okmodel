/**
 * A client under `rlsTenancy` on each of the four drivers, as a session role.
 *
 * The login is a superuser on every driver (PGlite always is). The application
 * is the role `sessionSettings({}, { role })` sets on each unit, which is not
 * the table owner, not a superuser, and not BYPASSRLS. Each driver gets its own
 * schema or database and its own role, so files run side by side.
 *
 * `checks()` counts the role and policy check statements the pool received.
 * The pool is a pass-through proxy, so the statement still runs on the server.
 */

import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import type { DriverConnection, DriverPool } from "../src/contracts/driver.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import type { QuerySchema } from "../src/dialects/pg/model.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import type { DriverName } from "../packages/harness/src/client-matrix.js";
import { isolatedSchemaName } from "../packages/harness/src/schema-name.js";

/** What every statement of the check selects from. No other statement of the runtime does. */
const CHECK_MARK = "from pg_roles r";

/** An open client, an admin handle on the same database, and what closes both. */
export type RlsClient = {
  /** The client. `with({})` and `for()` come from the session and the tenancy. */
  readonly db: any;
  /** Runs SQL as the login role, which owns the tables and bypasses row-level security. */
  readonly admin: (sql: string) => Promise<readonly (readonly unknown[])[]>;
  /** The application role name. */
  readonly role: string;
  /** How many role and policy check statements the client's pool has received. */
  checks(): number;
  close(): Promise<void>;
};

/** Options for {@link openRlsClient}. */
export type RlsOptions = {
  /** Pool size. Default 1, so a check that needs a second connection inside `tx()` would hang. */
  readonly max?: number;
};

/**
 * Wraps a pool so each statement that is the role and policy check is counted.
 *
 * A Proxy keeps every property of the adapter's pool, including the ones a
 * spread would lose.
 */
function counting(pool: DriverPool, count: { n: number }): DriverPool {
  const seen = (text: string): void => {
    if (text.includes(CHECK_MARK)) count.n += 1;
  };
  const conn = (inner: DriverConnection): DriverConnection =>
    new Proxy(inner, {
      get(target, prop) {
        if (prop === "execute") {
          return (text: string, ...rest: unknown[]) => {
            seen(text);
            return (target.execute as (...args: unknown[]) => unknown)(text, ...rest);
          };
        }
        if (prop === "batch") {
          return (statements: readonly { text: string }[], ...rest: unknown[]) => {
            for (const statement of statements) seen(statement.text);
            return (target.batch as (...args: unknown[]) => unknown)(statements, ...rest);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(pool, {
    get(target, prop) {
      if (prop === "execute") {
        return (text: string, ...rest: unknown[]) => {
          seen(text);
          return (target.execute as (...args: unknown[]) => unknown)(text, ...rest);
        };
      }
      if (prop === "batch") {
        return (statements: readonly { text: string }[], ...rest: unknown[]) => {
          for (const statement of statements) seen(statement.text);
          return (target.batch as (...args: unknown[]) => unknown)(statements, ...rest);
        };
      }
      if (prop === "reserve" && target.reserve !== undefined) {
        return async () => conn(await target.reserve!());
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Grants the application role what a tenant table needs, in one schema. */
function grants(role: string, schemaName: string): readonly string[] {
  return [
    `create role ${role} nologin nosuperuser nobypassrls`,
    `grant usage on schema ${schemaName} to ${role}`,
    `grant select, insert, update, delete on all tables in schema ${schemaName} to ${role}`,
  ];
}

/**
 * Creates the tables of `app` and opens one client that runs every unit as an application role.
 *
 * @param driver - One of the four drivers
 * @param app - A schema with `rlsTenancy`
 * @param options - Pool size
 * @returns The client, the counter, and `close`
 */
export async function openRlsClient(
  driver: DriverName,
  app: QuerySchema & { readonly catalog: Catalog },
  options: RlsOptions = {},
): Promise<RlsClient> {
  const count = { n: 0 };
  const role = `okm_rls_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const session = sessionSettings({}, { role });
  if (driver === "PGlite") {
    const base = await openPglite();
    for (const statement of renderCatalog(app.catalog, "public")) await base.execute(statement);
    for (const statement of grants(role, "public")) await base.execute(statement);
    const pool = counting(base, count);
    const db = await connectPglite(pool, { schema: app, session });
    return {
      db,
      role,
      admin: async (sql) => (await base.execute(sql)).rows,
      checks: () => count.n,
      async close() {
        await db.close();
        await base.close();
      },
    };
  }
  const fresh = await createIsolatedDatabase();
  const admin = openAdmin(fresh.url);
  const schemaName = isolatedSchemaName();
  await admin.unsafe(`create schema ${schemaName}`);
  await admin.unsafe(`set search_path to ${schemaName}`);
  for (const statement of renderCatalog(app.catalog, schemaName)) await admin.unsafe(statement);
  for (const statement of grants(role, schemaName)) await admin.unsafe(statement);
  const config = { url: fresh.url, searchPath: schemaName, max: options.max ?? 1 };
  const base: DriverPool =
    driver === "postgres.js"
      ? openPostgres(config)
      : driver === "pg"
        ? openPg(config)
        : (await import("../src/adapters/pg/bunsql.js")).open(config);
  const pool = counting(base, count);
  const db =
    driver === "postgres.js"
      ? connectPostgres(pool, { schema: app, session })
      : driver === "pg"
        ? connectPg(pool, { schema: app, session })
        : (await import("../src/runtime/pg/bun.js")).connect(pool, { schema: app, session });
  return {
    db,
    role,
    admin: async (sql) => (await admin.unsafe(sql).values()) as unknown as unknown[][],
    checks: () => count.n,
    async close() {
      await db.close();
      await base.close();
      await admin.end({ timeout: 5 });
      await fresh.close();
      const cleanup = openAdmin();
      try {
        await cleanup.unsafe(`drop role if exists ${role}`);
      } finally {
        await cleanup.end({ timeout: 5 });
      }
    },
  };
}
