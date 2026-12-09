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
  /** `db.<table>.watch(...)`. Returns the subscription. */
  readonly start: (session: unknown, table: string, args: readonly unknown[]) => unknown;
  /** `db.<table>.until(...)`. */
  readonly until: (session: unknown, table: string, args: readonly unknown[]) => Promise<unknown>;
};

/** A partition key value: text, or an integer as a number or a bigint. */
export type PartitionValue = string | number | bigint;

/** `MINVALUE` or `MAXVALUE` from `okmodel/pg/partition`, an open end of a range bound. */
export type PartitionKeyword = { readonly "~bound": "MINVALUE" | "MAXVALUE" };

/** One side of a range bound: a value, a keyword, or one of them for each key column. */
export type PartitionEnd =
  | PartitionValue
  | PartitionKeyword
  | readonly (PartitionValue | PartitionKeyword)[];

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
    readonly nullable: boolean;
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

/**
 * Value returned by `guarded()` from `okmodel/calls`, or by any function an app passes to `db.use`.
 *
 * `use` receives the session of the client it is applied to and returns the
 * members the derived client carries beside it. The core calls `use` and imports
 * nothing the value carries: `db.use(feature)` is the only core method a client
 * feature needs.
 */
export type ClientFeature = {
  readonly "~feature": string;
  readonly use: (session: object) => object;
};

/**
 * Value returned by `topology()` from `okmodel/pg/topology`.
 *
 * `connect` accepts it in place of a URL. The driver's `connect` calls `connect`
 * with its own options and its `open`, and never imports the module the value
 * comes from, so an app that connects to one URL loads none of it.
 */
export type TopologyFeature = {
  readonly "~feature": "topology";
  /** Opens one pool per endpoint and returns the routed client. */
  readonly connect: (options: object, open: unknown) => Promise<unknown>;
};

/**
 * Value returned by `named()` from `okmodel/pg/named`.
 *
 * The connect option `prepared` holds it. Postgres.js, node-postgres, and Neon only
 * read that the value is there and send named statements. Bun.sql reads the rest:
 * `open` loads the second client, and the three functions are what the core calls
 * to hint a statement, read the counters, and refuse a topology.
 */
export type NamedFeature = {
  readonly "~feature": "named";
  /** Connections of the Bun.sql named client. Omitted means the smaller of the pool `max` and 4. */
  readonly max: number | undefined;
  /** Adds the named hint to the options of a read. */
  readonly readOptions: (
    schema: unknown,
    call: unknown,
    plan: unknown,
    options: unknown,
  ) => unknown;
  /** Adds the named hint to the options of a write. */
  readonly writeOptions: (
    schema: unknown,
    op: "insert" | "update" | "delete",
    table: string,
    input: unknown,
    options: object,
    prepared: unknown,
  ) => unknown;
  /** `db.statements()`: what the pool's named statements did. */
  readonly statements: (pool: unknown) => Promise<unknown>;
  /** Bun.sql: the module that opens the second client. Loaded on the first hinted call. */
  readonly open: () => Promise<unknown>;
  /** Bun.sql: OKM1120 for a primary with replicas, which the named client does not serve yet. */
  readonly refuseTopology: () => Error;
  /**
   * Bun.sql: a pool hands the value a function that closes its named client. The next
   * named call opens a new one. {@link NamedFeature.recycle} calls every one.
   */
  readonly track: (recycle: () => Promise<void>) => () => void;
  /** Closes the named clients the pools of this value hold, so a changed result type cannot meet a cached plan. */
  readonly recycle: () => Promise<void>;
};
