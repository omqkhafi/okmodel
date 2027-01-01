/**
 * Runtime table model the read path compiles against.
 *
 * `schema()` fills it once. Query planning does not walk column builders again.
 */

import type { ValidateFeature, WatchFeature } from "../../contracts/feature.js";
import type { ClientFill } from "../../contracts/generator.js";
import type { AnyTable } from "./table.js";

/** One column the planner can filter, select, decode, and write. */
export type ColumnModel = {
  /** Field name. */
  readonly field: string;
  /** SQL name, already checked as an identifier. */
  readonly sql: string;
  /** Catalog type, used when a value is projected through JSON. */
  readonly dataType: string;
  /**
   * Whether the column accepts null.
   *
   * `false` means `NOT NULL`, including every primary key. A keyset sort key
   * copies that and skips the null branch. Absent when this model did not
   * record it; the planner then keeps the null branch.
   */
  readonly nullable?: boolean;
  /** Codec encode. Identity text still returns the same string. */
  readonly encode: (value: unknown) => string;
  /**
   * Codec decode.
   *
   * Omitted when the wire text is the TypeScript value, so a row does not
   * call a codec it does not need.
   */
  readonly decode: ((wire: string) => unknown) | undefined;
  /**
   * Excluded from a default select. Named selects still return it. Includes never return it.
   *
   * `"filter"` is still excluded, and `where` and `orderBy` may name it.
   * `true` is excluded and refused there (OKM1120).
   */
  readonly hidden: boolean | "filter";
  /**
   * Redacted in logs, errors, `inspect()`, and `explain()`.
   *
   * A selected read still returns the value.
   */
  readonly sensitive: boolean;
  /** The `.generated()` callback. Tooling reads which columns the expression reads. */
  readonly generatedBuild?: (columns: Readonly<Record<string, never>>) => unknown;
  /** A generated `tsvector` that is hidden only because it is generated. */
  readonly hiddenByDefault?: true;
  /** Refused when present in insert or update input, unless `{ allow }` names it. */
  readonly guarded: boolean;
  /** Included in insert and update. Guarded, generated, and omitted columns are not. */
  readonly writable: boolean;
  /** Refused on update. Insert may still set it. A caller-supplied primary key. */
  readonly guardUpdate: boolean;
  /**
   * A primary-key column that is also in the partition key. `update` may change it, and moves
   * the row, when `where` names its current value. Set only where `guardUpdate` is.
   */
  readonly move?: true;
  /**
   * Catalog-output label for a client default.
   *
   * The hashed catalog does not store it. Changing the generator does not
   * change the catalog hash.
   */
  readonly clientDefault?: "client";
  /** Called once per inserted row when the field is omitted. */
  readonly fill?: ClientFill;
  /**
   * Encodes one array element.
   *
   * Present on array columns. `arr.append` and `arr.remove` use it.
   */
  readonly elementEncode?: (value: unknown) => string;
  /**
   * Object kinds the codec takes as input, named by `Object.prototype.toString`.
   *
   * Absent when the codec takes only scalars; the planner then rejects every
   * object for the column (OKM1121).
   */
  readonly accepts?: readonly string[] | undefined;
  /** Mode of a date or time column, after `defaults.time`. Absent on other columns. */
  readonly time?: "iso" | "date" | "temporal";
};

/**
 * One table a morph include can return.
 *
 * `type` is the table's TypeScript name, which is what the type column stores.
 */
type MorphTarget = {
  readonly type: string;
  readonly table: string;
  /** SQL name of the target table. */
  readonly sql: string;
  /** SQL name of the target's single primary-key column. */
  readonly keySql: string;
};

/**
 * A polymorphic pair: a type column and an id column.
 *
 * `to` is the owner side (one of several tables). `many` is the reverse on a target.
 * Absent on every other relation, so a normal relation does not carry it.
 */
