/**
 * Schema access for `okm roles apply` and `okm roles status`.
 *
 * The migration role needs `CREATE` on the schema, and the application role needs
 * `USAGE`. `apply` grants both, then reads them back. Ownership is separate: the
 * migration role has to own the schema before it grants on it to other roles
 * (OKM1825). A schema already owned by the migration role is left alone. A schema
 * owned by the admin role or by `pg_database_owner` moves only with
 * `--transfer-schema-ownership` or a yes at the terminal. A schema owned by anyone
 * else is never touched.
 */

import type { DriverPool } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { ask } from "../prompt.js";
import { ensureSetOption } from "./set-option.js";

type Run = Pick<DriverPool, "execute">;
type Privilege = "USAGE" | "CREATE";

/** What one role holds on one schema. Ownership counts as every privilege. */
export type SchemaFacts = {
  readonly schema: string;
  readonly exists: boolean;
  readonly owner: string;
  readonly privileges: readonly Privilege[];
};

/** One `roles apply` run's view of the schema. */
export type SchemaRequest = {
  readonly schema: string;
  readonly migrate: string;
  /**
   * The app role, which gets `USAGE`. Empty for a schema a table's `namespace` option names:
   * there the app role's `USAGE` follows the grants it holds on the tables.
   */
  readonly app: string;
  /** `--transfer-schema-ownership`. */
  readonly transfer: boolean;
  /** Whether stdin is a terminal. */
  readonly terminal: boolean;
  /** Variable name for the command that is printed. */
  readonly adminEnv: string;
  /** Asks one question. Tests pass a stub. */
  readonly prompt?: (question: string) => Promise<string>;
};

type Admin = {
  readonly name: string;
  readonly superuser: boolean;
  /** A superuser, or the schema owner, or a member of it (`pg_database_owner` is the database owner). */
  readonly acts: boolean;
};

/**
 * Reads what `role` holds on `schema`.
 *
 * @param run - Connection
 * @param schema - Schema name
 * @param role - Role name
 * @returns Facts. `exists` is false when the schema is missing
 */
export async function schemaFacts(run: Run, schema: string, role: string): Promise<SchemaFacts> {
  const found = await run.execute(
    `select o.rolname,
       r.oid is not null and (n.nspowner = r.oid or exists (
         select 1 from aclexplode(n.nspacl) a where a.grantee = r.oid and a.privilege_type = 'USAGE')),
       r.oid is not null and (n.nspowner = r.oid or exists (
         select 1 from aclexplode(n.nspacl) a where a.grantee = r.oid and a.privilege_type = 'CREATE'))
     from pg_namespace n
     join pg_roles o on o.oid = n.nspowner
     left join pg_roles r on r.rolname = $2
     where n.nspname = $1`,
    [schema, role],
  );
  const row = found.rows[0];
  if (row === undefined) return { schema, exists: false, owner: "", privileges: [] };
  const privileges: Privilege[] = [];
  if (truth(row[1])) privileges.push("USAGE");
  if (truth(row[2])) privileges.push("CREATE");
  return { schema, exists: true, owner: String(row[0] ?? ""), privileges };
}

/**
 * Refuses `--transfer-schema-ownership` that cannot be honoured, before any role is created.
 *
 * @param run - Admin connection
 * @param request - The run
 */
