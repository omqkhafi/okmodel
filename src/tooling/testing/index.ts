/**
 * `okmodel/testing`: a real database, factories, query counts, and the
 * isolation check (spec §20, D199).
 *
 * The database is never mocked. Pass a driver pool from `open()`.
 */

import type { Catalog } from "../../contracts/catalog/types.js";
import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import type { DriverPool } from "../../contracts/driver.js";
import type { TemplateTicket } from "../../adapters/pg/pglite-template.js";
import { catalogHash } from "../../contracts/catalog/document.js";
import { renderCatalog } from "../../dialects/pg/ddl.js";
import { createClient } from "../../runtime/client.js";
import { dropAppliedCatalog } from "./cleanup.js";
import { testingObjectConflict } from "./conflict.js";
import type { Connected } from "../../runtime/types.js";
import { attachHost, bindFactories, type FactoryHost, type TableFactory } from "./factories.js";
import { readFacts, type TestingSchema } from "./facts.js";
import { isolation as runIsolation, type IsolationReport } from "./isolation.js";
import { rng } from "./random.js";
import { isTransactionControl, record } from "./record.js";

/** Options for {@link testing}. */
export type TestingOptions<S extends TestingSchema = TestingSchema> = {
  /** A `schema()` value. The driver is the first argument, as it is for `connect`. */
  readonly schema: S;
  /**
   * Seed for factory generators.
   *
   * The default is `1`. The same seed replays the same values.
   */
  readonly seed?: number;
  /**
   * Apply the schema's catalog before connecting.
   *
   * The default is true, for an empty test database. `okm seed` passes false:
   * the target already has its schema.
   */
  readonly migrate?: boolean;
};

/**
 * What a factory definition may call.
 *
 * Re-exported so a seed file can name the argument.
 */
export type { FactoryContext, TableFactory } from "./factories.js";
export type { IsolationReport } from "./isolation.js";

/** Definitions passed to {@link Testing.factories}. */
export type FactoryDefinitions = {
  readonly [table: string]: (
    context: import("./factories.js").FactoryContext,
  ) => Readonly<Record<string, unknown>>;
};

/**
 * A connected test database.
 *
 * @typeParam S - Schema passed to {@link testing}
 */
export type Testing<S extends TestingSchema = TestingSchema> = {
  /** The client. `close` on the harness closes this pool. */
  readonly db: Connected<S>;
  /**
   * Builds factories for the named tables.
   *
   * @param definitions - One function per table
   * @returns `create`, `createMany`, and `with` for each table
   */
  factories<const D extends FactoryDefinitions>(
    definitions: D,
  ): { readonly [K in keyof D]: TableFactory };
  /**
   * Fails when `run` sends a different number of statements than `count`.
   *
   * Transaction control is not counted. The error lists the statements that were.
   *
   * @param count - Expected statements
   * @param run - The work to count
   */
  expectQueries(count: number, run: () => Promise<unknown>): Promise<void>;
  /**
   * Runs the cross-tenant check.
   *
   * @returns Checked tenant tables and views, and skipped global objects
   */
  isolation(): Promise<IsolationReport>;
  /**
   * Drops the objects this harness applied, then closes the client and the pool.
   *
   * `migrate: false` drops nothing. A drop the database rejects is reported
   * after the pool is closed, and a later failure does not replace it.
   */
  close(): Promise<void>;
};

/**
 * Opens `options.schema` on `driver` and returns the test harness.
 *
 * The driver is first, then the options, the same order as `connect`. A schema
 * in the first position is OKM1120.
 *
 * @typeParam S - Schema
 * @param driver - A driver pool from `open()`, or a promise of one
 * @param options - Schema, seed, and whether to apply the catalog
 * @returns The harness
 */
