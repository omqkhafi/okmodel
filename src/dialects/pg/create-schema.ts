/**
 * Creating a schema as a role that may hold no `CREATE` on the database.
 *
 * `CREATE SCHEMA IF NOT EXISTS` asks for `CREATE` on the database before it
 * looks for the schema, so a migration role that holds `CREATE` on the schema
 * but not on the database fails against a schema that is already there. What
 * runs looks first. A migration file keeps the plain statement.
 */

import { quoteIdent, quoteLiteral } from "./quote.js";

const PLAIN =
  /^\s*create\s+schema\s+if\s+not\s+exists\s+(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*))\s*;?\s*$/i;

/**
 * SQL that creates `schema` only when it is missing.
 *
 * @param schema - Schema name
 * @returns One statement
 */
export function createSchemaIfMissing(schema: string): string {
  return `do $okm$ begin if not exists (select 1 from pg_namespace where nspname = ${quoteLiteral(schema)}) then create schema ${quoteIdent(schema)}; end if; end $okm$`;
}

/**
 * Schema a statement creates, when it is `CREATE SCHEMA IF NOT EXISTS <name>` and nothing else.
 *
 * @param sql - One statement
 * @returns The schema name, folded when unquoted, or `undefined`
 */
export function plainSchemaName(sql: string): string | undefined {
  const match = PLAIN.exec(sql);
  return match?.[1]?.replaceAll('""', '"') ?? match?.[2]?.toLowerCase();
}

/**
 * The statement to send for a plan statement.
 *
 * @param sql - One statement as the plan or the migration file has it
 * @returns {@link createSchemaIfMissing} for a plain `CREATE SCHEMA IF NOT EXISTS`, else `sql`
 */
export function runnableSql(sql: string): string {
  const schema = plainSchemaName(sql);
  return schema === undefined ? sql : createSchemaIfMissing(schema);
}
