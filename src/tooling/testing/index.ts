/**
 * `okmodel/testing`: a real database, factories, query counts, and the
 * isolation check (spec §20, D199).
 *
 * The database is never mocked. Pass a driver pool from `open()`.
 */

import {
  CATALOG_VERSION,
  type Catalog,
  type CatalogObject,
} from "../../contracts/catalog/types.js";
import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import type { DriverPool } from "../../contracts/driver.js";
import type { TemplateTicket } from "../../adapters/pg/pglite-template.js";
import { catalogHash } from "../../contracts/catalog/document.js";
import type { SchemaSession } from "../../dialects/pg/session-slot.js";
import { createClient } from "../../runtime/client.js";
import type { SessionContext, SessionValues } from "../../runtime/session/index.js";
import { declaredPlacement, placeCatalog } from "../../dialects/pg/place-catalog.js";
import { catalogNamespaces } from "../migrate/namespaces.js";
import { dropAppliedCatalog } from "./cleanup.js";
import { testingObjectConflict } from "./conflict.js";
import type { Connected, SchemaSessionOf } from "../../runtime/types.js";
import { sessionKeySql } from "../migrate/session-keys.js";
import { attachHost, bindFactories, type FactoryHost, type TableFactory } from "./factories.js";
import { readFacts, type TestingSchema } from "./facts.js";
import { isolation as runIsolation, type IsolationReport } from "./isolation.js";
import { plainRole, type PlainRole } from "./plain-role.js";
import { rng } from "./random.js";
import { isScopePrelude, isTransactionControl, record } from "./record.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let planModule: Promise<typeof import("../migrate/plan.js")> | undefined;
let generatedPrintModule:
  | Promise<typeof import("../../dialects/pg/generated-print.js")>
  | undefined;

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
  /**
   * The caller `db`, the factories, and `isolation()` act as, typed like the argument of
   * `db.with()`. A later `db.with()` adds to it. Needs `schema({ session })`.
   */
  readonly with?: WithOf<S>;
};

/** What `db.with()` takes for `S`. `never` when the schema has no session. */
type WithOf<S> = SchemaSessionOf<S> extends SessionContext<infer M> ? SessionValues<M> : never;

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
  readonly db: Connected<S, SchemaSessionOf<S>>;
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
   * Drops the objects this harness applied and the role it made, then closes the client and
   * the pool.
   *
   * `migrate: false` drops nothing. A drop the database rejects is reported
   * after the pool is closed, and a later failure does not replace it.
   */
  close(): Promise<void>;
};

/**
 * Opens `options.schema` on `driver` and returns the test harness.
 *
 * It applies the statements a fresh migration applies, and writes the keys of a signed
 * session. The client uses `schema({ session })`. When a table has row security and the login
 * may create roles, the client runs as a role made for this harness, which owns nothing. The
 * pool you passed stays the login.
 *
 * The driver is first, then the options, the same order as `connect`. A schema
 * in the first position is OKM1120.
 *
 * @typeParam S - Schema
 * @param driver - A driver pool from `open()`, or a promise of one
 * @param options - Schema, seed, whether to apply the catalog, and the `with` values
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
  closedKeys("testing()", options, ["schema", "seed", "migrate", "with"]);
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
  const session = (schema as { readonly session?: SchemaSession & Partial<SessionContext> })
    .session;
  if (options.with !== undefined && typeof session?.hook !== "function") {
    throw new OkmError("OKM1120", "testing() takes `with` for a schema with a session.", {
      fix: { summary: "Pass sessionSettings() to schema({ session }), or remove `with`." },
    });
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
    // A generated expression written with a helper is held until it is printed. Print it before
    // placement reads the text and the template key hashes it, as `okm` does when it loads a schema.
    const { sealGenerated } = await (generatedPrintModule ??=
      import("../../dialects/pg/generated-print.js"));
    sealGenerated(schema.catalog);
  }
  // Each table in the schema its `namespace` names, as `okm migrate apply` places it.
  const declared = declaredPlacement(schema);
  const catalog = placeCatalog(
    schema.catalog,
    "public",
    new Map(),
    declared.functions,
    declared.tables,
  );
  // The schemas the harness creates, and so the ones it drops when they are empty.
  let made: readonly string[] = [];
  if (applied) {
    const names = declaredExtensions(catalog);
    await prepareExtensions(pool, names);
    await refuseInstalledExtensions(pool, names);
    const ticket = await claimTemplate(pool, catalog, names);
    // A template starts from an empty database, so it made every one of them.
    made = catalogNamespaces(catalog, "public").slice(1);
    if (ticket?.dump === undefined) {
      try {
        made = await missingSchemas(pool, made);
        await applyCatalog(pool, catalog, made);
        await ticket?.publish();
      } catch (error) {
        ticket?.abandon();
        throw error;
      }
    }
  }
  let role: PlainRole | undefined;
  let recording: ReturnType<typeof record>;
  let root: Connected<S, SessionContext>;
  let db: Testing<S>["db"];
  try {
    if (applied) {
      await writeSessionKeys(pool, session);
      role = await plainRole(pool, catalog);
    }
    recording = record(role?.pool ?? pool);
    root = createClient(schema, recording.pool, {
      ownsPool: true,
      // The harness role stands in for the session's own.
      ...(role !== undefined && session?.hook !== undefined
        ? { session: { ...(session as SessionContext), role: undefined } as never }
        : {}),
    }) as unknown as Connected<S, SessionContext>;
    await root.connected;
    // The row-security check runs here, so it is not a query of the test.
    if (role !== undefined) await (root as { "~rls"?: () => Promise<void> })["~rls"]?.();
    db = (options.with === undefined
      ? root
      : root.with(options.with as never)) as unknown as Testing<S>["db"];
  } catch (error) {
    if (applied) await dropAppliedCatalog(pool, catalog, made);
    await role?.drop().catch(() => undefined);
    throw error;
  }
  const facts = new Map(readFacts(schema).map((item) => [item.name, item]));
  const host: FactoryHost = {
    schema,
    db: db as Connected<TestingSchema>,
    pool,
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
      const counted = recording.log
        .slice(from)
        .filter((item) => !isTransactionControl(item.text) && !isScopePrelude(item.text));
      if (counted.length === count) return;
      const noun = count === 1 ? "query" : "queries";
      const text = counted.map((item) => item.text).join("\n");
      throw new OkmError(
        "invalid",
        `expected ${String(count)} ${noun}, ran ${String(counted.length)}\n${text}`,
        {
          fix: {
            summary:
              "The statements above were counted. Transaction control and the set_config prelude are not.",
          },
        },
      );
    },
    isolation: () => runIsolation(host),
    async close() {
      let dropError: OkmError | undefined;
      if (applied) {
        try {
          // As the login: the harness role may not drop. Without a role, the log sees it.
          dropError = await dropAppliedCatalog(
            role === undefined ? recording.pool : pool,
            catalog,
            made,
          );
        } catch (error) {
          dropError = error instanceof OkmError ? error : OkmError.from(error);
        }
      }
      try {
        await role?.drop();
      } catch (error) {
        dropError ??= OkmError.from(error);
      }
      let closeError: unknown;
      try {
        await root.close();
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

function asConflict(kind: Created, name: string): OkmError | undefined {
  // Only these have OKM1894. Another kind keeps the driver's error.
  if (kind !== "table" && kind !== "extension" && kind !== "type") return undefined;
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

type Created = Exclude<CatalogObject["kind"], "column" | "constraint" | "index">;

const CREATE: readonly (readonly [RegExp, Created])[] = [
  [/^create extension\s+/i, "extension"],
  [/^create (?:type|domain)\s+/i, "type"],
  [/^create (?:unlogged )?table\s+/i, "table"],
  [/^create view\s+/i, "view"],
  [/^create materialized view\s+/i, "materializedView"],
  [/^create sequence\s+/i, "sequence"],
  [/^create (?:function|procedure)\s+/i, "function"],
  [/^create event trigger\s+/i, "eventTrigger"],
];

function createdObject(
  statement: string,
): { readonly kind: Created; readonly name: string } | undefined {
  const text = statement.trimStart();
  for (const [head, kind] of CREATE) {
    const match = head.exec(text);
    if (match === null) continue;
    const name = qualifiedIdent(text.slice(match[0].length));
    return name === undefined ? undefined : { kind, name };
  }
  return undefined;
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
 * The schemas of `names` that the database does not have.
 *
 * @param pool - Driver from `open()`
 * @param names - Schemas the catalog declares objects in, besides `public`
 * @returns The ones the apply creates
 */
