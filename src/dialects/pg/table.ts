/**
 * `table()`, index calls, and check text.
 *
 * `table()` stores the columns. It does not build catalog objects.
 * `schema()` does that.
 */

import { printedIdentifier } from "../../contracts/catalog/identifier.js";
import type { IndexElement, IndexStorage } from "../../contracts/catalog/types.js";
import type {
  PartitionEnd,
  PartitionFeature,
  PartitionValue,
  ValidateFeature,
  WatchFeature,
} from "../../contracts/feature.js";
import { closedKeys, invalidOption, refuseValue } from "../../contracts/option.js";
import { utf8ByteLength } from "../../contracts/utf8.js";
import { indexBrandValue, isColumnHandle, type ColumnBrand, type IndexBrand } from "./handles.js";
import { printIndexText } from "./index-print.js";
import { isSqlText, sqlText, type SqlText } from "./sql-text.js";
import { callerLocation, withLocation } from "../../contracts/location.js";
import {
  type ColumnInsertOf,
  type ColumnRowOf,
  type ColumnUpdateOf,
  type ForeignKeySpec,
} from "./column.js";
import { openFilters } from "./filters.js";
import { definition } from "./misuse.js";
import { compileTableStorage, type TableStorageOptions } from "./storage.js";
import { type RelationCall } from "./relations.js";
import type { PresetMap } from "./preset.js";
import {
  type FieldsOfList,
  type HasArchive,
  type HasVersioned,
  type PresetsOfList,
  type SealedOfList,
  type Trait,
} from "./trait.js";

/**
 * A column as seen by `indexes` and `checks`.
 *
 * `name` is the SQL name `schema()` will store. `desc`, `nullsFirst`,
 * `nullsLast`, and `ops` mark one index key. They do not change the column.
 */
export type ColumnHandle = ColumnBrand & {
  readonly name: string;
  /** Stores `DESC` on this index key. */
  desc(): ColumnHandle;
  /** Stores `NULLS FIRST` on this index key. */
  nullsFirst(): ColumnHandle;
  /** Stores `NULLS LAST` on this index key. */
  nullsLast(): ColumnHandle;
  /**
   * Stores an operator class on this index key.
   *
   * @param name - Operator class, such as `text_pattern_ops`
   */
  ops(name: string): ColumnHandle;
  readonly order?: "desc";
  readonly nulls?: "first" | "last";
  readonly opclass?: string;
  /** SQL type. `range()` reads it. Indexes ignore it. */
  readonly dataType?: string;
};

/**
 * An index declared on a table.
 */
export type IndexCall = IndexBrand & {
  readonly columns: readonly string[];
  readonly isUnique: boolean;
  /**
   * Partial-index predicate, stored as the catalog wrote it.
   *
   * Absent on an ordinary index.
   */
  readonly predicate?: string;
  /**
   * Raw index tail an extension may set on the call.
   *
   * A `using …` tail is the extension's index method. The core factory does
   * not read it. `compileIndexes` copies the field onto the catalog index.
   */
  readonly expression?: string;
  /** Access method. Absent means btree, and btree is not stored. */
  readonly method?: string;
  /** Covering columns, SQL names. The method is `include()`. */
  readonly included?: readonly string[];
  /** Keys that are not a plain ascending column list. */
  readonly elements?: readonly IndexElement[];
  /** Storage parameters, already spelled the way Postgres stores them. */
  readonly storage?: IndexStorage;
  /** PostgreSQL 15. Nulls compare equal. */
  readonly nullsNotDistinct?: boolean;
  /** Comment text. The method is `comment()`. Absent means unmanaged. */
  readonly commentText?: string;
  /**
   * Set by {@link IndexCall.global}. The catalog does not store it.
   *
   * A tenant schema leaves this index unprefixed.
   */
  readonly tenantGlobal?: string;
  /**
   * Set by {@link IndexCall.scoped}. The catalog does not store it.
   *
   * A tenant schema prefixes this index even when the table opted out.
   */
  readonly tenantScoped?: boolean;
  /**
   * SQL name stored on the index.
   *
   * Set by {@link IndexCall.name}. Absent means `{table}_{columns}_idx`.
   * A hand-built call may set this field. The catalog stores it as the
   * index name and still keeps the column `nameKey`.
   */
  readonly sqlName?: string;
  /**
   * Stable key for the generated name `{table}_{nameKey}_idx`.
   *
   * Absent means the column list. Two indexes on one column set this so the
   * names do not collide. `.name()` still replaces the SQL name.
   */
  readonly nameKey?: string;
  /**
   * Marks the index unique.
   *
   * On a tenant table the unique includes every tenant key, so two tenants may
   * share a value. `.global("reason")` keeps the unique global.
   *
   * @returns The same columns, unique
   */
  unique(options?: { readonly nullsNotDistinct?: boolean }): IndexCall;
  /**
   * Opts this index out of the tenant prefix.
   *
   * Present on {@link index}. A hand-built call may omit it. The reason is
   * required. An empty reason is OKM1060. The index does not gain the tenant
   * key, and OKM1706 does not apply. A later {@link IndexCall.scoped} wins.
   *
   * @param reason - Why this index is shared across tenants
   * @returns The same columns, unprefixed
   */
  global?(reason: string): IndexCall;
  /**
   * Opts this index into the tenant prefix.
   *
   * Present on {@link index}. It wins over `indexes: false` and
   * `tenantIndexes: false`. A later {@link IndexCall.global} wins. An index
   * that already leads with the tenant key is not prefixed twice.
   *
   * @returns The same columns, prefixed when the table is a tenant table
   */
  scoped?(): IndexCall;
  /**
   * Sets the SQL name stored for this index.
   *
   * Present on {@link index}. A hand-built call may set {@link IndexCall.sqlName}
   * instead. An empty name is OKM1060. The generated name stays
   * `{table}_{columns}_idx` when this is omitted. `okm pull` writes it when
   * the database name is not that generated name.
   *
   * @param sqlName - SQL identifier to store
   * @returns The same columns, under that name
   */
  name?(sqlName: string): IndexCall;
};

