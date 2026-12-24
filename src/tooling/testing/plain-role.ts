/**
 * The role a `testing()` client runs as under row security
 * (decision:testing-runs-a-plain-role-and-applies-the-planner-steps).
 *
 * The login that applied the catalog owns the tables, so row security does not bind it. The
 * harness makes a role that owns nothing, grants it what an application role holds, and runs
 * every connection of its client under `SET ROLE`.
 */

import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";
import type {
  DriverConnection,
  DriverPool,
  ExecuteOptions,
  Statement,
  WireValue,
} from "../../contracts/driver.js";
import {
  identitySequence,
  qualify,
  rlsStateOf,
  rlsTables,
  routineSchema,
} from "../../dialects/pg/ddl.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { homeOfObject } from "../migrate/namespaces.js";

/** The role of one harness, and the pool whose connections run as it. */
export type PlainRole = {
  /** Every connection runs `set role` before use and `reset role` before release. */
  readonly pool: DriverPool;
  /** Drops what the role holds, then the role. Run it after the catalog is dropped. */
  drop(): Promise<void>;
};

/** The catalog schema. A table or a function may declare its own. */
const SCHEMA = "public";

/** Named statements run on a connection of their own, which would not hold the role. */
const NAMED = Symbol.for("okm.statements");
const DISCARD = Symbol.for("okmodel.connection.discard");

/**
 * Makes the role for one harness.
 *
 * @param login - The pool the caller passed. It stays the login
 * @param catalog - The catalog that was just applied
 * @returns The role, or `undefined` when no table has row security, the pool cannot reserve a
 *   connection, or the login may not create roles
 */
