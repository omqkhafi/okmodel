/**
 * Refuses a migration ledger name that already belongs to another table.
 *
 * `CREATE TABLE IF NOT EXISTS` leaves a foreign `okm_meta`, `okm_history`,
 * `okm_backfill`, or `okm_steps` in place. A later read of a ledger column
 * then fails as a raw database error. Apply and push check the catalog
 * schema before any step.
 *
 * `okm_meta` also holds what okm declared, in the row `tables`: every declared table with its
 * schema, which tells a table that moves from another one of its name
 * (`decision:a-namesake-table-in-another-schema-is-left-in-place`).
 */

import type { Catalog } from "../../contracts/catalog/types.js";
import type { DriverConnection, WireValue } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { qualify } from "../../dialects/pg/ddl.js";
import { normalizeRoles } from "../../dialects/pg/role/config.js";
import { quoteLiteral, quoteIdent } from "../../dialects/pg/quote.js";
import { HISTORY_COLUMNS } from "../../runtime/compat-words.js";

/** Columns a real ledger table has. Extra columns are still the ledger. */
const LEDGERS: readonly { readonly name: string; readonly columns: readonly string[] }[] = [
  { name: "okm_meta", columns: ["id", "catalog_hash", "migration_id"] },
  {
    name: "okm_history",
    columns: ["migration_id", "step_index", "class", "catalog_hash", "applied_at"],
  },
  {
    name: "okm_backfill",
    columns: [
      "migration_id",
      "step_index",
      "last_key",
      "rows_touched",
      "batches",
      "state",
      "updated_at",
    ],
  },
  {
    name: "okm_steps",
    columns: [
      "migration_id",
      "step_index",
      "kind",
      "sql_hash",
      "state",
      "attempt",
      "started_at",
      "finished_at",
      "runner",
      "error_code",
      "error_text",
    ],
  },
];

/**
 * The four ledger tables, qualified with the catalog schema.
 *
 * Every read and write of the ledger names its schema, so the database, the
 * role, or the session search path never decides where `okm_meta` is.
 *
 * @param schema - Catalog schema. `public` when the config sets no namespace
 * @returns Quoted `"schema"."table"` names
 */
export function ledgerTables(schema: string): {
  readonly meta: string;
  readonly history: string;
  readonly backfill: string;
  readonly steps: string;
} {
  return {
    meta: qualify(schema, "okm_meta"),
    history: qualify(schema, "okm_history"),
    backfill: qualify(schema, "okm_backfill"),
    steps: qualify(schema, "okm_steps"),
  };
}

/**
 * The statement that moves `okm_meta` to a migration and its catalog hash.
 *
 * Parameters are the catalog hash (`$1`) and the migration id (`$2`).
 *
 * @param meta - The qualified `okm_meta` name from {@link ledgerTables}
 */
export function headUpsertSql(meta: string): string {
  return `insert into ${meta} (id, catalog_hash, migration_id) values ('head', $1, $2)
       on conflict (id) do update set catalog_hash = excluded.catalog_hash, migration_id = excluded.migration_id`;
}

/** The `okm_meta` id of the declared tables. */
const TABLES_ID = "tables";

/** Each declared table as `[schema, table]`, in name order. */
export type DeclaredTables = readonly (readonly [string, string])[];

/**
 * The tables a catalog declares, with their schemas.
 *
 * @param source - A built schema's catalog, or a migration's snapshot
 */
export function declaredTablesOf(source: Catalog): DeclaredTables {
  return source.objects
    .flatMap((object) =>
      object.kind === "table" && object.identity.namespace.form === "static"
        ? [[object.identity.namespace.name, object.identity.name] as const]
        : [],
    )
    .sort(([a, b], [c, d]) => (a === c ? (b < d ? -1 : 1) : a < c ? -1 : 1));
}

/** Runs one statement with parameters on the writer's connection. */
type Execute = (sql: string, params: readonly string[]) => Promise<unknown>;

/**
 * Writes the `tables` row. A row that already holds the same text is left as it is.
 *
 * @param execute - Runs one statement
 * @param meta - The qualified `okm_meta` name from {@link ledgerTables}
 * @param tables - What is declared
 */