/**
 * `index()` return, with the tenant scope methods always present.
 *
 * A hand-built {@link IndexCall} may omit them. Chaining stays on this type.
 */
/** Storage `.with()` accepts for one access method. */
type IndexStorageFor<M extends string> = M extends "btree"
  ? { readonly fillfactor?: number; readonly deduplicate_items?: boolean }
  : M extends "gin"
    ? { readonly fastupdate?: boolean; readonly gin_pending_list_limit?: number }
    : M extends "gist"
      ? { readonly fillfactor?: number; readonly buffering?: "auto" | "on" | "off" }
      : M extends "brin"
        ? { readonly pages_per_range?: number; readonly autosummarize?: boolean }
        : M extends "hash" | "spgist"
          ? { readonly fillfactor?: number }
          : M extends "hnsw"
            ? { readonly m?: number; readonly ef_construction?: number }
            : M extends "ivfflat"
              ? { readonly lists?: number }
              : Readonly<Record<string, string | number | boolean>>;

/** A where object, an expression, or `sql` text. */
type IndexPredicate = unknown;

interface IndexChain<M extends string = "btree"> extends IndexCall {
  /**
   * Marks the index unique.
   *
   * @param options - `nullsNotDistinct` is PostgreSQL 15
   * @returns The same index, unique
   */
  unique(options?: { readonly nullsNotDistinct?: boolean }): IndexChain<M>;
  /**
   * Opts this index out of the tenant prefix.
   *
   * @param reason - Why this index is shared across tenants
   * @returns The same columns, unprefixed
   */
  global(reason: string): IndexChain<M>;
  /**
   * Opts this index into the tenant prefix.
   *
   * @returns The same columns, prefixed when the table is a tenant table
   */
  scoped(): IndexChain<M>;
  /**
   * Sets the SQL name stored for this index.
   *
   * @param sqlName - SQL identifier to store
   * @returns The same columns, under that name
   */
  name(sqlName: string): IndexChain<M>;
  /**
   * Partial index predicate.
   *
   * A where object, an expression, or `sql` text. The catalog stores the SQL.
   *
   * @param predicate - Predicate
   * @returns The same index, partial
   */
  where(predicate: IndexPredicate): IndexChain<M>;
  /**
   * Access method. The planner still owns `CONCURRENTLY`.
   *
   * @param method - `btree`, `gin`, `gist`, `brin`, or an extension method
   * @returns The same index, using that method
   */
  using<const Next extends string>(method: Next): IndexChain<Next>;
  /**
   * Covering columns. Only plain columns are accepted later.
   *
   * @param columns - Column handles
   * @returns The same index, with `INCLUDE`
   */
  include(...columns: readonly ColumnHandle[]): IndexChain<M>;
  /**
   * Storage parameters. Builtin methods are typed. An extension method takes a record.
   *
   * @param storage - Parameters for this method
   * @returns The same index, with `WITH`
   */
  with(storage: IndexStorageFor<M>): IndexChain<M>;
  /**
   * Comment stored on the index.
   *
   * @param text - Comment text, verbatim
   * @returns The same index, with that comment
   */
  comment(text: string): IndexChain<M>;
}

export type { SqlText } from "./sql-text.js";

/** Values an {@link sql} template may interpolate. */
export type SqlValue =
  | string
  | number
  | boolean
  | null
  | ColumnHandle
  | { readonly name: string }
  | SqlText;

/** One entry of `partitions`: a list, a range, or the default partition. */
type PartitionEntry =
  | { readonly in: readonly (PartitionValue | null)[] }
  | { readonly from: PartitionEnd; readonly to: PartitionEnd }
  | { readonly default: true };

/**
 * Options `table()` stores.
 *
 * Keys that belong to a later prompt are accepted and rejected at runtime.
 *
 * @typeParam TColumns - Columns of this table
 * @typeParam TTraitColumns - Columns the table's own `traits` add. `indexes` and `checks` see them
 */