async function missingSchemas(
  pool: DriverPool,
  names: readonly string[],
): Promise<readonly string[]> {
  if (names.length === 0) return names;
  const placeholders = names.map((_, index) => `$${String(index + 1)}`).join(", ");
  const found = await pool.execute(
    `select nspname from pg_namespace where nspname in (${placeholders})`,
    names,
  );
  const present = new Set(found.rows.map((row) => row[0]));
  return names.filter((name) => !present.has(name));
}

/**
 * Applies the statements a fresh migration of the catalog applies.
 *
 * A failure drops what the earlier statements created, and nothing else.
 *
 * @param pool - Driver pool that receives the statements
 * @param catalog - Placed catalog
 * @param schemas - Schemas the apply creates
 */
async function applyCatalog(
  pool: DriverPool,
  catalog: Catalog,
  schemas: readonly string[],
): Promise<void> {
  const { planMigration } = await (planModule ??= import("../migrate/plan.js"));
  const plan = planMigration({
    before: { version: CATALOG_VERSION, objects: [] },
    after: catalog,
    name: "testing",
    placed: true,
  });
  const made = new Set<string>();
  for (const step of plan.steps) {
    // An extension another session installed meanwhile must fail here, not be adopted: close()
    // would drop it.
    const statement = step.sql.replace(/^create extension if not exists /, "create extension ");
    try {
      await pool.execute(statement);
    } catch (error) {
      await dropAppliedCatalog(pool, catalog, schemas, (object) => wasMade(made, object));
      const conflict = harnessConflict(error, statement);
      if (conflict !== undefined) throw conflict;
      throw error;
    }
    const object = createdObject(statement);
    if (object !== undefined) made.add(`${object.kind}:${object.name}`);
  }
}

/** Whether a create statement that ran made this object, or the relation it belongs to. */
function wasMade(made: ReadonlySet<string>, object: CatalogObject): boolean {
  const identity = object.identity;
  if (!("parent" in identity)) {
    return "name" in identity && made.has(`${object.kind}:${identity.name}`);
  }
  return ["table", "view", "materializedView"].some((kind) =>
    made.has(`${kind}:${identity.parent.name}`),
  );
}

/**
 * Writes the key rows of a signed session, in one transaction.
 *
 * @param pool - The login's pool
 * @param session - `schema({ session })`
 */
async function writeSessionKeys(
  pool: DriverPool,
  session: SchemaSession | undefined,
): Promise<void> {
  if (session?.keys === undefined) return;
  await pool.batch(sessionKeySql("public", session.keys()).map((text) => ({ text })));
}

function sqlstateOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("sqlstate" in error && typeof error.sqlstate === "string") return error.sqlstate;
  if ("code" in error && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)) {
    return error.code;
  }
  return undefined;
}