export async function plainRole(
  login: DriverPool,
  catalog: Catalog,
): Promise<PlainRole | undefined> {
  if (login.reserve === undefined || !hasRowSecurity(catalog)) return undefined;
  const allowed = await login.execute(
    "select (rolcreaterole or rolsuper)::text from pg_roles where rolname = current_user",
  );
  if (allowed.rows[0]?.[0] !== "true") return undefined;
  // Roles belong to the server, not the database, so each harness needs its own name.
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const name = `okm_testing_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const role = quoteIdent(name);
  await login.execute(`create role ${role} nologin nosuperuser nobypassrls`);
  const drop = async (): Promise<void> => {
    await login.execute(`drop owned by ${role}`);
    await login.execute(`drop role ${role}`);
  };
  try {
    await login.execute(`grant ${role} to current_user`);
    for (const sql of grants(catalog, role)) await login.execute(sql);
  } catch (error) {
    await drop().catch(() => undefined);
    throw error;
  }
  return { pool: asRole(login, role), drop };
}

/** True when the catalog enables row security on a table. */
function hasRowSecurity(catalog: Catalog): boolean {
  return [...rlsTables(catalog.objects)].some((table) => rlsStateOf(catalog.objects, table).enable);
}

/**
 * What an application role holds on the catalog, and nothing on the signing keys.
 *
 * The roles that policies name in `to` are granted to it, so those policies apply.
 */
function grants(catalog: Catalog, role: string): readonly string[] {
  const schemas = new Set<string>();
  const tables: string[] = [];
  const views: string[] = [];
  const sequences: string[] = [];
  const routines: string[] = [];
  const members = new Set<string>();
  const add = (list: string[], object: CatalogObject, name: string): void => {
    const schema = homeOfObject(object) ?? SCHEMA;
    schemas.add(schema);
    list.push(qualify(schema, name));
  };
  for (const object of catalog.objects) {
    if (object.owner === "external" || object.owner === "ignored") continue;
    if (object.kind === "table") {
      if (object.identity.name !== "okm_session_keys") add(tables, object, object.identity.name);
    } else if (object.kind === "view" || object.kind === "materializedView") {
      add(views, object, object.identity.name);
    } else if (object.kind === "sequence") {
      if (!identitySequence(object, catalog)) add(sequences, object, object.identity.name);
    } else if (object.kind === "function") {
      const schema = routineSchema(object.identity.namespace, SCHEMA);
      schemas.add(schema);
      routines.push(
        `${qualify(schema, object.identity.name)}(${object.identity.argTypes.join(", ")})`,
      );
    } else if (object.kind === "policy") {
      for (const name of object.definition.roles ?? []) {
        if (name.toLowerCase() !== "public") members.add(name);
      }
    }
  }
  const on = (privileges: string, kind: string, list: readonly string[]): readonly string[] =>
    list.length === 0 ? [] : [`grant ${privileges} on ${kind} ${list.join(", ")} to ${role}`];
  return [
    ...on("usage", "schema", [...schemas].map(quoteIdent)),
    ...on("select, insert, update, delete", "table", tables),
    ...on("select", "table", views),
    ...on("usage, select", "sequence", sequences),
    ...on("execute", "routine", routines),
    ...[...members].map((name) => `grant ${quoteIdent(name)} to ${role}`),
  ];
}

/** `login`, with every connection it hands out under `role`. */
function asRole(login: DriverPool, role: string): DriverPool {
  const take = async (): Promise<DriverConnection> => {
    const connection = await login.reserve!();
    try {
      await connection.execute(`set role ${role}`);
    } catch (error) {
      await connection.release();
      throw error;
    }
    return held(connection);
  };
  const once = async <T>(run: (connection: DriverConnection) => Promise<T>): Promise<T> => {
    const connection = await take();
    try {
      return await run(connection);
    } finally {
      await connection.release();
    }
  };
  // No `stream`: the pool's own would run as the login, and the runtime pages through `execute`.
  const pool: DriverPool = {
    capabilities: login.capabilities,
    execute: (text, params, options) =>
      once((connection) => connection.execute(text, params, options)),
    batch: (statements, options) => once((connection) => connection.batch(statements, options)),
    reserve: take,
    stats: () => login.stats(),
    close: () => login.close(),
    ...(login.describe !== undefined
      ? { describe: (text: string, params?: readonly WireValue[]) => login.describe!(text, params) }
      : {}),
    ...(login.listen !== undefined
      ? {
          listen: (channel: string, onNotify: (payload: string) => void) =>
            login.listen!(channel, onNotify),
        }
      : {}),
    ...(login.cancel !== undefined ? { cancel: () => login.cancel!() } : {}),
    ...(login.outcome !== undefined
      ? { outcome: (id: string, timeout: number) => login.outcome!(id, timeout) }
      : {}),
  };
  for (const key of Object.getOwnPropertySymbols(login)) {
    if (key === NAMED) continue;
    Object.defineProperty(pool, key, Object.getOwnPropertyDescriptor(login, key)!);
  }
  return pool;
}

/**
 * A reserved connection that is under the harness role.
 *
 * Release rolls back a transaction left open, then runs `reset role`, so the caller's pool gets
 * the connection back as the login. A connection the runtime discards is only released.
 */
function held(connection: DriverConnection): DriverConnection {
  let open = false;
  let discarded = false;
  const track = (text: string): void => {
    const sql = text.trimStart().toLowerCase();
    if (/^(begin|start\s+transaction)\b/.test(sql)) open = true;
    else if (/^(commit|end|rollback(?!\s+(work\s+|transaction\s+)?to\b))\b/.test(sql)) open = false;
  };
  const reset = async (): Promise<void> => {
    if (open) await connection.execute("rollback");
    await connection.execute("reset role");
  };
  const wrapped: DriverConnection = {
    execute(text: string, params?: readonly WireValue[], options?: ExecuteOptions) {
      track(text);
      return connection.execute(text, params, options);
    },
    batch: (statements: readonly Statement[], options?: ExecuteOptions) =>
      connection.batch(statements, options),
    async release() {
      try {
        if (!discarded) {
          await reset().catch(async () => {
            open = true;
            await reset().catch(() => undefined);
          });
        }
      } finally {
        await connection.release();
      }
    },
    ...(connection.cancel !== undefined ? { cancel: () => connection.cancel?.() } : {}),
  };
  const discard: unknown = Reflect.get(connection, DISCARD);
  if (typeof discard === "function") {
    Object.defineProperty(wrapped, DISCARD, {
      configurable: true,
      value: () => {
        discarded = true;
        (discard as () => void).call(connection);
      },
    });
  }
  return wrapped;
}