export type TableOptions<TColumns, TTraitColumns = unknown> = {
  readonly indexes?: (columns: Handles<TColumns & TTraitColumns>) => readonly IndexCall[];
  readonly checks?: {
    readonly [name: string]:
      | ((columns: Handles<TColumns & TTraitColumns>) => SqlText)
      | {
          readonly expression: (columns: Handles<TColumns & TTraitColumns>) => SqlText;
          readonly enforced?: false;
          /** Comment on the check. Absent means unmanaged. */
          readonly comment?: string;
        };
  };
  readonly unique?: {
    readonly [name: string]: readonly (keyof TColumns & string)[];
  };
  /**
   * Composite primary key, in column order.
   *
   * A single-column key can use this or `.primaryKey()` on the column.
   * One table has one primary key.
   */
  readonly primaryKey?:
    | readonly (keyof TColumns & string)[]
    | {
        readonly columns: readonly (keyof TColumns & string)[];
        readonly withoutOverlaps: true;
      };
  readonly sqlName?: string;
  /**
   * Schema the table lives in.
   *
   * Absent puts the table in the catalog schema, which is `public` or the
   * `namespace` of `defineConfig`. A name here puts the table, its indexes,
   * constraints, owned sequences, and policies in that schema, and
   * `okm migrate` creates the schema. Changing it later is
   * `alter table ... set schema`. A template such as `tenant_{id}` is OKM1120.
   */
  readonly namespace?: string;
  readonly renamedFrom?: string;
  readonly comment?: string;
  /**
   * Unlogged, fillfactor, and per-table autovacuum.
   *
   * Absent leaves the table logged with Postgres defaults. A partitioned
   * parent cannot set this. `unlogged: true` is `CREATE UNLOGGED TABLE`, and
   * changing it later rewrites the table. Fillfactor and autovacuum do not
   * rewrite existing rows.
   */
  readonly storage?: TableStorageOptions;
  /**
   * Row rules: checks over the whole row, from `v.rule` and the other `v` rules.
   *
   * A table that holds a rule here or on a field validates its writes. An
   * empty list declares nothing.
   */
  readonly validate?: readonly ValidateFeature[];
  /**
   * Privileges for declared roles. Keys are `roles` keys.
   *
   * `"read"` is select. `"write"` is select, insert, update, and delete.
   * An object with this option replaces the baseline for managed roles.
   */
  readonly grants?: Readonly<Record<string, unknown>>;
  /**
   * Traits added to this table.
   *
   * Schema default traits are added as well, unless `omitDefaults` is set.
   */
  readonly traits?: readonly Trait[];
  /**
   * Skip schema default traits.
   *
   * `reason` is why. An empty reason is rejected when the table is built.
   */
  readonly omitDefaults?: { readonly reason: string };
  /**
   * Opts this table out of schema tenancy.
   *
   * `global("reason")` is the opt-out. `{ via }` arrives later.
   */
  readonly tenancy?:
    | { readonly kind: "global"; readonly reason: string }
    | { readonly via: string };
  /**
   * Wakes `db.<table>.watch` from statement-level triggers.
   *
   * `watch()` from `okmodel/pg/watch` installs the triggers. `watch({ notify: false })`
   * keeps the methods and installs nothing. `watch({ feed: { keep } })` also stores
   * a durable change feed. `keep` is a duration (`"7d"`, `"12h"`, or a number of
   * milliseconds).
   */
  readonly watch?: WatchFeature;
  /**
   * Named, typed refinements called as `tasks.pending()`.
   *
   * A preset gets a builder and its own arguments and returns the builder.
   * The builder only adds predicates. A name that is a client method or is
   * reserved is OKM1040.
   */
  readonly presets?: PresetMap<RowFrom<TColumns>>;
  /**
   * Keyed row-level security policies.
   *
   * The function returns one policy per key. The key is the stored name.
   * Import `okmodel/policy` in this module so the compiler is installed
   * before the catalog is read.
   */
  readonly policies?: () => import("./policy-compile.js").PolicyMap;
  /**
   * Row security for this table.
   *
   * `true` enables it. `false` disables it. `{ force: true }` enables and
   * forces it. Absent with policies enables it. Absent without policies
   * leaves it off.
   */
  readonly rls?: import("./policy-compile.js").RlsOption;
  /**
   * Rows the application requires to exist. The option is `requiredRows`.
   *
   * Apply inserts a row when its key is missing. It does not update or delete.
   * The rows stay on the schema. They are not a diff in the catalog.
   */
  readonly requiredRows?: ReferenceOption;
  /** `one` and `many`. Other relation kinds stay reserved. */
  readonly relations?: unknown;
  /**
   * Turns the tenant prefix off or on for indexes on this table.
   *
   * `false` leaves each index as written, and one that does not lead with
   * the tenant key is OKM1706. `true` prefixes them. Omitted follows
   * `indexes` on the tenancy config, which defaults to true. An index
   * `.global("reason")` or `.scoped()` still wins.
   */
  readonly tenantIndexes?: boolean;
  /**
   * `false` forbids `unscoped()` on this table.
   *
   * Under `rlsTenancy` the `{table}_unscoped_select` policy is not generated and the
   * startup check expects it absent. Under every tenancy a call on `unscoped()` that
   * touches the table throws OKM1703 before it reaches the database. Only `false` is accepted:
   * omit the option to keep today's behaviour.
   */
  readonly unscoped?: false;
  /**
   * Named foreign keys. The key is the stored constraint name.
   *
   * Use this for a composite key. A single column can still use `.references()`.
   * Table and column names are strings, so the column type does not cycle.
   */
  readonly foreignKeys?: (columns: Handles<TColumns>) => Readonly<Record<string, ForeignKeySpec>>;
  /**
   * How rows are partitioned.
   *
   * `partition()` from `okmodel/pg/partition` makes the value.
   * `children: "external"` validates the parent only. A rule, a hash modulus, or
   * `partitions` means OKM owns the children. A table is one or the other.
   */
  readonly partition?: PartitionFeature<keyof TColumns & string>;
  /**
   * Explicit children, keyed like foreign keys.
   *
   * `in` is a list, and `null` in it is a real NULL. `from` and `to` are a range: one
   * value of the key column's type for each key column, and `MINVALUE` or `MAXVALUE` from
   * `okmodel/pg/partition` for an open end. `default: true` is the default.
   */
  readonly partitions?: Readonly<
    Record<
      string,
      PartitionEntry & {
        /** Partitions this child by `partition()`, one level down. Needs `partitions` beside it. */
        readonly partition?: PartitionFeature<keyof TColumns & string>;
        /** The grandchildren, named `{table}_{suffix}_{suffix}`. A third level is OKM1932. */
        readonly partitions?: Readonly<Record<string, PartitionEntry>>;
      }
    >
  >;
  /**
   * Exclusion constraints. The key is the name stem. The stored name is
   * `{table}_{key}_excl`.
   */
  readonly exclusions?: (
    columns: Handles<TColumns>,
  ) => Readonly<Record<string, import("./exclusion.js").ExclusionSpec>>;
};

/**
 * Column handles keyed by field name.
 *
 * @typeParam TColumns - Columns of this table
 */
export type Handles<TColumns> = {
  readonly [K in keyof TColumns]: ColumnHandle;
};