export async function testing<const S extends TestingSchema>(
  driver: DriverPool | Promise<DriverPool>,
  options: TestingOptions<S>,
): Promise<Testing<S>> {
  if (isSchemaFirst(driver)) {
    throw new OkmError(
      "OKM1120",
      "testing() takes the driver first and the schema in the options.",
      { fix: { summary: "Pass testing(open(), { schema, seed })." } },
    );
  }
  if (typeof options !== "object" || options === null) {
    throw new OkmError("OKM1120", "testing() needs an options object that names a schema.", {
      fix: { summary: "Pass testing(open(), { schema })." },
    });
  }
  if ("driver" in options) {
    throw new OkmError("OKM1120", "testing() does not take `driver` in the options.", {
      fix: { summary: "Pass testing(open(), { schema, seed }). The driver is the first argument." },
    });
  }
  closedKeys("testing()", options, ["schema", "seed", "migrate"]);
  if (options.schema === undefined) {
    throw new OkmError("OKM1120", "testing() needs a schema.", {
      fix: { summary: "Pass testing(open(), { schema })." },
    });
  }
  const schema = options.schema;
  if (options.migrate !== undefined && typeof options.migrate !== "boolean") {
    refuseValue("testing()", "the option `migrate`", options.migrate, "Pass true or false.");
  }
  if (options.seed !== undefined && !Number.isInteger(options.seed)) {
    refuseValue("testing()", "the option `seed`", options.seed, "Pass seed: 1, a whole number.");
  }
  const seed = options.seed ?? 1;
  const pool = await driver;
  if (!isDriverPool(pool)) {
    throw new OkmError("OKM1120", "testing() takes a driver pool from open().", {
      fix: { summary: "Pass testing(open(), { schema, seed })." },
    });
  }
  const applied = options.migrate !== false;
  if (applied) {
    const names = declaredExtensions(schema.catalog);
    await prepareExtensions(pool, names);
    await refuseInstalledExtensions(pool, names);
    const ticket = await claimTemplate(pool, schema.catalog, names);
    if (ticket?.dump === undefined) {
      try {
        await applyCatalog(pool, schema.catalog);
        await ticket?.publish();
      } catch (error) {
        ticket?.abandon();
        throw error;
      }
    }
  }
  const recording = record(pool);
  const db = createClient(schema, recording.pool, { ownsPool: true });
  await db.connected;
  const facts = new Map(readFacts(schema).map((item) => [item.name, item]));
  const host: FactoryHost = {
    schema,
    db: db as Connected<TestingSchema>,
    pool: recording.pool,
    facts,
    rng: rng(seed),
    cache: new Map(),
    created: new Map(),
    definitions: new Map(),
  };
  const harness: Testing<S> = {
    db,
    factories(definitions) {
      return bindFactories(host, definitions) as {
        readonly [K in keyof typeof definitions]: TableFactory;
      };
    },
    async expectQueries(count, run) {
      if (!Number.isInteger(count) || count < 0) {
        throw new OkmError(
          "invalid",
          `expectQueries needs a non-negative integer, got ${String(count)}.`,
          {
            fix: { summary: "Pass the number of statements the call should send." },
          },
        );
      }
      const from = recording.log.length;
      await run();
      const counted = recording.log.slice(from).filter((item) => !isTransactionControl(item.text));
      if (counted.length === count) return;
      const noun = count === 1 ? "query" : "queries";
      const text = counted.map((item) => item.text).join("\n");
      throw new OkmError(
        "invalid",
        `expected ${String(count)} ${noun}, ran ${String(counted.length)}\n${text}`,
        {
          fix: {
            summary: "The statements above were counted. Transaction control is not counted.",
          },
        },
      );
    },
    isolation: () => runIsolation(host),
    async close() {
      let dropError: OkmError | undefined;
      if (applied) {
        try {
          dropError = await dropAppliedCatalog(recording.pool, schema.catalog);
        } catch (error) {
          dropError = error instanceof OkmError ? error : OkmError.from(error);
        }
      }
      let closeError: unknown;
      try {
        await db.close();
      } catch (error) {
        closeError = error;
      }
      if (dropError !== undefined) throw dropError;
      if (closeError !== undefined) throw closeError;
    },
  };
  attachHost(harness, host);
  return harness;
}

/**
 * Turns a duplicate-table or duplicate-object failure into OKM1894.
 *
 * Other failures stay as the driver raised them. The name comes from the
 * statement the harness just sent.
 *
 * @param error - Rejection from `pool.execute`
 * @param statement - The catalog statement that failed
 * @returns The OKM error, or `undefined` when this is not that conflict
 */