export async function writeDeclaredTables(
  execute: Execute,
  meta: string,
  tables: DeclaredTables,
): Promise<void> {
  await execute(
    `insert into ${meta} as held (id, catalog_hash, migration_id) values ('${TABLES_ID}', $1, '${TABLES_ID}')
       on conflict (id) do update set catalog_hash = excluded.catalog_hash where held.catalog_hash is distinct from excluded.catalog_hash`,
    [JSON.stringify(tables)],
  );
}

/**
 * Records a migration as the head: the head row, and the tables its snapshot declares.
 *
 * @param execute - Runs one statement, in the transaction that records the history row
 * @param meta - The qualified `okm_meta` name from {@link ledgerTables}
 * @param head - The migration. `tables` is absent only for a migration built without a snapshot
 */
export async function recordHead(
  execute: Execute,
  meta: string,
  head: {
    readonly catalogHash: string;
    readonly migrationId: string;
    readonly tables?: DeclaredTables;
  },
): Promise<void> {
  await execute(headUpsertSql(meta), [head.catalogHash, head.migrationId]);
  if (head.tables !== undefined) await writeDeclaredTables(execute, meta, head.tables);
}

/**
 * Whether okm has declared a table in a schema on this database.
 *
 * The `tables` row answers. A ledger written before the row existed is answered by the snapshot
 * whose hash is the ledger's head. With neither, the answer is `undefined`. A database with no
 * ledger holds nothing okm declared.
 *
 * @param rows - Runs one query and returns its rows as objects
 * @param schema - Catalog schema that holds `okm_meta`
 * @param snapshot - The project's catalog snapshot with that hash, when it has one
 */
export async function readDeclaredTables(
  rows: (sql: string) => Promise<readonly Record<string, unknown>[]>,
  schema: string,
  snapshot?: (catalogHash: string) => Catalog | undefined,
): Promise<(schema: string, table: string) => boolean | undefined> {
  const meta = ledgerTables(schema).meta;
  const present = await rows(`select to_regclass(${quoteLiteral(meta)})::text as reg`);
  if (present[0]?.["reg"] == null) return () => false;
  const found = await rows(
    `select id, catalog_hash as value from ${meta} where id in ('head', '${TABLES_ID}')`,
  );
  const value = (id: string): unknown => found.find((row) => row["id"] === id)?.["value"];
  const stored = value(TABLES_ID);
  let tables: DeclaredTables;
  if (typeof stored === "string") tables = JSON.parse(stored) as DeclaredTables;
  else {
    const head = value("head");
    if (typeof head !== "string") return () => false;
    const proof = snapshot?.(head);
    if (proof === undefined) return () => undefined;
    tables = declaredTablesOf(proof);
  }
  const names = new Set(tables.map((item) => item.join(".")));
  return (home, table) => names.has(`${home}.${table}`);
}

/**
 * The managed roles besides the migration and app roles, which read the ledger too.
 *
 * `connect()` reads the stored catalog hash at startup, and the history when it differs, so a
 * reporting role needs the same `SELECT` the app role has. The migration role owns the tables.
 *
 * @param roles - The `roles` config
 * @returns Role names, or `undefined` when the config names none
 */
export function otherMetaReaders(
  roles: import("../../dialects/pg/role/index.js").RolesInput | undefined,
): readonly string[] | undefined {
  if (roles === undefined) return undefined;
  return normalizeRoles(roles)
    .filter((entry) => entry.key !== "migration" && entry.key !== "app")
    .map((entry) => entry.name);
}

/**
 * Grants the app role and the other managed roles what `connect()` reads: `SELECT` on `okm_meta`,
 * and on the {@link HISTORY_COLUMNS} of `okm_history`.
 *
 * No other privilege (`decision:connecting-roles-read-four-history-columns`). When the session
 * has `SET ROLE`, each grant runs as that role if it may grant on the table, and otherwise as
 * the session user, after which the role is restored. A second apply grants the same privileges
 * again. The app role has to exist. The others are skipped until they exist, because a reporting
 * role is created outside the plan.
 *
 * @param connection - Reserved connection
 * @param role - Application role. Omitted when the config names none
 * @param others - {@link otherMetaReaders}
 * @param session - Role the runner already assumed
 * @param schema - Schema that holds the ledger
 */