/**
 * A table value.
 *
 * `~row`, `~insert`, and `~update` are the shapes `Row`, `Insert`, and
 * `Update` read. They are computed here, once, from the column flags.
 *
 * @typeParam TName - Table name
 * @typeParam TColumns - Column builders
 * @typeParam TRelations - Relations declared on this table
 */
export type Table<
  TName extends string,
  TColumns,
  TRelations extends Readonly<Record<string, RelationCall>> = Readonly<Record<string, never>>,
  TKey extends string = never,
  TOptions = object,
> = {
  readonly "~name": TName;
  readonly "~columns": TColumns;
  readonly "~row": RowFrom<TColumns>;
  readonly "~insert": InsertFrom<TColumns>;
  readonly "~update": UpdateFrom<TColumns, TKey>;
  readonly "~relations": TRelations;
  readonly name: TName;
  readonly columns: TColumns;
  readonly options?: TOptions;
  /**
   * Allowlisted client filters.
   *
   * A hidden field in `allow`, `sort`, or `relations` throws OKM1123 here.
   * `parse` loads the parser on first use. An operator outside
   * {@link FilterOperator} is not assignable.
   *
   * @param spec - Fields, operators, and sorts the caller may send
   * @returns A parser for one request object
   */
  filters(spec: FilterSpec): { parse(query: unknown): Promise<ParsedFilters> };
};

/**
 * Operators `filters().parse` applies.
 *
 * `path`, `matches`, `similar`, `wordSimilar`, boolean trees, relation
 * quantifiers, and write operators are not in this list. A caller cannot
 * name them in `allow`.
 */
export type FilterOperator =
  | "eq"
  | "in"
  | "inList"
  | "notIn"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "between"
  | "startsWith"
  | "endsWith"
  | "contains"
  | "like"
  | "ilike"
  | "not"
  | "containedBy"
  | "overlaps"
  | "hasKey"
  | "hasAnyKey";

/** What {@link Table.filters} accepts. */
export type FilterSpec = {
  readonly allow?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly sort?: readonly string[];
  /**
   * Relation name to the fields a caller may filter.
   *
   * `parse` turns `{ list: { name: { startsWith: "a" } } }` into `has`.
   */
  readonly relations?: Readonly<Record<string, readonly string[]>>;
};

/** `where` and `orderBy` a caller can spread into `find`. */
export type ParsedFilters = {
  readonly where: Readonly<Record<string, unknown>>;
  readonly orderBy?: Readonly<Record<string, "asc" | "desc">>;
};

/**
 * Any table `schema()` can compile.
 */
export type AnyTable = {
  readonly "~name": string;
  readonly "~row": unknown;
  readonly "~insert": unknown;
  readonly "~update": unknown;
  readonly "~relations"?: Readonly<Record<string, RelationCall>>;
  readonly name: string;
  readonly columns: Readonly<Record<string, object>>;
  readonly options?: object;
  /** `file.ts:line` of the `table()` call. Not part of the catalog hash. */
  readonly source?: string;
};

/**
 * Row shape. Hidden columns are omitted.
 *
 * @typeParam TColumns - Column builders
 */
export type RowFrom<TColumns> = {
  readonly [K in keyof TColumns as ColumnRowOf<TColumns[K]> extends never ? never : K]: ColumnRowOf<
    TColumns[K]
  >;
};

/**
 * Insert shape. Omitted columns are dropped. Optional ones include `undefined`.
 *
 * @typeParam TColumns - Column builders
 */
export type InsertFrom<TColumns> = {
  readonly [
    K in keyof TColumns as ColumnInsertOf<TColumns[K]> extends never ? never : K
  ]: ColumnInsertOf<TColumns[K]>;
};

/**
 * Update shape. Omitted columns are dropped. The rest include `undefined`.
 *
 * @typeParam TColumns - Column builders
 */
export type UpdateFrom<TColumns, TKey extends string = never> = {
  readonly [
    K in keyof TColumns as K extends TKey
      ? never
      : ColumnUpdateOf<TColumns[K]> extends never
        ? never
        : K
  ]: ColumnUpdateOf<TColumns[K]>;
};

/**
 * Rows declared with the table option `reference`.
 *
 * `key` is one column name or several, in constraint order. `rows` are the
 * values apply inserts when that key is absent.
 */
export type ReferenceOption = {
  readonly key: string | readonly string[];
  readonly rows: readonly Readonly<Record<string, string | number | boolean | null>>[];
};

export type { TableAutovacuumOptions, TableStorageOptions } from "./storage.js";

/**
 * OKM1120 unless `namespace` is a plain schema name.
 *
 * A template (`tenant_{id}`), an empty name, a control character, a name past the
 * Postgres limit, and the reserved `pg_` prefix are refused.
 */
function readTableNamespace(name: string, value: unknown): void {
  if (value === undefined) return;
  const where = `Table ${name}`;
  if (typeof value !== "string") {
    refuseValue(where, "the option `namespace`", value, "Pass a schema name as a string.");
  }
  const text = value as string;
  if (text.includes("{") || text.includes("}")) {
    invalidOption(
      `${where} sets namespace to the template ${JSON.stringify(text)}. A table namespace is one schema, not a pattern.`,
      "Name one schema, such as `oke_console`. A per-tenant schema comes from the tenancy strategy.",
    );
  }
  // eslint-disable-next-line no-control-regex
  const bad = text.length === 0 || /[\u0000-\u001f\u007f]/.test(text);
  if (bad || utf8ByteLength(text) > 63 || text.startsWith("pg_")) {
    invalidOption(
      `${where} sets namespace to ${JSON.stringify(text)}, which is not a usable schema name.`,
      "Use 1 to 63 bytes, no control characters, and no `pg_` prefix.",
    );
  }
}

