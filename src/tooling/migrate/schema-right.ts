/**
 * The refusal for a schema a run has to create and may not.
 *
 * Only a missing schema needs `CREATE` on the database (see
 * `dialects/pg/create-schema.ts`). The refusal comes before any step, so a run
 * that cannot finish does not start.
 */

import type { DriverConnection } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { plainSchemaName } from "../../dialects/pg/create-schema.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { roleExists } from "../../dialects/pg/role/check.js";
import { createdRoleName } from "../../dialects/pg/role/sql.js";
import { ensureExtensionSchemaSql } from "./extensions.js";

/** How the statements of a run are executed. */
type SchemaRun = {
  /** Catalog schema. An extension installed there needs no schema of its own. */
  readonly namespace: string;
  readonly migrationRole?: string;
  /** A provision grants a migration role it finds again, not only one it creates. */
  readonly regrants?: boolean;
};

/**
 * Refuses when a statement needs a schema that is missing and its role cannot create.
 *
 * @param connection - Reserved connection, before the first statement
 * @param statements - The statements of the run, as planned
 * @param run - Who executes them
 */
export async function assertSchemasCreatable(
  connection: DriverConnection,
  statements: readonly string[],
  run: SchemaRun,
): Promise<void> {
  const missing = await firstMissing(connection, wantedSchemas(statements, run.namespace));
  if (missing === undefined) return;
  let role = run.migrationRole;
  let exists = true;
  if (role !== undefined) {
    exists = await roleExists(connection, role);
    const creates = statements.some((sql) => createdRoleName(sql) === role);
    // The run grants `CREATE` to the migration role it creates, when this login can grant it.
    if (creates && (run.regrants === true || !exists) && (await mayGrantCreate(connection))) return;
    if (!exists && !creates) {
      role = undefined;
      exists = true;
    }
  }
  if (role !== undefined && exists && (await mayCreate(connection, role))) return;
  if (role === undefined && (await mayCreate(connection))) return;
  throw await schemaNotCreatable(connection, missing, role);
}

/**
 * Whether a role may create a schema in this database.
 *
 * @param connection - Reserved connection
 * @param role - Role to ask about. Omitted for the current one
 * @returns `true` with `CREATE` on the database
 */
export async function mayCreate(connection: DriverConnection, role?: string): Promise<boolean> {
  const result =
    role === undefined
      ? await connection.execute(
          "select has_database_privilege(current_database(), 'CREATE')::text",
        )
      : await connection.execute(
          "select has_database_privilege($1::name, current_database(), 'CREATE')::text",
          [role],
        );
  return result.rows[0]?.[0] === "true";
}

/**
 * The refusal, with the two ways out.
 *
 * @param connection - Reserved connection
 * @param schema - Schema that is missing
 * @param role - Role that would create it. Omitted for the current one
 * @returns A `forbidden` error
 */
export async function schemaNotCreatable(
  connection: DriverConnection,
  schema: string,
  role?: string,
): Promise<OkmError> {
  const found = await connection.execute("select current_user::text, current_database()::text");
  const name = role ?? String(found.rows[0]?.[0] ?? "");
  const database = String(found.rows[0]?.[1] ?? "");
  return new OkmError(
    "forbidden",
    `Schema ${schema} does not exist, and role ${name} has no CREATE on database ${database} to create it. No migration step ran.`,
    {
      fix: {
        summary: `Run okm roles apply --admin-env <NAME>, which creates the schema for the migration role. Or, as the owner of the database or a superuser, run: grant create on database ${quoteIdent(database)} to ${quoteIdent(name)};`,
      },
    },
  );
}

function wantedSchemas(statements: readonly string[], namespace: string): ReadonlySet<string> {
  const wanted = new Set<string>();
  for (const sql of statements) {
    const extension = ensureExtensionSchemaSql(sql, namespace);
    const schema = plainSchemaName(extension ?? sql);
    if (schema !== undefined) wanted.add(schema);
  }
  return wanted;
}

async function firstMissing(
  connection: DriverConnection,
  schemas: ReadonlySet<string>,
): Promise<string | undefined> {
  for (const schema of schemas) {
    const found = await connection.execute("select 1 from pg_namespace where nspname = $1", [
      schema,
    ]);
    if (found.rows.length === 0) return schema;
  }
  return undefined;
}

async function mayGrantCreate(connection: DriverConnection): Promise<boolean> {
  const result = await connection.execute(
    "select has_database_privilege(current_database(), 'CREATE WITH GRANT OPTION')::text",
  );
  return result.rows[0]?.[0] === "true";
}
