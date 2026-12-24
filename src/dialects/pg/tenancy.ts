/**
 * The tenancy object `schema()` calls once.
 *
 * The methods live on the value `columnTenancy()` returns from `okmodel/tenancy`.
 * This file only names them. An application that never imports that subpath
 * does not load them.
 */

import type { Names } from "./casing.js";
import type { ColumnBuilder, FlagTrue, PlainFlags } from "./column.js";
import type { SchemaHookCtx } from "./model.js";
import { definition } from "./misuse.js";
import type { AnyTable } from "./table.js";

/**
 * A guarded tenant column, one per tenant table.
 *
 * Insert and update omit it. The client fills it from the scope.
 * `integer` is a number. `uuid`, `text`, and `bigint` are strings.
 */
type TenantJs<Type extends string> = Type extends "integer" ? number : string;

export type TenantFields<Key extends string, Type extends string = "uuid"> = {
  readonly [K in Key]: ColumnBuilder<TenantJs<Type>, FlagTrue<PlainFlags, "guarded">>;
};

/**
 * One tenant value, or a reason for leaving the scope. The value is not a cache key.
 *
 * `values` is set when the tenant is several keys. `value` stays the first key,
 * which is what a single-key scope already stored.
 */
export type TenantCall =
  | { readonly value: string; readonly values?: Readonly<Record<string, string>> }
  | { readonly unscoped: string };

/** Text the scope predicate writes. The planner's sink has these methods. */
export type TenancyText = {
  text(value: string): void;
  param(encoded: string): void;
  mark(token: string): void;
};

/** `for()` and `unscoped()` plus the table names the root client keeps. */
export type TenancyClient = {
  readonly names: readonly string[];
  readonly for?: (input: unknown) => unknown;
  readonly unscoped?: (reason: string) => unknown;
};

/** One inspect rule the tenancy object recorded. */
export type TenancyRule = {
  readonly rule: string;
  readonly contribution: string;
  readonly provenance: string;
  readonly source?: string;
};

/**
 * Column tenancy passed to `schema({ tenancy })`.
 *
 * `columnTenancy()` from `okmodel/tenancy` builds it. `rewrite` runs once,
 * before compile. The other methods are the planner and the client.
 */
export type ColumnTenancy = {
  readonly key: string;
  /** Every tenant field, in declaration order. One entry for column tenancy. */
  readonly keys?: readonly string[];
  readonly type: "uuid" | "text" | "integer" | "bigint";
  readonly strategy: string;
  /**
   * Tables with the tenant column, widened uniques, and composite references.
   *
   * `signed` is true when the schema has a signed session context, which a row-level security
   * tenancy reads its policies from.
   */
  rewrite(tables: readonly AnyTable[], names: Names, signed?: boolean): readonly AnyTable[];
  /** Path table: isolation follows a relation instead of a tenant column. */
  isPath?(table: string): boolean;
  /**
   * Steps from a path table to the tenant table.
   *
   * Absent when `table` has its own tenant column.
   */
  pathOf?(table: string):
    | readonly {
        readonly child: string;
        readonly parent: string;
        readonly localField: string;
        readonly remoteField: string;
      }[]
    | undefined;
  /**
   * Writes a locking `EXISTS` for an insert into a path table.
   *
   * @returns `false` when `table` is not a path table
   */
  lockPredicate?(input: {
    readonly table: string;
    /** The schema's table models, so a path hop prints its parent's `ref`. */
    readonly refs?: Readonly<Record<string, { readonly ref: string }>>;
    readonly fieldSql: (field: string) => string | undefined;
    readonly alias: string;
    readonly appended: boolean;
    readonly scope: TenantCall | undefined;
    readonly sink: TenancyText;
  }): boolean;
  /**
   * Checks a path update's new parent in the same statement.
   *
   * A column-tenant table ignores it.
   */
  noteParent?(
    table: string,
    set: Readonly<Record<string, unknown>>,
    sink: TenancyText,
    scope: TenantCall | undefined,
    fieldSql: (field: string) => string | undefined,
    refs?: Readonly<Record<string, { readonly ref: string }>>,
  ): void;
  /** The guarded uuid column, for emitted row types. */
  column(): object;
  predicate(input: {
    readonly table: string;
    /** The schema's table models, so a path hop prints its parent's `ref`. */
    readonly refs?: Readonly<Record<string, { readonly ref: string }>>;
    readonly fieldSql: (field: string) => string | undefined;
    readonly alias: string;
    readonly appended: boolean;
    readonly scope: TenantCall | undefined;
    readonly sink: TenancyText;
  }): boolean;
  guard(table: string, field: string, kind: "where" | "insert" | "update"): void;
  stamp(table: string, rows: Record<string, unknown>[], scope: TenantCall | undefined): void;
  client(input: {
    readonly names: readonly string[];
    readonly scoped: boolean;
    readonly open: (scope: TenantCall) => unknown;
  }): TenancyClient;
  rules(
    table: string,
    source: string | undefined,
    scope: TenantCall | undefined,
  ): readonly TenancyRule[];
  /**
   * Attaches `for()` and `unscoped()` on the root client.
   *
   * The same hook archivable uses for its table methods.
   *
   * @param target - The client object
   * @param ctx - The scope, and the calls that read or hide one table
   */
  hook(target: Record<string, unknown>, ctx: SchemaHookCtx): void;
  /**
   * Treats a view that exposes the tenant key as tenant-scoped.
   *
   * The predicate then applies to reads of that view. A view that does not
   * expose the key is refused earlier (OKM1820) unless it is `global`.
   *
   * @param name - Client name of the view
   */
  scopeView(name: string): void;
  missing(table: string): never;
};

/**
 * Reads `schema({ tenancy })`.
 *
 * Omitted stays `undefined`. Anything else must carry `rewrite`. The strategy
 * name stays on the object from `okmodel/tenancy`. This file does not list them.
 *
 * @param value - The option the caller passed
 * @returns The tenancy object, or `undefined`
 */
export function readTenancy(value: unknown): ColumnTenancy | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof (value as Record<string, unknown>).rewrite !== "function"
  ) {
    definition("schema() tenancy must be columnTenancy() from okmodel/tenancy.");
  }
  return value as ColumnTenancy;
}

const logicalUniques = new WeakMap<object, Set<string>>();

/**
 * Marks a unique key that tenancy synthesized from a column or a path.
 *
 * The object key stays the name key (`title`, `email`). The SQL name stays
 * the name built from the columns. An author key is not marked, so that key
 * is the stored constraint name.
 *
 * @param unique - The unique map on the rewritten table
 * @param key - The object key to keep as a name key
 */
export function markLogicalUnique(unique: object, key: string): void {
  const held = logicalUniques.get(unique);
  if (held === undefined) {
    logicalUniques.set(unique, new Set([key]));
    return;
  }
  held.add(key);
}

/**
 * Reports whether tenancy synthesized this unique key.
 *
 * @param unique - The unique map the compiler is reading
 * @param key - The object key
 * @returns `true` when the SQL name must stay the generated column name
 */
export function isLogicalUnique(unique: object, key: string): boolean {
  return logicalUniques.get(unique)?.has(key) === true;
}