/** OKM1120 unless `omitDefaults` is `{ reason }`. A string is the removed form. */
function readOmitDefaults(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value === "string") {
    refuseValue(
      `Table ${name}`,
      "the option `omitDefaults`",
      value,
      'Pass omitDefaults: { reason: "..." }.',
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue(
      `Table ${name}`,
      "the option `omitDefaults`",
      value,
      'Pass omitDefaults: { reason: "..." }.',
    );
  }
  closedKeys(`Table ${name} omitDefaults`, value, ["reason"]);
  const reason = (value as { readonly reason?: unknown }).reason;
  if (typeof reason !== "string" || reason.trim().length === 0) {
    refuseValue(
      `Table ${name} omitDefaults`,
      "the option `reason`",
      reason,
      'Pass omitDefaults: { reason: "..." }.',
    );
  }
}

/** OKM1120 unless tenancy is `{ kind: "global", reason }` or `{ via }`. */
function readTableTenancy(name: string, tenancy: unknown): void {
  if (tenancy === undefined) return;
  if (typeof tenancy !== "object" || tenancy === null || Array.isArray(tenancy)) {
    refuseValue(
      `Table ${name}`,
      "the option `tenancy`",
      tenancy,
      'Pass global("reason") or { via: "parent" }.',
    );
  }
  const record = tenancy as Record<string, unknown>;
  if ("kind" in record || "reason" in record) {
    closedKeys(`Table ${name} tenancy`, tenancy, ["kind", "reason"]);
    if (record.kind !== "global") {
      refuseValue(
        `Table ${name} tenancy`,
        "the option `kind`",
        record.kind,
        'Pass kind: "global" with a reason, or { via: "parent" }.',
      );
    }
    if (typeof record.reason !== "string" || record.reason.trim().length === 0) {
      refuseValue(`Table ${name} tenancy`, "the option `reason`", record.reason, "Pass a reason.");
    }
    return;
  }
  closedKeys(`Table ${name} tenancy`, tenancy, ["via", "rewrite"]);
  if (typeof record.via !== "string" || record.via.length === 0) {
    refuseValue(`Table ${name} tenancy`, "the option `via`", record.via, 'Pass { via: "parent" }.');
  }
}

/**
 * Declares a table.
 *
 * The catalog objects are built in `schema()`, not here.
 *
 * @typeParam TName - Table name
 * @typeParam TColumns - Column builders
 * @param name - Table name used by references and row types
 * @param columns - Columns keyed by field name
 * @param options - Indexes, checks, unique constraints, and names
 * @returns The table
 */
export function table<
  const TName extends string,
  const TColumns extends Readonly<Record<string, object>>,
>(name: TName, columns: TColumns): Table<TName, TColumns, Readonly<Record<string, never>>, never>;
export function table<
  const TName extends string,
  const TColumns extends Readonly<Record<string, object>>,
  const TOptions extends TableOptions<TColumns, FieldsOfList<TTraits>>,
  const TTraits extends readonly Trait[] = readonly [],
>(
  name: TName,
  columns: TColumns,
  options: TOptions & { readonly traits?: TTraits },
): DeclaredTable<TName, TColumns, TOptions>;
export function table<
  const TName extends string,
  const TColumns extends Readonly<Record<string, object>>,
>(
  name: TName,
  columns: TColumns,
  options?: TableOptions<TColumns>,
): Table<TName, TColumns, Readonly<Record<string, RelationCall>>, string> {
  const source = callerLocation(1);
  if (name.length === 0) {
    definition(withLocation("table() needs a name.", source));
  }
  closedKeys(
    `Table ${name}`,
    options,
    [
      "checks",
      "comment",
      "exclusions",
      "foreignKeys",
      "grants",
      "indexes",
      "namespace",
      "omitDefaults",
      "partition",
      "partitions",
      "policies",
      "presets",
      "primaryKey",
      "relations",
      "renamedFrom",
      "requiredRows",
      "rls",
      "sqlName",
      "storage",
      "tenancy",
      "tenantIndexes",
      "traits",
      "unique",
      "unscoped",
      "validate",
      "watch",
    ],
    options !== undefined && "computed" in options
      ? "`computed` is declared in schema({ computed }), not on a table."
      : undefined,
    { reference: "requiredRows" },
  );
  readOmitDefaults(name, options?.omitDefaults);
  readTableNamespace(name, options?.namespace);
  readTableTenancy(name, options?.tenancy);
  if (options?.unscoped !== undefined && options.unscoped !== false) {
    refuseValue(
      `Table ${name}`,
      "the option `unscoped`",
      options.unscoped,
      "Pass false to forbid unscoped() on the table, or leave the option out.",
    );
  }
  closedKeys(`Table ${name} requiredRows`, options?.requiredRows, ["key", "rows"]);
  if (options?.storage !== undefined) {
    compileTableStorage(options.storage, `Table ${name}`, options.partition !== undefined);
  }
  remember(name, columns);
  return {
    name,
    columns,
    filters(spec: FilterSpec) {
      const ownHidden = hiddenColumnFields(columns);
      return openFilters(name, options?.relations, spec, (tableName, field) =>
        tableName === name ? ownHidden.has(field) : hiddenFields.has(`${tableName}.${field}`),
      );
    },
    ...(options !== undefined ? { options } : {}),
    ...(source !== undefined ? { source } : {}),
  } as unknown as Table<TName, TColumns, Readonly<Record<string, RelationCall>>, string>;
}

/**
 * Relation map stored on a table.
 *
 * Absent relations are an empty map, so a table without `relations` does not
 * grow a conditional at every call.
 *
 * @typeParam TOptions - Options argument, or `undefined`
 */
type RelationsOf<TOptions> = TOptions extends { readonly relations: infer R }
  ? R extends Readonly<Record<string, RelationCall>>
    ? { readonly [K in keyof R]: StemOf<R[K], K & string> }
    : Readonly<Record<string, never>>
  : Readonly<Record<string, never>>;