export async function grantMetaReaders(
  connection: DriverConnection,
  role: string | undefined,
  others: readonly string[] | undefined,
  session: { setRole?: string },
  schema: string,
): Promise<void> {
  if (role === undefined) return;
  const readers = [role];
  for (const other of others ?? []) {
    const found = await connection.execute("select 1 from pg_roles where rolname = $1", [other]);
    if (found.rows.length > 0) readers.push(other);
  }
  const to = readers.map(quoteIdent).join(", ");
  const { meta, history } = ledgerTables(schema);
  for (const [table, privilege] of [
    [meta, "select"],
    [history, `select (${HISTORY_COLUMNS})`],
  ] as const) {
    // A `noinherit` login cannot grant on a table the migration role owns.
    const owns =
      session.setRole !== undefined &&
      wireTrue(
        (
          await connection.execute("select has_table_privilege($1, 'select with grant option')", [
            table,
          ])
        ).rows[0]?.[0],
      );
    const previous = owns ? undefined : session.setRole;
    if (previous !== undefined) await connection.execute("reset role");
    await connection.execute(`grant ${privilege} on ${table} to ${to}`);
    if (previous !== undefined) await connection.execute(`set role ${quoteIdent(previous)}`);
  }
}

/**
 * Makes sure the migration role can write the ledger tables that exist.
 *
 * An earlier `okm push` created them as the login role. When that role may hand a
 * table over, the owner is changed. Otherwise the error names the table and the
 * statement. A table the role can already write keeps its owner. A dry run changes
 * nothing, and throws only when the login cannot read the table either.
 *
 * @param connection - Push connection
 * @param schema - Catalog schema
 * @param role - Migration role. Omitted when the config names none
 * @param dryRun - Read only
 * @returns `false` when a dry run has to read the ledger as the login
 */
export async function assertLedgerOwner(
  connection: DriverConnection,
  schema: string,
  role: string | undefined,
  dryRun = false,
): Promise<boolean> {
  if (role === undefined) return true;
  // `okm_steps` is the one table apply deletes from.
  const found = await connection.execute(
    `select c.relname, pg_get_userbyid(c.relowner), has_table_privilege(c.oid, 'select')::text
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
join pg_roles r on r.rolname = $2
where n.nspname = $1
  and c.relname in ('okm_meta', 'okm_history', 'okm_backfill', 'okm_steps')
  and not (has_table_privilege(r.oid, c.oid, 'select') and has_table_privilege(r.oid, c.oid, 'insert')
    and has_table_privilege(r.oid, c.oid, 'update')
    and (c.relname <> 'okm_steps' or has_table_privilege(r.oid, c.oid, 'delete')))
order by c.relname`,
    [schema, role],
  );
  if (found.rows.length === 0) return true;
  if (dryRun && found.rows.every((row) => textCell(row[2]) === "true")) return false;
  const tables = found.rows.map((row) => ({
    name: qualify(schema, textCell(row[0])),
    owner: textCell(row[1]),
  }));
  const fixes = tables.map((table) => `alter table ${table.name} owner to ${quoteIdent(role)}`);
  const named = tables.map((table) => `${table.name} is owned by ${table.owner}`).join(", ");
  const refused = (cause?: unknown): OkmError =>
    new OkmError(
      "forbidden",
      `The migration role ${role} cannot write the migration ledger: ${named}.`,
      {
        ...(cause !== undefined ? { cause } : {}),
        fix: { summary: `As the owner or a superuser, run: ${fixes.join("; ")};` },
      },
    );
  if (dryRun) throw refused();
  const assumed = (await connection.execute("select current_user")).rows[0]?.[0] === role;
  if (assumed) await connection.execute("reset role");
  try {
    // One block, so a refusal changes no owner.
    await connection.execute(`do $okm$ begin ${fixes.join("; ")}; end $okm$`);
  } catch (error) {
    throw refused(error);
  } finally {
    if (assumed) await connection.execute(`set role ${quoteIdent(role)}`);
  }
  return true;
}

/**
 * Runs reads as the login, and as the migration role when the login is refused.
 *
 * A login that can read sends the same statements as before. A `noinherit` member of the
 * role cannot, so the reads run again under `set role`, and the session is reset afterwards.
 * Nothing is granted and no owner changes.
 *
 * @param run - Runs one statement on the session `read` uses
 * @param role - Migration role. Omitted when the config names none
 * @param read - Reads only, and may run twice
 * @returns What `read` returns
 */
