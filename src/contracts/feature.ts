/**
 * What the core calls on a feature value. Type only.
 *
 * A feature is a function an app imports and calls. The call returns a plain
 * value that carries its own implementation, and the table option holds it.
 * The core reads these members and never imports the feature module, so an app
 * that does not call the function loads nothing of it and a single-file bundle
 * does not inline it. The host types are `unknown` here because a contract
 * cannot name a higher layer; the feature module types its own parameters.
 * The contract is internal: it is not exported for third parties.
 */

import type { CatalogObject, TablePartition } from "./catalog/types.js";

/**
 * Value returned by `watch()` from `okmodel/pg/watch`.
 *
 * `push` and `feed` are the declaration. The methods are the implementation the
 * core calls: it never imports the module they come from.
 */
export type WatchFeature = {
  readonly "~feature": "watch";
  /** False keeps the methods and installs no trigger. */
  readonly push: boolean;
  /** Durable change feed. `keep` is a duration or milliseconds. */
  readonly feed?: { readonly keep: number | string };
  /**
   * Trigger, function, and feed-table objects for every table that carries this
   * kind of value. The core calls it once per distinct implementation, with the
   * catalog compile input.
   */
  readonly objects: (input: unknown) => readonly CatalogObject[];
  /** `db.<table>.watch(...)` and `db.watch(channel, ...)`. Returns the subscription. */
  readonly start: (
    session: unknown,
    table: string | undefined,
    args: readonly unknown[],
  ) => unknown;
  /** `db.<table>.until(...)`. */
  readonly until: (session: unknown, table: string, args: readonly unknown[]) => Promise<unknown>;
};

/** What the partition compiler receives for one table. */
export type PartitionCompileInput = {
  /** SQL table name. */
  readonly table: string;
  /** The table option `partitions`, as written, or `undefined`. */
  readonly partitions: unknown;
  /** Columns the compiler can see. Names are the field and the SQL name. */
  readonly columns: readonly {
    readonly field: string;
    readonly sql: string;
    readonly dataType: string;
    readonly generated: boolean;
  }[];
  /** Primary, unique, and exclusion column lists, in SQL names. */
  readonly keys: readonly (readonly string[])[];
};

/**
 * Value returned by `partition()` from `okmodel/pg/partition`.
 *
 * `fields` carries the key column names so a type check and the query model can read
 * them. `compile` and `check` are the implementation the core calls.
 *
 * @typeParam TKey - Column names the partition key may use
 */
export type PartitionFeature<TKey extends string = string> = {
  readonly "~feature": "partition";
  /** Type only: the key column names. */
  readonly "~key"?: TKey;
  /** Partition key field names. Empty when the declaration has no usable key. */
  readonly fields: readonly string[];
  /** Compiles the declaration into the catalog partition, or throws OKM1920 or OKM1932. */
  readonly compile: (input: PartitionCompileInput) => TablePartition;
  /** Refuses a foreign key that targets a partitioned table without its key. Runs once, after every table. */
  readonly check: (objects: readonly CatalogObject[]) => void;
};

/**
 * A validation rule, as the core holds it.
 *
 * `v.*` from `okmodel/validate` makes it. A rule on a field or in the table
 * `validate` option is the declaration: a table that holds one validates its
 * writes. The methods are the implementation the core calls, so the core never
 * imports `okmodel/validate`, and an app that declares no rule loads none of it.
 * The host types are `unknown` here because a contract cannot name a higher
 * layer; the validate module types its own parameters.
 */
export type ValidateFeature = {
  readonly "~feature": "validate";
  /**
   * Checks one write and returns its input, with transforms applied.
   *
   * Returns a promise only when a rule on the path does. Throws OKM1200 for a
   * failed check. `model` is the table model, `op` is `insert` or `update`, and
   * `tenancy` is the schema's tenancy option, or `undefined`.
   */
  readonly prepare: (
    model: unknown,
    op: "insert" | "update",
    input: unknown,
    tenancy: unknown,
  ) => unknown;
  /**
   * Runs once for each handle of a table that validates.
   *
   * It installs members that refuse the handle methods 0.11 had, naming their
   * replacement.
   */
  readonly handle: (api: Record<string, unknown>, table: string) => void;
};