/** A morph's stem is the relations key it is declared under. */
type StemOf<R, K extends string> = R extends { readonly morph: infer M }
  ? Omit<R, "morph"> & {
      readonly morph: M extends { readonly targets: infer T }
        ? { readonly name: K; readonly targets: T; readonly typeField: `${K}Type` }
        : M;
    }
  : R;

/**
 * Column names listed in a table's `primaryKey` option.
 *
 * Absent when the option is omitted, so a table without it does not change
 * its update shape.
 *
 * @typeParam TOptions - Options argument
 */
type PrimaryOf<TOptions> = TOptions extends { readonly primaryKey: infer K }
  ? K extends readonly (infer F)[]
    ? Extract<F, string>
    : never
  : never;

/** The partition key columns a declaration names, or never for an expression key. */
type PartitionKeyOf<TOptions> = TOptions extends {
  readonly partition: PartitionFeature<infer K>;
}
  ? K
  : never;

/**
 * Primary-key columns `set` may not name. A column in the partition key too can move a row, so it
 * stays settable, and the runtime asks for its current value in `where`.
 */
type PinnedOf<TOptions> = Exclude<PrimaryOf<TOptions>, PartitionKeyOf<TOptions>>;

/**
 * Table type callers see, including trait fields and an opt-out of schema traits.
 *
 * @typeParam TName - Table name
 * @typeParam TColumns - Column builders
 * @typeParam TOptions - Options argument
 */
type DeclaredTable<TName extends string, TColumns, TOptions> = Table<
  TName,
  TColumns,
  RelationsOf<TOptions>,
  PinnedOf<TOptions>,
  NoInfer<TOptions>
> &
  TraitShapes<TColumns, TOptions> &
  ArchiveFlag<TOptions> &
  PresetFlag<TOptions> &
  OmitFlag<TOptions> &
  GlobalFlag<TOptions> &
  PathFlag<TOptions> &
  WatchFlag<TOptions>;

type WatchFlag<TOptions> = TOptions extends { readonly watch: WatchFeature }
  ? { readonly "~watch": true }
  : unknown;

type ArchiveFlag<TOptions> = TOptions extends { readonly traits: infer TTraits }
  ? HasArchive<TTraits>
  : unknown;

/** `{ "~presets" }` from the table's own `presets` and its traits' presets, when there are any. */
type PresetFlag<TOptions> = (TOptions extends { readonly presets: infer TPresets }
  ? { readonly "~presets": TPresets }
  : unknown) &
  (TOptions extends { readonly traits: infer TTraits } ? PresetsOfList<TTraits> : unknown);

type OmitFlag<TOptions> = TOptions extends { readonly omitDefaults: { readonly reason: string } }
  ? { readonly "~omitDefaults": true }
  : unknown;

type GlobalFlag<TOptions> = TOptions extends {
  readonly tenancy: { readonly kind: "global"; readonly reason: infer TReason };
}
  ? { readonly "~global": TReason }
  : unknown;

/** A path table keeps its own columns. The schema type does not add the tenant key. */
type PathFlag<TOptions> = TOptions extends {
  readonly tenancy: { readonly via: infer TVia extends string };
}
  ? { readonly "~path": TVia }
  : unknown;

type TraitShapes<TColumns, TOptions> = TOptions extends { readonly traits: infer TTraits }
  ? (TTraits extends readonly { readonly fields: Readonly<Record<string, object>> }[]
      ? keyof FieldsOfList<TTraits> extends never
        ? unknown
        : {
            readonly "~row": RowFrom<TColumns> & RowFrom<FieldsOfList<TTraits>>;
            readonly "~insert": InsertFrom<TColumns> &
              InsertFrom<Omit<FieldsOfList<TTraits>, SealedOfList<TTraits>>>;
            readonly "~update": UpdateFrom<TColumns, PinnedOf<TOptions>> &
              UpdateFrom<Omit<FieldsOfList<TTraits>, SealedOfList<TTraits>>>;
          }
      : unknown) &
      HasVersioned<TTraits>
  : unknown;

let fieldSql: (field: string) => string = (field) => field;

/**
 * Maps where-object keys to SQL names while `indexes` runs.
 *
 * @param resolve - Field name to SQL name
 */
export function bindIndexNames(resolve: (field: string) => string): void {
  fieldSql = resolve;
}

/** Restores field keys as SQL names. */
export function clearIndexNames(): void {
  fieldSql = (field) => field;
}

/**
 * Declares an index from column handles, one expression, or `sql` text.
 *
 * @param args - A column, an expression, or `sql` text, then further columns. An expression takes no columns after it
 * @returns An index call `schema()` compiles
 */
export function index(...args: readonly unknown[]): IndexChain {
  const first = args[0];
  if (first === undefined) definition("index() needs a column or an expression.");
  if (typeof first === "string") {
    refuseValue(
      "index()",
      "an expression",
      first,
      "Pass a sql fragment: index(sql`lower(${columns.email})`). A bare string is not SQL.",
    );
  }
  if (isColumnHandle(first)) {
    const handles: IndexKey[] = [];
    let expression: string | undefined;
    const uses: unknown[] = [];
    for (const arg of args) {
      if (isColumnHandle(arg)) {
        if (expression !== undefined) definition("index() takes columns, then one expression.");
        handles.push(arg as IndexKey);
        continue;
      }
      if (typeof arg === "string") {
        refuseValue(
          "index()",
          "an expression",
          arg,
          "Pass a sql fragment: index(columns.email, sql`lower(${columns.email})`). A bare string is not SQL.",
        );
      }
      if (expression !== undefined) definition("index() takes one expression.");
      expression = printIndexText(arg, fieldSql, fieldSql, "An index sql key");
      uses.push(arg);
    }
    const marked = handles.some(
      (handle) =>
        handle.order !== undefined || handle.nulls !== undefined || handle.opclass !== undefined,
    );
    return buildIndex({
      columns: handles.map((handle) => handle.name),
      ...(expression !== undefined ? { expression, uses } : {}),
      ...(marked ? { elements: handles.map(elementFrom) } : {}),
    });
  }
  if (args.length > 1) definition("index() takes columns or one expression.");
  return buildIndex({
    columns: [],
    expression: printIndexText(first, fieldSql, fieldSql, "An index sql key"),
    uses: [first],
  });
}

