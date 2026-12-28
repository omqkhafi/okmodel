/**
 * The tenancy of each table, kept in the database for `okm pull`
 * (`decision:table-tenancy-is-a-row-in-okm-meta`).
 *
 * Column tenancy leaves only ordinary columns and keys, so the database cannot say which tables
 * it covered. `apply`, `push`, `baseline`, and `resolve` write what the schema declared into one
 * row of `okm_meta`, id `tenancy`, as JSON in `catalog_hash`. The row is written for a schema
 * without tenancy too, so a missing row means a database migrated before the row existed.
 *
 * The record names tables and columns by their SQL names and is not part of the catalog hash.
 *
 * The same writers keep a second row, id `tables`: every declared table with its schema, which
 * tells a table that moves from another one of its name
 * (`decision:a-namesake-table-in-another-schema-is-left-in-place`).
 */

import { startupHash } from "../../contracts/catalog/document.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import type { BuiltSchema } from "../../dialects/pg/schema.js";
import { qualify } from "../../dialects/pg/ddl.js";
import { quoteIdent, quoteLiteral } from "../../dialects/pg/quote.js";
import { ledgerTables } from "./ledger.js";

/** The `okm_meta` id of the record. */
const RECORD_ID = "tenancy";

/** The `okm_meta` id of the declared tables. */
const TABLES_ID = "tables";

/** One step of a `via()` path: `child.local` points at `parent.remote`. SQL names. */
export type RecordedStep = {
  readonly child: string;
  readonly local: string;
  readonly parent: string;
  readonly remote: string;
};

/** What one table declared. */
export type RecordedTable =
  | { readonly kind: "tenant" }
  | { readonly kind: "global"; readonly reason: string }
  | { readonly kind: "via"; readonly steps: readonly RecordedStep[] };

/** The stored record. `tenancy` is `null` for a schema without tenancy. */
export type TenancyRecord = {
  readonly version: 1;
  readonly tenancy: {
    readonly factory: "rlsTenancy" | "columnTenancy" | "compositeTenancy";
    /** SQL names of the key columns, in key order. */
    readonly keys: readonly string[];
    readonly type: "uuid" | "text" | "integer" | "bigint";
    /** By SQL table name, which is unique in one schema. */
    readonly tables: Readonly<Record<string, RecordedTable>>;
    /** The reason each `global()` view gave, by SQL view name. Absent when no view has one. */
    readonly views?: Readonly<Record<string, string>>;
  } | null;
  /** Each declared table as `[schema, table]`, for the `tables` row. */
  readonly declared?: readonly (readonly [string, string])[];
};

/**
 * What a database holds.
 *
 * `missing` is a database OKModel migrated (it has a head row) with no record. `none` has no
 * ledger. `denied` has one this role cannot read, and `grant` is what would let it. `unreadable`
 * is a row this version cannot parse.
 */
export type StoredTenancy =
  | { readonly state: "record"; readonly record: TenancyRecord }
  | { readonly state: "denied"; readonly grant: string }
  | { readonly state: "missing" | "none" | "unreadable" };

const FACTORIES = { rls: "rlsTenancy", composite: "compositeTenancy" } as const;

/** What a view declaration says about tenancy. */
type DeclaredView = {
  readonly name: string;
  readonly tenancy?: { readonly kind?: string; readonly reason?: string };
};

function byName([left]: readonly [string, unknown], [right]: readonly [string, unknown]): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The tenancy part of {@link tenancyRecordOf}.
 *
 * @param built - The schema `schema()` returned
 * @returns The record, with tables in name order so the same schema gives the same text
 */