function harnessConflict(error: unknown, statement: string): OkmError | undefined {
  const sqlstate = sqlstateOf(error);
  const object = createdObject(statement);
  if (sqlstate === "23505" && catalogRace(error)) {
    const name = object?.name ?? detailName(error);
    if (name === undefined) return undefined;
    const kind = object?.kind ?? (errorField(error, "table") === "pg_class" ? "table" : "type");
    return asConflict(kind, name);
  }
  if (sqlstate !== "42P07" && sqlstate !== "42710") return undefined;
  if (object === undefined) return undefined;
  return asConflict(object.kind, object.name);
}

function asConflict(kind: "table" | "extension" | "type", name: string): OkmError | undefined {
  try {
    testingObjectConflict(kind, name);
  } catch (conflict) {
    if (conflict instanceof OkmError) return conflict;
  }
  return undefined;
}

function catalogRace(error: unknown): boolean {
  const table = errorField(error, "table");
  const constraint = errorField(error, "constraint");
  return (
    table === "pg_type" ||
    table === "pg_class" ||
    constraint.startsWith("pg_type_") ||
    constraint.startsWith("pg_class_")
  );
}

function detailName(error: unknown): string | undefined {
  const match = /=\(([^,)]+)/.exec(errorField(error, "detail"));
  const name = match?.[1]?.trim();
  return name !== undefined && name.length > 0 ? name : undefined;
}

function errorField(error: unknown, key: string): string {
  if (typeof error !== "object" || error === null || !(key in error)) return "";
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function createdObject(
  statement: string,
): { readonly kind: "table" | "extension" | "type"; readonly name: string } | undefined {
  const text = statement.trimStart();
  const extension = /^create extension\s+/i.exec(text);
  if (extension !== null) {
    const name = readIdent(text.slice(extension[0].length));
    return name === undefined ? undefined : { kind: "extension", name: name.value };
  }
  const type = /^create type\s+/i.exec(text);
  if (type !== null) {
    const name = qualifiedIdent(text.slice(type[0].length));
    return name === undefined ? undefined : { kind: "type", name };
  }
  const table = /^create table\s+/i.exec(text);
  if (table === null) return undefined;
  const name = qualifiedIdent(text.slice(table[0].length));
  return name === undefined ? undefined : { kind: "table", name };
}

function qualifiedIdent(text: string): string | undefined {
  const first = readIdent(text);
  if (first === undefined) return undefined;
  const rest = text.slice(first.consumed);
  if (!rest.startsWith(".")) return first.value;
  const second = readIdent(rest.slice(1));
  return second?.value;
}

function readIdent(
  text: string,
): { readonly value: string; readonly consumed: number } | undefined {
  if (text.startsWith('"')) {
    let value = "";
    for (let index = 1; index < text.length; index += 1) {
      const char = text[index];
      if (char !== '"') {
        value += char ?? "";
        continue;
      }
      if (text[index + 1] === '"') {
        value += '"';
        index += 1;
        continue;
      }
      return { value, consumed: index + 1 };
    }
    return undefined;
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text);
  if (match === null) return undefined;
  return { value: match[0], consumed: match[0].length };
}

/**
 * Names the extensions a catalog declares, in sorted order.
 *
 * @param catalog - Schema catalog
 * @returns Extension names
 */
function declaredExtensions(catalog: Catalog): readonly string[] {
  const names: string[] = [];
  for (const object of catalog.objects) {
    if (object.kind === "extension") names.push(object.identity.name);
  }
  return names.sort();
}

/**
 * A `schema()` value passed where the driver belongs.
 *
 * The check is the schema's shape against the driver's. A promise is a driver
 * until it resolves. The old call, schema first, is refused here.
 *
 * @param value - The first argument
 * @returns True when the value is a schema rather than a pool
 */
function isSchemaFirst(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (typeof (value as { then?: unknown }).then === "function") return false;
  const record = value as {
    readonly tables?: unknown;
    readonly catalog?: unknown;
    readonly execute?: unknown;
  };
  return (
    Array.isArray(record.tables) &&
    record.catalog !== null &&
    typeof record.catalog === "object" &&
    typeof record.execute !== "function"
  );
}

/**
 * A pool from `open()`.
 *
 * @param value - What the first argument resolved to
 * @returns True when it can execute and close
 */
function isDriverPool(value: unknown): value is DriverPool {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as DriverPool).execute === "function" &&
    typeof (value as DriverPool).close === "function"
  );
}