/** Fields {@link buildIndex} stores. Methods are added by the chain. */
type IndexBuild = {
  readonly columns: readonly string[];
  readonly isUnique?: boolean;
  readonly predicate?: string;
  readonly expression?: string;
  readonly method?: string;
  readonly include?: readonly string[];
  readonly elements?: readonly IndexElement[];
  readonly storage?: IndexStorage;
  readonly nullsNotDistinct?: boolean;
  readonly comment?: string;
  readonly tenantGlobal?: string;
  readonly tenantScoped?: boolean;
  readonly sqlName?: string;
  readonly nameKey?: string;
  readonly uses?: readonly unknown[];
};

/**
 * Builds an index call, including the chain methods.
 *
 * Extension `using` tails and trait rewrites share this so the methods stay
 * one implementation. It is not on the `okmodel/pg` barrel.
 *
 * @param input - Columns, uniqueness, and optional index options
 * @returns The index call `schema()` compiles
 */
export function buildIndex(input: IndexBuild): IndexChain {
  return chain(indexData(input));
}

type IndexData = {
  readonly columns: readonly string[];
  readonly isUnique: boolean;
  readonly predicate?: string;
  readonly expression?: string;
  readonly method?: string;
  readonly included?: readonly string[];
  readonly elements?: readonly IndexElement[];
  readonly storage?: IndexStorage;
  readonly nullsNotDistinct?: boolean;
  readonly commentText?: string;
  readonly tenantGlobal?: string;
  readonly tenantScoped?: boolean;
  readonly sqlName?: string;
  readonly nameKey?: string;
  readonly uses?: readonly unknown[];
};

function indexData(input: IndexBuild): IndexData {
  return {
    columns: input.columns,
    isUnique: input.isUnique === true,
    ...(input.predicate !== undefined ? { predicate: input.predicate } : {}),
    ...(input.expression !== undefined ? { expression: input.expression } : {}),
    ...(input.method !== undefined && input.method !== "btree" ? { method: input.method } : {}),
    ...(input.include !== undefined ? { included: input.include } : {}),
    ...(input.elements !== undefined ? { elements: input.elements } : {}),
    ...(input.storage !== undefined ? { storage: input.storage } : {}),
    ...(input.nullsNotDistinct === true ? { nullsNotDistinct: true } : {}),
    ...(input.comment !== undefined ? { commentText: input.comment } : {}),
    ...(input.tenantGlobal !== undefined ? { tenantGlobal: input.tenantGlobal } : {}),
    ...(input.tenantScoped === true ? { tenantScoped: true } : {}),
    ...(input.sqlName !== undefined ? { sqlName: input.sqlName } : {}),
    ...(input.nameKey !== undefined ? { nameKey: input.nameKey } : {}),
    ...(input.uses !== undefined ? { uses: input.uses } : {}),
  };
}

function chain(state: IndexData): IndexChain {
  const call: IndexChain = {
    ...indexBrandValue(),
    columns: state.columns,
    isUnique: state.isUnique === true,
    ...(state.predicate !== undefined ? { predicate: state.predicate } : {}),
    ...(state.expression !== undefined ? { expression: state.expression } : {}),
    ...(state.method !== undefined ? { method: state.method } : {}),
    ...(state.included !== undefined ? { included: state.included } : {}),
    ...(state.elements !== undefined ? { elements: state.elements } : {}),
    ...(state.storage !== undefined ? { storage: state.storage } : {}),
    ...(state.nullsNotDistinct === true ? { nullsNotDistinct: true } : {}),
    ...(state.commentText !== undefined ? { commentText: state.commentText } : {}),
    ...(state.tenantGlobal !== undefined ? { tenantGlobal: state.tenantGlobal } : {}),
    ...(state.tenantScoped === true ? { tenantScoped: true } : {}),
    ...(state.sqlName !== undefined ? { sqlName: state.sqlName } : {}),
    ...(state.nameKey !== undefined ? { nameKey: state.nameKey } : {}),
    ...(state.uses !== undefined ? { uses: state.uses } : {}),
    unique(options?: { readonly nullsNotDistinct?: boolean }) {
      if (options !== undefined) {
        closedKeys("index().unique()", options, ["nullsNotDistinct"]);
        if (
          options.nullsNotDistinct !== undefined &&
          typeof options.nullsNotDistinct !== "boolean"
        ) {
          refuseValue(
            "index().unique()",
            "the option `nullsNotDistinct`",
            options.nullsNotDistinct,
            "Pass true or false.",
          );
        }
      }
      return chain({
        ...state,
        isUnique: true,
        ...(options?.nullsNotDistinct === true ? { nullsNotDistinct: true } : {}),
      });
    },
    global(reason: string) {
      if (typeof reason !== "string" || reason.trim().length === 0) {
        definition("index().global() needs a reason.");
      }
      const { tenantScoped: _scoped, ...rest } = state;
      return chain({ ...rest, tenantGlobal: reason.trim() });
    },
    scoped() {
      const { tenantGlobal: _global, ...rest } = state;
      return chain({ ...rest, tenantScoped: true });
    },
    name(next: string) {
      if (next.length === 0) definition("index().name() must be a non-empty SQL identifier.");
      return chain({ ...state, sqlName: next });
    },
    where(predicate: IndexPredicate) {
      return chain({
        ...state,
        predicate: printIndexText(predicate, fieldSql, fieldSql, "An index where"),
        uses: [...(state.uses ?? []), predicate],
      });
    },
    using<const Next extends string>(method: Next, ...extra: readonly unknown[]) {
      if (extra.length > 0) {
        refuseValue(
          "index().using()",
          "a second argument",
          extra[0],
          "Pass the access method only. Storage parameters go in .with().",
        );
      }
      if (typeof method !== "string" || method.length === 0) {
        refuseValue(
          "index().using()",
          "a method",
          method,
          "Pass the access method, such as gin or gist.",
        );
      }
      const { method: _method, ...rest } = state;
      return chain(method === "btree" ? rest : { ...rest, method }) as IndexChain<Next>;
    },
    include(...columns: readonly ColumnHandle[]) {
      for (const column of columns) {
        if (!isColumnHandle(column)) {
          refuseValue(
            "index().include()",
            "a column",
            column,
            "Pass column handles from the index callback.",
          );
        }
      }
      return chain({ ...state, included: columns.map((column) => column.name) });
    },
    with(storage: IndexStorageFor<string>) {
      if (typeof storage !== "object" || storage === null || Array.isArray(storage)) {
        refuseValue(
          "index().with()",
          "storage",
          storage,
          "Pass an object of storage parameters, such as { fillfactor: 70 }.",
        );
      }
      const method = state.method ?? "btree";
      const keys: Readonly<Record<string, readonly string[] | undefined>> = {
        __proto__: null as never,
        btree: ["fillfactor", "deduplicate_items"],
        gin: ["fastupdate", "gin_pending_list_limit"],
        gist: ["fillfactor", "buffering"],
        brin: ["pages_per_range", "autosummarize"],
        hash: ["fillfactor"],
        spgist: ["fillfactor"],
        hnsw: ["m", "ef_construction"],
        ivfflat: ["lists"],
      };
      const known = keys[method];
      if (known !== undefined) closedKeys(`index().with() on ${method}`, storage, known);
      return chain({ ...state, storage: storageRecord(storage) });
    },
    comment(text: string) {
      return chain({ ...state, commentText: text });
    },
  };
  return call;
}