function tenancyOf(built: BuiltSchema<readonly AnyTable[]>): TenancyRecord {
  const tenancy = built.tenancy;
  if (tenancy === undefined) return { version: 1, tenancy: null };
  const fields = tenancy.keys ?? [tenancy.key];
  const model = built.model as unknown as Readonly<
    Record<
      string,
      {
        readonly sql: string;
        readonly columns: readonly { readonly field: string; readonly sql: string }[];
      }
    >
  >;
  const sqlOf = (table: string, field: string): string =>
    model[table]?.columns.find((column) => column.field === field)?.sql ?? field;
  const found: [string, RecordedTable][] = [];
  const keys = new Map<string, string>();
  for (const table of built.tables) {
    const name = model[table.name]?.sql;
    if (name === undefined) continue;
    const mark = (
      table.options as { readonly tenancy?: { readonly kind?: string; readonly reason?: string } }
    )?.tenancy;
    const steps = tenancy.pathOf?.(table.name);
    if (mark?.kind === "global") {
      found.push([name, { kind: "global", reason: mark.reason ?? "" }]);
    } else if (steps !== undefined && steps.length > 0) {
      found.push([
        name,
        {
          kind: "via",
          steps: steps.map((step) => ({
            child: model[step.child]?.sql ?? step.child,
            local: sqlOf(step.child, step.localField),
            parent: model[step.parent]?.sql ?? step.parent,
            remote: sqlOf(step.parent, step.remoteField),
          })),
        },
      ]);
    } else {
      found.push([name, { kind: "tenant" }]);
      for (const field of fields) keys.set(field, sqlOf(table.name, field));
    }
  }
  const views: [string, string][] = [];
  for (const view of (built as { readonly views?: readonly DeclaredView[] }).views ?? []) {
    if (view.tenancy?.kind === "global") views.push([view.name, view.tenancy.reason ?? ""]);
  }
  found.sort(byName);
  views.sort(byName);
  return {
    version: 1,
    tenancy: {
      factory: FACTORIES[tenancy.strategy as keyof typeof FACTORIES] ?? "columnTenancy",
      keys: fields.map((field) => keys.get(field) ?? field),
      type: tenancy.type,
      tables: Object.fromEntries(found),
      ...(views.length === 0 ? {} : { views: Object.fromEntries(views) }),
    },
  };
}

/**
 * The record a built schema declares, with its tables and their schemas.
 *
 * @param built - The schema `schema()` returned
 */
export function tenancyRecordOf(built: BuiltSchema<readonly AnyTable[]>): TenancyRecord {
  const declared = built.catalog.objects
    .flatMap((object) =>
      object.kind === "table" && object.identity.namespace.form === "static"
        ? [[object.identity.namespace.name, object.identity.name] as const]
        : [],
    )
    .sort(([a, b], [c, d]) => (a === c ? (b < d ? -1 : 1) : a < c ? -1 : 1));
  return { ...tenancyOf(built), declared };
}

/**
 * The record to write for a database at the head snapshot.
 *
 * A schema edited and not yet generated is not what the database holds. With `external`
 * configured the hash also moves with another catalog, which changes no table here.
 *
 * @param built - The schema the command loaded
 * @param config - Project config
 * @param headHash - Catalog hash of the head snapshot
 * @returns The record, or `undefined` when the schema is not the head's
 */
export function headTenancyRecord(
  built: BuiltSchema<readonly AnyTable[]>,
  config: { readonly external?: readonly unknown[] },
  headHash: string,
): TenancyRecord | undefined {
  const external = (config.external ?? []).length > 0;
  if (!external && startupHash(built.catalog) !== headHash) return undefined;
  return tenancyRecordOf(built);
}

/**
 * Writes the record. A row that already holds the same text is left as it is.
 *
 * @param execute - Runs one statement with parameters on the writer's connection
 * @param schema - Catalog schema that holds `okm_meta`
 * @param record - What the schema declares
 */
export async function writeTenancyRecord(
  execute: (sql: string, params: readonly string[]) => Promise<unknown>,
  schema: string,
  record: TenancyRecord,
): Promise<void> {
  const { declared, ...tenancy } = record;
  const rows: readonly (readonly [string, unknown])[] = [
    [RECORD_ID, tenancy],
    ...(declared === undefined ? [] : [[TABLES_ID, declared] as const]),
  ];
  for (const [id, value] of rows) {
    await execute(
      `insert into ${ledgerTables(schema).meta} as held (id, catalog_hash, migration_id) values ('${id}', $1, '${id}')
       on conflict (id) do update set catalog_hash = excluded.catalog_hash where held.catalog_hash is distinct from excluded.catalog_hash`,
      [JSON.stringify(value)],
    );
  }
}