export async function checkSchemaRequest(run: Run, request: SchemaRequest): Promise<void> {
  if (!request.transfer) return;
  const facts = await schemaFacts(run, request.schema, request.migrate);
  if (!facts.exists) return;
  const admin = await adminRole(run, facts.owner);
  const kind = ownerKind(facts.owner, admin.name, request.migrate);
  if (kind === "migrate") return;
  if (kind === "other") {
    throw new OkmError(
      "OKM1914",
      `Schema ${request.schema} is owned by ${facts.owner}. --transfer-schema-ownership moves only a schema owned by ${admin.name} or pg_database_owner. Nothing was changed.`,
      {
        kind: "forbidden",
        fix: {
          summary: `Ask ${facts.owner} to run ALTER SCHEMA ${quoteIdent(request.schema)} OWNER TO ${quoteIdent(request.migrate)}, or drop the flag.`,
        },
      },
    );
  }
  if (!admin.acts) {
    throw new OkmError(
      "OKM1914",
      `${admin.name} cannot move ownership of schema ${request.schema}: it is not the owner and not a superuser. Nothing was changed.`,
      {
        kind: "forbidden",
        fix: { summary: "Run okm roles apply as the database owner or a superuser." },
      },
    );
  }
}

/**
 * Gives the migration role `CREATE` and `USAGE` and the app role `USAGE` on the schema, then reads them back.
 *
 * Creates a missing schema owned by the migration role. Does what the admin can
 * do and reports the rest with the command to run. A grant that is not in place
 * afterwards is OKM1825.
 *
 * @param pool - Admin connection pool
 * @param request - The run
 * @returns Report lines, newline terminated
 */
export async function grantSchemaAccess(pool: DriverPool, request: SchemaRequest): Promise<string> {
  const migrate = await schemaFacts(pool, request.schema, request.migrate);
  if (!migrate.exists) return createSchema(pool, request);
  const owner = migrate.owner;
  const admin = await adminRole(pool, owner);
  const kind = ownerKind(owner, admin.name, request.migrate);
  const names = { schema: quoteIdent(request.schema), migrate: quoteIdent(request.migrate) };
  const grantApp =
    request.app === ""
      ? undefined
      : `GRANT USAGE ON SCHEMA ${names.schema} TO ${quoteIdent(request.app)}`;
  if (kind === "other") {
    return lines([
      `schema ${request.schema}: owned by ${owner}, not by ${admin.name} or pg_database_owner. Left unchanged.`,
      ...runAs(`${owner} or a superuser`, [
        `GRANT USAGE, CREATE ON SCHEMA ${names.schema} TO ${names.migrate}`,
        ...(grantApp === undefined ? [] : [grantApp]),
      ]),
    ]);
  }
  const appFacts =
    request.app === "" ? undefined : await schemaFacts(pool, request.schema, request.app);
  const missing = (["USAGE", "CREATE"] as const).filter(
    (item) => !migrate.privileges.includes(item),
  );
  const appMissing = appFacts !== undefined && !appFacts.privileges.includes("USAGE");
  const needed: string[] = [];
  if (missing.length > 0) {
    needed.push(`GRANT ${missing.join(", ")} ON SCHEMA ${names.schema} TO ${names.migrate}`);
  }
  if (appMissing && grantApp !== undefined) needed.push(grantApp);
  const acts = admin.acts;
  const ownerOpen = kind !== "migrate";
  const move = ownerOpen && acts && (await wantsTransfer(request, owner));
  const moveSql = `ALTER SCHEMA ${names.schema} OWNER TO ${names.migrate}`;
  const out: string[] = [];
  const left: string[] = [];
  if (!acts) {
    if (needed.length > 0 || ownerOpen) {
      left.push(
        `schema ${request.schema}: owned by ${owner}. ${admin.name} cannot grant on it.`,
        ...runAs(ownerOpen ? "the database owner or a superuser" : `${owner} or a superuser`, [
          ...needed,
          ...(ownerOpen ? [moveSql] : []),
        ]),
      );
    }
  } else if (needed.length > 0 || move) {
    try {
      await inTransaction(pool, async (run, atomic) => {
        for (const sql of needed) await run.execute(sql);
        if (move) await transferOwnership(run, request, atomic);
      });
    } catch (error) {
      if (readCode(error) !== "42501") throw error;
      left.push(
        `schema ${request.schema}: not changed. PostgreSQL refused: ${error instanceof Error ? error.message : "permission denied"}`,
        ...runAs("a superuser", [...needed, ...(move ? [moveSql] : [])]),
      );
    }
    if (left.length === 0) {
      await verify(pool, request, { migrate: missing, app: appMissing, owner: move });
      if (missing.length > 0) {
        out.push(`schema ${request.schema}: granted ${request.migrate} ${missing.join(", ")}`);
      }
      if (appMissing) out.push(`schema ${request.schema}: granted ${request.app} USAGE`);
      if (move) out.push(`schema ${request.schema}: owner ${owner} -> ${request.migrate}`);
    }
  }
  if (out.length === 0 && left.length === 0) {
    out.push(
      request.app === ""
        ? `schema ${request.schema}: ${request.migrate} has USAGE and CREATE`
        : `schema ${request.schema}: ${request.migrate} has USAGE, CREATE and ${request.app} has USAGE`,
    );
  }
  if (ownerOpen && acts && !move && left.length === 0) left.push(...ownershipLeft(request, owner));
  return lines([...out, ...left]);
}