type IndexKey = {
  readonly name: string;
  readonly order?: "desc";
  readonly nulls?: "first" | "last";
  readonly opclass?: string;
};

function elementFrom(handle: IndexKey): IndexElement {
  return {
    column: handle.name,
    ...(handle.order !== undefined ? { order: handle.order } : {}),
    ...(handle.nulls !== undefined ? { nulls: handle.nulls } : {}),
    ...(handle.opclass !== undefined ? { opclass: handle.opclass } : {}),
  };
}

function storageRecord(storage: IndexStorageFor<string>): IndexStorage {
  const out: Record<string, string> = {};
  for (const key of Object.keys(storage).sort()) {
    const value = storage[key];
    if (typeof value === "boolean") out[key] = value ? "on" : "off";
    else if (value !== undefined) out[key] = String(value);
  }
  return out;
}

/**
 * Captures a check expression as text.
 *
 * Column handles become their SQL names, double-quoted when Postgres would fold
 * or reject them bare. This is not a query builder.
 *
 * @param strings - Literal parts
 * @param values - Interpolated columns, text, or numbers
 * @returns The expression `schema()` stores
 */
export function sql(strings: TemplateStringsArray, ...values: readonly SqlValue[]): SqlText {
  let text = strings[0] ?? "";
  for (let index = 0; index < values.length; index += 1) {
    text += sqlValue(values[index]);
    text += strings[index + 1] ?? "";
  }
  return sqlText(text, { strings, values });
}

/**
 * Type name emitted for a table: `tasks` becomes `Tasks`.
 *
 * @param name - Table name
 * @returns A TypeScript identifier
 */
export function emittedTypeName(name: string): string {
  let out = "";
  let capitalize = true;
  for (const char of name) {
    const letter = (char >= "a" && char <= "z") || (char >= "A" && char <= "Z");
    const digit = char >= "0" && char <= "9";
    if (!letter && !digit) {
      capitalize = true;
      continue;
    }
    if (capitalize && letter) {
      out += char.toUpperCase();
      capitalize = false;
      continue;
    }
    out += char;
    capitalize = false;
  }
  // Empty name. `length === 0` is the same check and spends the app startup gate.
  if (!out) return "Table";
  const first = out[0] ?? "";
  if (first >= "0" && first <= "9") {
    return `T${out}`;
  }
  return out;
}

function sqlValue(value: SqlValue | undefined): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "null";
  }
  if (isSqlText(value)) {
    return value.text;
  }
  if ("name" in value && typeof value.name === "string") {
    return printedIdentifier(value.name);
  }
  definition("sql accepts a column, a string, a number, a boolean, or null.");
}

/**
 * Hidden `table.field` keys for relation allowlists on `filters()`.
 *
 * Own-table allow/sort use the calling instance's columns. Related names use
 * this set: each `table(name, …)` replaces that name's entries so a later
 * definition without `.hidden()` does not keep a prior mark (test suites and
 * hot reload redefine the same SQL name).
 */
const hiddenFields = new Set<string>();

function hiddenColumnFields(columns: Readonly<Record<string, object>>): ReadonlySet<string> {
  const fields = new Set<string>();
  for (const field of Object.keys(columns)) {
    const column = columns[field] as { readonly state?: { readonly hidden?: boolean } } | undefined;
    if (column?.state?.hidden === true) fields.add(field);
  }
  return fields;
}

function remember(name: string, columns: Readonly<Record<string, object>>): void {
  const prefix = `${name}.`;
  for (const key of hiddenFields) {
    if (key.startsWith(prefix)) hiddenFields.delete(key);
  }
  for (const field of hiddenColumnFields(columns)) {
    hiddenFields.add(`${name}.${field}`);
  }
}
