import { open } from "../../../src/adapters/pg/bunsql.js";
import type { BunSqlConfig } from "../../../src/adapters/pg/bunsql.js";
import type { StatementsReport } from "../../../src/adapters/pg/bunsql-shared.js";
import type { Catalog } from "../../../src/contracts/catalog/types.js";
import type { DriverPool } from "../../../src/contracts/driver.js";
import { renderCatalog } from "../../../src/dialects/pg/ddl.js";
import type { QuerySchema } from "../../../src/dialects/pg/model.js";
import { connect } from "../../../src/runtime/pg/bun.js";
import { named } from "../../../src/runtime/pg/named.js";
import type { Connected } from "../../../src/runtime/types.js";
import { createIsolatedDatabase, openPostgres } from "./postgres.js";
import { isolatedSchemaName } from "./schema-name.js";
import { primaryUrl } from "./topology.js";

/** A client on a fresh schema, its pool, and an admin connection on the same schema. */
export type NamedBench<S extends QuerySchema> = {
  readonly db: Connected<S, undefined> & { statements(): Promise<StatementsReport> };
  readonly pool: DriverPool;
  readonly admin: ReturnType<typeof openPostgres>;
  readonly schemaName: string;
  readonly url: string;
  /** Another client on the same schema with the default protocol. */
  plain(): Connected<S, undefined>;
  close(): Promise<void>;
};

/**
 * Creates the schema's tables in a fresh namespace and opens a Bun.sql client on it.
 *
 * @param app - Schema to create and connect
 * @param config - Pool options. `max` is 1 unless given. `url` points the client elsewhere, for a proxy
 * @param where - `fresh` builds the tables in `public` of a new database, and `route` turns that database's URL into the one the client uses, such as a pooler's. A pooler does not take `search_path` at startup
 * @returns The client and what a test needs around it
 */
export async function openNamed<const S extends QuerySchema & { readonly catalog: Catalog }>(
  app: S,
  config: Partial<Omit<BunSqlConfig, "prepared">> & {
    /** `undefined` leaves prepared out. Omitted means `named()`. */
    readonly prepared?: BunSqlConfig["prepared"];
  } = {},
  where: { readonly fresh?: true; readonly route?: (url: string) => string } = {},
): Promise<NamedBench<S>> {
  const fresh = where.fresh === true ? await createIsolatedDatabase() : undefined;
  const base = fresh?.url ?? primaryUrl();
  const admin = openPostgres(base);
  const schemaName = fresh === undefined ? isolatedSchemaName() : "public";
  if (fresh === undefined) await admin.unsafe(`create schema ${schemaName}`);
  for (const statement of renderCatalog(app.catalog, schemaName)) {
    await admin.unsafe(`set search_path to ${schemaName}`);
    await admin.unsafe(statement);
  }
  const { prepared: asked, url: configUrl, ...rest } = config;
  const url = configUrl ?? where.route?.(base) ?? base;
  const pool = open({
    max: 1,
    ...(fresh === undefined ? { searchPath: schemaName } : {}),
    ...rest,
    ...(Object.hasOwn(config, "prepared")
      ? asked === undefined
        ? {}
        : { prepared: asked }
      : { prepared: named() }),
    url,
  });
  const db = connect(pool, { schema: app }) as unknown as NamedBench<S>["db"];
  const others: DriverPool[] = [];
  await db.connected;
  return {
    db,
    pool,
    admin,
    schemaName,
    url,
    plain() {
      const other = open({
        max: 1,
        ...(fresh === undefined ? { searchPath: schemaName } : {}),
        url: base,
      });
      others.push(other);
      return connect(other, { schema: app }) as unknown as Connected<S, undefined>;
    },
    async close() {
      // `connect(pool)` does not own a pool the caller opened, so `db.close()` leaves it open.
      // An unclosed pool keeps its connections until the idle timeout, which holds the
      // connections of the files that follow in the same process.
      await db.close();
      await pool.close();
      for (const other of others) await other.close();
      if (fresh === undefined) await admin.unsafe(`drop schema if exists ${schemaName} cascade`);
      await admin.end({ timeout: 5 });
      await fresh?.close();
    },
  };
}