export type MorphModel = {
  readonly direction: "to" | "many";
  /** Column stem. The fields are `${name}Type` and `${name}Id`. */
  readonly name: string;
  readonly typeField: string;
  readonly idField: string;
  /** SQL name of the type column. */
  readonly typeSql: string;
  /** SQL name of the id column. */
  readonly idSql: string;
  /** On a reverse many, the table name stored in the type column. */
  readonly typeValue?: string;
  readonly targets: readonly MorphTarget[];
};

/**
 * A resolved relation.
 *
 * The join is always `related.{remote} = this.{local}`.
 */
export type RelationModel = {
  readonly name: string;
  readonly kind: "one" | "many";
  /** Related table's TypeScript name. */
  readonly table: string;
  /** SQL names on this table. */
  readonly local: readonly string[];
  /** SQL names on the related table. */
  readonly remote: readonly string[];
  /**
   * Set on a morph relation.
   *
   * The include planner reads `to`. A reverse many reads `many` and emits
   * through {@link RelationModel.through}.
   */
  readonly morph?: MorphModel;
  /**
   * Set on a `manyThrough` relation.
   *
   * `local` and `remote` then join the join table to this table: `remote` names
   * columns of the join table. The pairs below join the join table to `table`.
   */
  readonly through?: {
    /** Join table, by its TypeScript name. */
    readonly table: string;
    /** SQL names on the join table. */
    readonly local: readonly string[];
    /** SQL names on the related table. */
    readonly remote: readonly string[];
    /**
     * Writes the join-table source and its link to the parent.
     *
     * The relation carries its own emitter, so a schema without `manyThrough`
     * does not ship it. The planner passes its helpers in.
     */
    readonly emit: ThroughEmit;
  };
};

/** Where a planner writes SQL text and statement marks. */
export type RelationSink = {
  text(value: string): void;
  param(encoded: string): void;
  mark(token: string): void;
};

/** A table with its columns and relations indexed by name, as the planner holds it. */
type PlannedTable = {
  readonly model: TableModel;
  readonly columns: ReadonlyMap<string, ColumnModel>;
  readonly relations: ReadonlyMap<string, RelationModel>;
  readonly names: readonly string[];
};

/** The planner helpers a relation emitter calls. */
type RelationPlanner = {
  /** Writes `child.remote = parent.local` for each key column. */
  readonly join: (
    sink: RelationSink,
    parent: string,
    child: string,
    relation: RelationModel,
  ) => void;
  /** Writes `where` predicates, including tenancy and active-set ones, for a table. */
  readonly where: (
    schema: QuerySchema,
    table: PlannedTable,
    where: unknown,
    sink: RelationSink,
    alias: string,
    depth: number,
    appended: boolean,
  ) => void;
  /** Indexes a schema's tables by TypeScript name. */
  readonly indexes: (schema: QuerySchema) => ReadonlyMap<string, PlannedTable>;
  /** Quotes an identifier. */
  readonly quote: (name: string) => string;
};

/**
 * Writes `<join> <alias> join <table> ... where <link to parent>` for a
 * `manyThrough` relation. The caller adds the related table's own predicates.
 */
export type ThroughEmit = (
  planner: RelationPlanner,
  schema: QuerySchema,
  relation: RelationModel,
  child: PlannedTable,
  sink: RelationSink,
  parent: string,
  alias: string,
  depth: number,
) => void;

/**
 * One foreign key the archive path follows.
 *
 * `local` and `remote` are SQL names, in the same order. `at` and `id` are
 * the other table's archive columns.
 */
export type ArchiveLink = {
  readonly table: string;
  readonly sql: string;
  /** `"ns"."table"` of the linked table, as `TableModel.ref`. */
  readonly ref: string;
  readonly at: string;
  readonly id: string;
  readonly local: readonly string[];
  readonly remote: readonly string[];
};

/**
 * Archive columns and the children and parents resolved at schema time.
 *
 * Absent when the table is not archivable, so a normal table does not carry it.
 */