/**
 * Reads the grants back. A grant that did not land is OKM1825.
 *
 * @param run - Connection
 * @param request - The run
 * @param changed - What the run just granted or moved
 */
export async function verify(
  run: Run,
  request: SchemaRequest,
  changed: {
    readonly migrate: readonly Privilege[];
    readonly app: boolean;
    readonly owner: boolean;
  },
): Promise<void> {
  const migrate = await schemaFacts(run, request.schema, request.migrate);
  const app = request.app === "" ? undefined : await schemaFacts(run, request.schema, request.app);
  const absent: string[] = [];
  for (const item of changed.migrate) {
    if (!migrate.privileges.includes(item)) absent.push(`${request.migrate} ${item}`);
  }
  if (changed.app && app !== undefined && !app.privileges.includes("USAGE")) {
    absent.push(`${request.app} USAGE`);
  }
  if (changed.owner && migrate.owner !== request.migrate) {
    absent.push(`${request.migrate} ownership (owner is ${migrate.owner})`);
  }
  if (absent.length === 0) return;
  throw new OkmError(
    "OKM1825",
    `Schema ${request.schema} still lacks ${absent.join(", ")} after the grant. The statement ran and changed nothing.`,
    {
      kind: "forbidden",
      fix: {
        summary: `Run the grant as the schema owner or a superuser: okm roles status shows what each role holds on ${request.schema}.`,
      },
    },
  );
}

async function createSchema(pool: DriverPool, request: SchemaRequest): Promise<string> {
  const admin = await adminRole(pool, request.migrate);
  const schema = quoteIdent(request.schema);
  const statements = [
    `CREATE SCHEMA ${schema} AUTHORIZATION ${quoteIdent(request.migrate)}`,
    ...(request.app === ""
      ? []
      : [`GRANT USAGE ON SCHEMA ${schema} TO ${quoteIdent(request.app)}`]),
  ];
  const canCreate =
    admin.superuser ||
    truth(
      (
        await pool.execute(
          "select has_database_privilege(current_user, current_database(), 'CREATE')",
        )
      ).rows[0]?.[0],
    );
  const refused = (reason: string): string =>
    lines([
      `schema ${request.schema}: does not exist. ${reason}`,
      ...runAs("a superuser", statements),
    ]);
  if (!canCreate) return refused(`${admin.name} cannot create schemas.`);
  try {
    await inTransaction(pool, async (run) => {
      await ensureSetOption(run, request.migrate);
      await run.execute(statements[0] ?? "");
      if (!admin.superuser) await run.execute(`set local role ${quoteIdent(request.migrate)}`);
      if (statements[1] !== undefined) await run.execute(statements[1]);
    });
  } catch (error) {
    if (readCode(error) !== "42501") throw error;
    return refused(
      `PostgreSQL refused: ${error instanceof Error ? error.message : "permission denied"}`,
    );
  }
  await verify(pool, request, {
    migrate: ["USAGE", "CREATE"],
    app: request.app !== "",
    owner: true,
  });
  return lines([
    request.app === ""
      ? `schema ${request.schema}: created, owned by ${request.migrate}`
      : `schema ${request.schema}: created, owned by ${request.migrate}; granted ${request.app} USAGE`,
  ]);
}