/**
 * Whether okm has declared a table in a schema on this database, from the `tables` row.
 *
 * A database with no ledger holds nothing okm declared. A ledger written before the row existed
 * cannot say, and a table there counts as declared, so a move still moves.
 *
 * @param rows - Runs one query and returns its rows as objects
 * @param schema - Catalog schema that holds `okm_meta`
 */
export async function readDeclaredTables(
  rows: (sql: string) => Promise<readonly Record<string, unknown>[]>,
  schema: string,
): Promise<(schema: string, table: string) => boolean> {
  const meta = ledgerTables(schema).meta;
  const present = await rows(`select to_regclass(${quoteLiteral(meta)})::text as reg`);
  if (present[0]?.["reg"] == null) return () => false;
  const found = await rows(
    `select id, catalog_hash as value from ${meta} where id in ('head', '${TABLES_ID}')`,
  );
  const stored = found.find((row) => row["id"] === TABLES_ID)?.["value"];
  if (typeof stored !== "string") {
    const migrated = found.length > 0;
    return () => migrated;
  }
  const names = new Set(
    (JSON.parse(stored) as readonly (readonly [string, string])[]).map((item) => item.join(".")),
  );
  return (home, table) => names.has(`${home}.${table}`);
}

/**
 * Reads the record. Writes nothing and creates nothing.
 *
 * @param rows - Runs one query and returns its rows as objects
 * @param schema - Catalog schema that holds `okm_meta`
 * @returns The record, or why there is none
 */
export async function readTenancyRecord(
  rows: (sql: string) => Promise<readonly Record<string, unknown>[]>,
  schema: string,
): Promise<StoredTenancy> {
  const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;
  // By catalog rows, not `to_regclass`, which raises on a schema the role has no USAGE on.
  const present = (
    await rows(
      `select current_user as role, has_schema_privilege(n.oid, 'usage') as usage, has_table_privilege(c.oid, 'select') as readable
       from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
       where n.nspname = ${literal(schema)} and c.relname = 'okm_meta'`,
    )
  )[0];
  if (present === undefined) return { state: "none" };
  const usage = present["usage"] === true;
  const readable = present["readable"] === true;
  if (!usage || !readable) {
    const role = quoteIdent(String(present["role"]));
    const grants = [
      ...(usage ? [] : [`GRANT USAGE ON SCHEMA ${quoteIdent(schema)} TO ${role}`]),
      ...(readable ? [] : [`GRANT SELECT ON ${qualify(schema, "okm_meta")} TO ${role}`]),
    ];
    return { state: "denied", grant: grants.join("; ") };
  }
  const found = await rows(
    `select id, catalog_hash as value from ${qualify(schema, "okm_meta")} where id in ('head', '${RECORD_ID}')`,
  );
  const stored = found.find((row) => row["id"] === RECORD_ID)?.["value"];
  if (typeof stored !== "string") {
    return { state: found.length === 0 ? "none" : "missing" };
  }
  const record = parseRecord(stored);
  return record === undefined ? { state: "unreadable" } : { state: "record", record };
}

/** Whether two records say the same thing. */
export function sameTenancyRecord(left: TenancyRecord, right: TenancyRecord): boolean {
  const said = (record: TenancyRecord): string => JSON.stringify([record.version, record.tenancy]);
  return said(left) === said(right);
}

function parseRecord(text: string): TenancyRecord | undefined {
  try {
    const value = JSON.parse(text) as { version?: unknown; tenancy?: unknown };
    if (value.version !== 1 || typeof value.tenancy !== "object") return undefined;
    return value as TenancyRecord;
  } catch {
    return undefined;
  }
}