export type ArchiveModel = {
  /** SQL name of `archivedAt`. */
  readonly at: string;
  /** SQL name of `archiveId`. */
  readonly id: string;
  /** Field name of `archivedAt`. */
  readonly atField: string;
  /** Field name of `archiveId`. */
  readonly idField: string;
  /** Children archived and restored with this row. */
  readonly cascade: readonly ArchiveLink[];
  /** Archivable tables this row references. Restore refuses an archived one. */
  readonly parents: readonly ArchiveLink[];
};

/** One table, keyed by its TypeScript name on the schema. */
export type TableModel = {
  readonly name: string;
  readonly sql: string;
  /**
   * Schema the table lives in.
   *
   * `public` until `connect` places the schema: the catalog namespace from
   * `.okm/namespace` for a managed table, the snapshot namespace from
   * `.okm/externals` for an `external(...)` table.
   */
  readonly ns: string;
  /**
   * The catalog namespace, set by `connect` on a table it placed elsewhere.
   *
   * Absent when the table is in that namespace, which is then `ns`. A catalog
   * object that is not a table, such as a `searchLanguage()`, lives there.
   */
  readonly catalog?: string;
  /**
   * Schema the table's `namespace` option names. Absent when the option is not set.
   *
   * `connect` places a managed table here instead of the catalog namespace.
   */
  readonly namespace?: string;
  /**
   * `"ns"."table"`, quoted once when the model is made or placed.
   *
   * Every statement prints this string and never the bare `sql` name, so a
   * table of the same name in another schema cannot be read instead.
   */
  readonly ref: string;
  /** The table is `external(...)`: another catalog owns it. Absent on a managed table. */
  readonly external?: true;
  /** Primary-key field names, in catalog order. */
  readonly primary: readonly string[];
  /**
   * Field lists that `onConflict.on` may name.
   *
   * Each list is a primary key or a unique constraint. Order is the catalog order.
   */
  readonly uniques: readonly (readonly string[])[];
  readonly columns: readonly ColumnModel[];
  readonly relations: readonly RelationModel[];
  /**
   * Traits that apply to this table.
   *
   * Absent when it has none. Writes read `touch` and `sealed` from here.
   */
  readonly traits?: readonly {
    readonly name: string;
    readonly touch?: readonly string[];
    readonly sealed?: readonly string[];
    /** Library data from `trait({ meta })`. Not in the catalog. */
    readonly meta?: unknown;
  }[];
  /**
   * A column is hidden or sensitive.
   *
   * Absent when none are, so a normal table does not carry the flag.
   */
  readonly conceal?: true;
  /**
   * The table is `unlogged`, or the view reads one that is. A standby cannot read it, so a topology reads it on the primary.
   *
   * Absent for a logged table.
   */
  readonly unlogged?: true;
  /**
   * `file.ts:line` where the table was defined.
   *
   * Absent on a catalog loaded from a build artifact. Not part of the hash.
   */
  readonly source?: string;
  /**
   * Archive columns, cascade, and parent links.
   *
   * Absent when the table is not archivable.
   */
  readonly archive?: ArchiveModel;
  /**
   * The table's presets by name: its own and its traits', merged.
   *
   * Absent when it has none, so a normal table does not carry the key. The
   * values are the author's functions; the preset module runs them.
   */
  readonly presets?: Readonly<Record<string, unknown>>;
  /**
   * Statement-level wake for `db.<table>.watch`.
   *
   * Absent when the table does not set `watch`. `push` is false when the
   * table asked for the timer only. `tenant` is the tenant field names, in
   * key order, when a scoped watcher should ignore other tenants. A `via()`
   * table holds them too, and has no column of those names.
   */
  readonly watch?: {
    readonly push: boolean;
    readonly tenant?: readonly string[];
    /**
     * Retention passed to `watch.feed`. A number is milliseconds. A string is
     * a duration. Parsed when the feed runs and when the catalog compiles.
     */
    readonly feed?: { readonly keep: number | string };
    /** The value `watch()` made. The client calls it; the core never imports its module. */
    readonly feature: WatchFeature;
  };
  /**
   * The validation this table declared.
   *
   * Absent when no field and no `validate` option holds a rule, and then a write
   * does not validate. `feature` is the first rule's value: the core calls it and
   * never imports the module that made it. `source` is the table as declared. `held` is
   * the effective columns by field, which the checks read the column types from.
   */
  readonly validate?: {
    readonly feature: ValidateFeature;
    readonly source: AnyTable;
    readonly held: ReadonlyMap<
      string,
      {
        readonly state: {
          readonly typeLabel?: string | undefined;
          readonly enumLabels?: readonly string[] | undefined;
        };
      }
    >;
  };
  /**
   * Partition key field names.
   *
   * Absent when the table is not partitioned. A query warning reads this.
   * The compiler that expands bounds is not on this object.
   */
  readonly partitionKey?: readonly string[];
};