async function transferOwnership(run: Run, request: SchemaRequest, atomic: boolean): Promise<void> {
  // PostgreSQL wants the new owner to be assumable by the admin, and to hold CREATE on the database.
  await ensureSetOption(run, request.migrate);
  const held = await run.execute(
    "select has_database_privilege($1::name, current_database(), 'CREATE')",
    [request.migrate],
  );
  const had = truth(held.rows[0]?.[0]);
  const database = String(
    (await run.execute("select quote_ident(current_database())")).rows[0]?.[0] ?? "",
  );
  const revoke = `revoke create on database ${database} from ${quoteIdent(request.migrate)}`;
  if (!had)
    await run.execute(`grant create on database ${database} to ${quoteIdent(request.migrate)}`);
  try {
    await run.execute(
      `alter schema ${quoteIdent(request.schema)} owner to ${quoteIdent(request.migrate)}`,
    );
  } catch (error) {
    // A transaction rolls the grant back. Without one each statement has committed, so take it back here.
    if (!had && !atomic) await run.execute(revoke);
    throw error;
  }
  if (!had) await run.execute(revoke);
}

async function wantsTransfer(request: SchemaRequest, owner: string): Promise<boolean> {
  if (request.transfer) return true;
  if (!request.terminal) return false;
  const answer = (
    await (request.prompt ?? ask)(
      `Schema ${request.schema} is owned by ${owner}. ${request.migrate} must own it to grant on it to other roles (OKM1825). Move ownership to ${request.migrate}? [y/N] `,
    )
  ).toLowerCase();
  return answer === "y" || answer === "yes";
}

function ownershipLeft(request: SchemaRequest, owner: string): string[] {
  return [
    `schema ${request.schema}: owned by ${owner}, not by ${request.migrate}. Grants on it to other roles fail with OKM1825 until ${request.migrate} owns it.`,
    `  okm roles apply --admin-env ${request.adminEnv} --transfer-schema-ownership`,
  ];
}

function runAs(who: string, statements: readonly string[]): string[] {
  return [`  Run as ${who}:`, ...statements.map((sql) => `    ${sql};`)];
}

function ownerKind(
  owner: string,
  admin: string,
  migrate: string,
): "migrate" | "admin" | "database-owner" | "other" {
  if (owner === migrate) return "migrate";
  if (owner === admin) return "admin";
  if (owner === "pg_database_owner") return "database-owner";
  return "other";
}

async function adminRole(run: Run, owner: string): Promise<Admin> {
  const found = await run.execute(
    `select current_user, rolsuper, pg_has_role(current_user, $1::name, 'USAGE')
     from pg_roles where rolname = current_user`,
    [owner === "" ? "pg_database_owner" : owner],
  );
  const row = found.rows[0] ?? [];
  const superuser = truth(row[1]);
  return { name: String(row[0] ?? ""), superuser, acts: superuser || truth(row[2]) };
}

async function inTransaction(
  pool: DriverPool,
  body: (run: Run, atomic: boolean) => Promise<void>,
): Promise<void> {
  if (pool.reserve === undefined) {
    await body(pool, false);
    return;
  }
  const connection = await pool.reserve();
  try {
    await connection.execute("begin");
    try {
      await body(connection, true);
      await connection.execute("commit");
    } catch (error) {
      await connection.execute("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    await connection.release();
  }
}

function lines(items: readonly string[]): string {
  return `${items.join("\n")}\n`;
}

function truth(value: unknown): boolean {
  return value === true || value === "t" || value === "true";
}

function readCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : undefined;
}