export async function asLedgerReader<T>(
  run: (sql: string) => Promise<unknown>,
  role: string | undefined,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (role === undefined || !denied(error)) throw error;
    try {
      await run(`set role ${quoteIdent(role)}`);
    } catch {
      throw error;
    }
    try {
      return await read();
    } finally {
      await run("reset role");
    }
  }
}

/** SQLSTATE 42501, on a driver error or one that wraps it. */
function denied(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; sqlstate?: unknown; cause?: unknown };
  return record.code === "42501" || record.sqlstate === "42501" || denied(record.cause);
}

/**
 * A `to_regclass` test for one qualified relation.
 *
 * @param relation - A name from {@link ledgerTables}
 * @returns SQL that is true when the relation exists
 */
export function ledgerExists(relation: string): string {
  return `to_regclass(${quoteLiteral(relation)}) is not null`;
}

function lookupSql(schema: string): string {
  return `select c.relname, n.nspname, c.relkind::text,
  coalesce((
    select string_agg(a.attname, chr(31) order by a.attnum)
    from pg_attribute a
    where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  ), '')
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = ${quoteLiteral(schema)}
  and c.relname in ('okm_meta', 'okm_history', 'okm_backfill', 'okm_steps')`;
}

/**
 * Columns `name` must have when it is one of the four ledger tables.
 *
 * @param name - Relation name
 * @returns The required columns, or `undefined` when `name` is not a ledger
 */
export function ledgerRequiredColumns(name: string): readonly string[] | undefined {
  return LEDGERS.find((ledger) => ledger.name === name)?.columns;
}

/**
 * Whether an existing relation is not okm's ledger.
 *
 * Absent names are not foreign: the following `CREATE TABLE` makes the ledger.
 * A table of another name is not this check. An ordinary table that has every
 * required column is the ledger, including when it has extra columns.
 *
 * @param name - Relation name in the catalog schema
 * @param relkind - `pg_class.relkind` (`r` is an ordinary table)
 * @param columns - Attribute names on that relation
 * @returns `true` when apply and push must refuse
 */
export function ledgerForeign(name: string, relkind: string, columns: readonly string[]): boolean {
  const required = ledgerRequiredColumns(name);
  if (required === undefined) return false;
  if (relkind !== "r") return true;
  const have = new Set(columns);
  for (const column of required) {
    if (!have.has(column)) return true;
  }
  return false;
}

/**
 * OKM1899 for a ledger name another table already owns.
 *
 * @param schema - Schema of the existing relation
 * @param table - Ledger name (`okm_steps` and the other three)
 * @returns Never
 */
export function ledgerNameTaken(schema: string, table: string): never {
  throw new OkmError("OKM1899", `Another table owns the name ${qualify(schema, table)}.`, {
    fix: {
      summary: "Rename that table, or drop it. okm keeps its migration ledger under this name.",
    },
  });
}

/**
 * Refuses when this shape is not the ledger.
 *
 * @param schema - Schema of the existing relation
 * @param table - Relation name
 * @param relkind - `pg_class.relkind`
 * @param columns - Attribute names
 */
export function refuseForeignLedger(
  schema: string,
  table: string,
  relkind: string,
  columns: readonly string[],
): void {
  if (ledgerForeign(table, relkind, columns)) ledgerNameTaken(schema, table);
}

/**
 * Refuses a foreign ledger table in the catalog schema.
 *
 * Call this before `CREATE TABLE IF NOT EXISTS` or any migration step.
 *
 * @param connection - Apply or push connection
 * @param schema - Catalog schema
 */
export async function assertLedgerTables(
  connection: DriverConnection,
  schema: string,
): Promise<void> {
  const result = await connection.execute(lookupSql(schema));
  const found = new Map<string, { schema: string; relkind: string; columns: string }>();
  for (const row of result.rows) {
    const name = textCell(row[0]);
    const schema = textCell(row[1]);
    if (name === "" || schema === "") continue;
    found.set(name, { schema, relkind: textCell(row[2]), columns: textCell(row[3]) });
  }
  for (const ledger of LEDGERS) {
    const relation = found.get(ledger.name);
    if (relation === undefined) continue;
    const columns = relation.columns === "" ? [] : relation.columns.split("\u001f");
    refuseForeignLedger(relation.schema, ledger.name, relation.relkind, columns);
  }
}

function wireTrue(value: WireValue | undefined): boolean {
  return value === "t" || value === "true";
}

function textCell(value: WireValue | undefined): string {
  return typeof value === "string" ? value : "";
}