/**
 * Asks a PGlite pool to load the contrib bundles this catalog declares.
 *
 * Other drivers do not have the hook. A missing bundle is skipped here;
 * `CREATE EXTENSION` still fails when the server cannot install it.
 *
 * @param pool - Driver from `open()`
 * @param names - Extension names the catalog declares
 */
async function prepareExtensions(pool: DriverPool, names: readonly string[]): Promise<void> {
  const prepare = (pool as { prepareExtensions?: (names: readonly string[]) => Promise<void> })
    .prepareExtensions;
  if (prepare !== undefined && names.length > 0) await prepare(names);
}

/**
 * Refuses a declared extension that is already installed, before anything is created.
 *
 * {@link Testing.close} drops what the catalog declares, with `cascade`, so the harness only
 * takes a database where it creates every extension itself.
 *
 * @param pool - Driver from `open()`
 * @param names - Extension names the catalog declares
 * @throws OkmError OKM1894
 */
async function refuseInstalledExtensions(
  pool: DriverPool,
  names: readonly string[],
): Promise<void> {
  if (names.length === 0) return;
  const placeholders = names.map((_, index) => `$${String(index + 1)}`).join(", ");
  const installed = await pool.execute(
    `select extname from pg_extension where extname in (${placeholders}) order by extname`,
    names,
  );
  const name = installed.rows[0]?.[0];
  if (typeof name === "string") testingObjectConflict("extension", name);
}

/**
 * Claims the process's prepared template for this catalog on a PGlite pool.
 *
 * The key is the catalog hash and the extension set. The adapter keeps a dump only for a key
 * claimed twice, and at most three dumps, because a dump is about 40 MB. It keeps them in
 * the module that imports PGlite, so two PGlite builds in one process never share one. Other
 * drivers do not have the hook and apply the catalog every time.
 *
 * @param pool - Driver from `open()`
 * @param catalog - Schema catalog about to be applied
 * @param names - Extension names the catalog declares
 * @returns The ticket, or `undefined` when this pool takes no part
 */
async function claimTemplate(
  pool: DriverPool,
  catalog: Catalog,
  names: readonly string[],
): Promise<TemplateTicket | undefined> {
  const prepare = (
    pool as { prepareTemplate?: (key: string) => Promise<TemplateTicket | undefined> }
  ).prepareTemplate;
  return prepare?.(`${catalogHash(catalog)}:${names.join(",")}`);
}

/**
 * Applies the catalog's DDL, then populates its materialized views.
 *
 * @param pool - Driver pool that receives the statements
 * @param catalog - Schema catalog
 */
async function applyCatalog(pool: DriverPool, catalog: Catalog): Promise<void> {
  for (const rendered of renderCatalog(catalog, "public")) {
    if (rendered.trim().length === 0) continue;
    // An extension another session installed meanwhile must fail here, not be adopted: close()
    // would drop it.
    const statement = rendered.replace(/^create extension if not exists /, "create extension ");
    try {
      await pool.execute(statement);
    } catch (error) {
      const conflict = harnessConflict(error, statement);
      if (conflict !== undefined) throw conflict;
      throw error;
    }
  }
  // Materialized views are created WITH NO DATA. A later refresh:
  // "concurrently" needs one plain populate first (B-34).
  await populateMaterializedViews(pool, catalog);
}

function sqlstateOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("sqlstate" in error && typeof error.sqlstate === "string") return error.sqlstate;
  if ("code" in error && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)) {
    return error.code;
  }
  return undefined;
}

/**
 * Plain-populates every materialized view after catalog apply.
 *
 * Creation is `WITH NO DATA`. `refresh: "concurrently"` then fails with
 * "not populated" until one non-concurrent refresh has run (B-34).
 *
 * @param pool - Driver pool that just received the catalog DDL
 * @param catalog - Schema catalog
 */
async function populateMaterializedViews(pool: DriverPool, catalog: Catalog): Promise<void> {
  for (const object of catalog.objects) {
    if (object.kind !== "materializedView") continue;
    const name = object.identity.name.replaceAll('"', '""');
    await pool.execute(`refresh materialized view "${name}"`);
  }
}