/**
 * Rules and derived checks for one table.
 *
 * Field rules and picklists are stored here. Column codecs stay on {@link ColumnModel}.
 */
export type ValidationModel = {
  /** Cross-field rules from the table `validate` option, in source order. */
  readonly row: readonly unknown[];
  /** Per-field rules. Absent fields have none. */
  readonly fields: Readonly<Record<string, readonly unknown[]>>;
  /** Insert must include these fields. */
  readonly required: readonly string[];
  /** `null` is rejected. Includes columns that have a default. */
  readonly notNull: readonly string[];
  /** Picklist values, keyed by field. Absent fields have no list. */
  readonly pick: Readonly<Record<string, readonly string[]>>;
};

/**
 * One opt-in feature attaching methods to the client or a table handle.
 *
 * Tenancy supplies `for()` and `unscoped()`. Archivable supplies `archive()`,
 * `restore()`, `withArchived()`, and `onlyArchived()`. Core only calls the list.
 */
export type SchemaHook = (target: Record<string, unknown>, ctx: SchemaHookCtx) => void;

/**
 * What the client passes to a {@link SchemaHook}.
 *
 * A client-level call sets `handle`, `hide` and `session`, once per client, whether or not a table is
 * ever read. A table-level call sets `table`, once per handle, when that handle is first built.
 */
export type SchemaHookCtx = {
  /** The handle of one table, built on the first call. `undefined` for a name the client has no table for. */
  readonly handle?: (name: string) => unknown;
  /** Takes a table off the client and off `table(name)`. */
  readonly hide?: (name: string) => void;
  readonly scoped?: boolean;
  readonly open?: (scope: { readonly value: string } | { readonly unscoped: string }) => unknown;
  /** Opens a client whose `db.with()` settings are `merge` of the current ones. */
  readonly set?: (
    merge: (
      current: readonly (readonly [string, string])[] | undefined,
    ) => readonly (readonly [string, string])[],
  ) => unknown;
  readonly table?: string;
  readonly view?: "with" | "only";
  /** The last preset chained on this handle. Absent when none is. */
  readonly uses?: PresetUse | undefined;
  readonly reopen?: (view?: "with" | "only") => Record<string, unknown>;
  readonly session?: object;
};

/**
 * One preset call on a table handle: the call before it, its name, and its arguments.
 *
 * A chain is a linked list, newest first, so adding a call allocates one tuple.
 */
export type PresetUse = readonly [
  before: PresetUse | undefined,
  name: string,
  args: readonly unknown[],
];

/** Schema fields the read path and `connect()` read. */
export type QuerySchema = {
  readonly "~byName": { readonly [name: string]: { readonly "~row": unknown } };
  readonly model: Readonly<Record<string, TableModel>>;
  readonly requires?: { readonly postgres?: string } | undefined;
  /** Column tenancy, when the schema set it. The methods live on that object. */
  readonly tenancy?: import("./tenancy.js").ColumnTenancy;
  /**
   * Opt-in methods for the client and table handles.
   *
   * Absent when the schema uses none, so a featureless app does not carry the key.
   */
  readonly hooks?: readonly SchemaHook[];
  /** `schema({ computed })`: table name, then value name, to the callback as declared. */
  readonly computed?: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;
};
