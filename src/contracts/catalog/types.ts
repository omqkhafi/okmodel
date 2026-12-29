/**
 * Catalog kinds, identity, and the shared envelope.
 *
 * Every object uses one envelope (kind, identity, owner, definition,
 * dependencies, provenance). Kinds other than table, column, index,
 * constraint, sequence, and type (enum) are named here so a later prompt
 * can fill them in without changing the envelope.
 */

/** Who may change an object. `ignored` is invisible to diffs. */
export const OWNERS = ["managed", "external", "ignored"] as const;

/** Ownership stored on every catalog object. */
export type Owner = (typeof OWNERS)[number];

/**
 * Object kinds from spec section 5.7.
 *
 * Built in this layer: table, column, index, constraint, sequence, and type.
 * A type object is an enum (ordered labels) or a domain (base type and check).
 */
export const OBJECT_KINDS = [
  "table",
  "column",
  "index",
  "constraint",
  "sequence",
  "view",
  "materializedView",
  "type",
  "function",
  "trigger",
  "eventTrigger",
  "policy",
  "extension",
  "searchLanguage",
  "role",
  "grant",
  "defaultPrivilege",
] as const;

/** A catalog object kind. */
export type ObjectKind = (typeof OBJECT_KINDS)[number];

/** Kinds that have factories in this layer. */
export const BUILT_KINDS = ["table", "column", "index", "constraint", "sequence", "type"] as const;

/** A kind this layer can construct. */
export type BuiltKind = (typeof BUILT_KINDS)[number];

/**
 * Lifecycle operations a kind declares.
 *
 * Spec section 5.7: create, replace when compatible, alter, drop, and
 * recreate-with-dependents.
 */
export const OBJECT_OPERATIONS = [
  "create",
  "replace",
  "alter",
  "drop",
  "recreateWithDependents",
] as const;

/** One lifecycle operation. */
export type ObjectOperation = (typeof OBJECT_OPERATIONS)[number];

/**
 * Operations each kind declares.
 *
 * Roles are created and altered in place and are never dropped (D119).
 * Materialized views have no replace. Grants and default privileges are
 * declared so the map covers section 5.7; those objects are not built here.
 */
export const KIND_OPERATIONS: { readonly [K in ObjectKind]: readonly ObjectOperation[] } = {
  table: ["create", "alter", "drop", "recreateWithDependents"],
  column: ["create", "alter", "drop", "recreateWithDependents"],
  index: ["create", "drop", "recreateWithDependents"],
  constraint: ["create", "alter", "drop", "recreateWithDependents"],
  sequence: ["create", "alter", "drop"],
  view: ["create", "replace", "drop", "recreateWithDependents"],
  materializedView: ["create", "drop", "recreateWithDependents"],
  type: ["create", "alter", "drop"],
  function: ["create", "replace", "drop", "recreateWithDependents"],
  trigger: ["create", "drop", "recreateWithDependents"],
  eventTrigger: ["create", "alter", "drop", "recreateWithDependents"],
  policy: ["create", "alter", "drop"],
  extension: ["create", "alter", "drop"],
  searchLanguage: ["create", "alter", "drop"],
  role: ["create", "alter"],
  grant: ["create", "drop"],
  defaultPrivilege: ["create", "alter", "drop"],
};

/**
 * A schema name.
 *
 * `static` is a concrete schema. `template` keeps a pattern such as
 * `tenant_{id}`. Snapshots and diffs store the template.
 */
export type Namespace =
  | { readonly form: "static"; readonly name: string }
  | { readonly form: "template"; readonly pattern: string };

/**
 * A table (or other namespace-qualified parent) inside a namespace.
 *
 * The namespace may be a template. It is not resolved here.
 */
export type ObjectRef = {
  readonly namespace: Namespace;
  readonly name: string;
};

/** Identity of a table, view, materialized view, sequence, or type. */
export type NamespaceIdentity = {
  readonly kind: "table" | "view" | "materializedView" | "sequence" | "type" | "searchLanguage";
  readonly namespace: Namespace;
  readonly name: string;
};

/**
 * Identity of an object that lives on a parent table.
 *
 * Columns, indexes, and constraints use `(parent, name)`. Triggers and
 * policies use `(table, name)`, the same shape.
 */
export type AnchoredIdentity = {
  readonly kind: "column" | "index" | "constraint" | "trigger" | "policy";
  readonly parent: ObjectRef;
  readonly name: string;
};

/** Function identity. Argument types keep overloads distinct. */
export type FunctionIdentity = {
  readonly kind: "function";
  readonly namespace: Namespace;
  readonly name: string;
  readonly argTypes: readonly string[];
};

/**
 * Grant identity.
 *
 * The key is `(role, object, privilege)`. It is not a stored identifier and
 * is exempt from the dialect length limit (D119).
 */
export type GrantIdentity = {
  readonly kind: "grant";
  readonly role: string;
  readonly object: GrantObjectRef;
  readonly privilege: string;
};

/**
 * What a grant attaches to.
 *
 * `namespace` is the schema itself. A function's `name` is `name(argTypes)`
 * so overloads stay distinct without a second field. The key is not a stored
 * identifier (D119).
 */
export type GrantObjectRef = {
  readonly kind:
    | "table"
    | "view"
    | "materializedView"
    | "sequence"
    | "function"
    | "procedure"
    | "namespace"
    | "type";
  readonly namespace: Namespace;
  readonly name: string;
};

/**
 * Default-privilege identity.
 *
 * The key is `(forRole, namespace, objectKind, grantee, privilege)`. It is
 * exempt from the dialect length limit (D119).
 */
export type DefaultPrivilegeIdentity = {
  readonly kind: "defaultPrivilege";
  readonly forRole: string;
  readonly namespace: Namespace;
  readonly objectKind: string;
  readonly grantee: string;
  readonly privilege: string;
};

/** Role identity. Roles are cluster objects and have no namespace. */
export type RoleIdentity = {
  readonly kind: "role";
  readonly name: string;
};

/** Extension identity. Extensions are database-scoped and have no namespace. */
export type ExtensionIdentity = {
  readonly kind: "extension";
  readonly name: string;
};

/**
 * Event-trigger identity.
 *
 * The name is unique in the database. It is not anchored to a table or a schema.
 */
type EventTriggerIdentity = {
  readonly kind: "eventTrigger";
  readonly name: string;
};

/**
 * Canonical extension record.
 *
 * `version` is an exact pin (`1.6`) or a floor (`>=0.7`). Absent means
 * unpinned: the installed version is information and drift ignores it.
 */
export type ExtensionDefinition = {
  /** Schema the extension is installed in. */
  readonly schema: string;
  /** Whether `ALTER EXTENSION … SET SCHEMA` is allowed. */
  readonly relocatable: boolean;
  readonly version?: string;
};

/** Stable identity. The variant depends on the kind. */
export type ObjectIdentity =
  | NamespaceIdentity
  | AnchoredIdentity
  | FunctionIdentity
  | GrantIdentity
  | DefaultPrivilegeIdentity
  | RoleIdentity
  | ExtensionIdentity
  | EventTriggerIdentity;

/**
 * Where an object, a query, or a rule came from.
 *
 * `source` is the authoring location (`schema.ts:12`). It is recorded when
 * the object is defined and is not part of the catalog hash.
 */
export type Provenance = {
  readonly origin: "file" | "trait" | "extension";
  readonly name: string;
  readonly source?: string;
};

/**
 * An edge to another object.
 *
 * A target whose kind is `column` is column granularity. Any other kind is
 * object granularity.
 */
export type DependencyEdge = {
  readonly target: ObjectIdentity;
};

/** How a partitioned table assigns rows. */
export type PartitionMethod = "range" | "list" | "hash";

/** One value of a range endpoint: text, or `MINVALUE` or `MAXVALUE`. */
export type PartitionEndpointValue = string | { readonly keyword: "MINVALUE" | "MAXVALUE" };

/**
 * One side of a range bound. A bare string is one plain value, which is every
 * endpoint of a one-column key without a keyword. A list holds one value for
 * each key column, and is the only form that carries a keyword.
 */
export type PartitionEndpoint = string | readonly PartitionEndpointValue[];

/**
 * One partition bound, stored so a declared child and a read child compare
 * as the same value.
 *
 * A time bound is a UTC instant with an explicit `+00` offset. Numeric bounds
 * are decimal text. List values are the author's literals, and `null` is a
 * real NULL.
 */
export type PartitionBound =
  | { readonly kind: "range"; readonly from: PartitionEndpoint; readonly to: PartitionEndpoint }
  | { readonly kind: "list"; readonly values: readonly (string | null)[] }
  | { readonly kind: "hash"; readonly modulus: number; readonly remainder: number }
  | { readonly kind: "default" };

/**
 * One child OKM created or read. The SQL name is `{table}_{suffix}`.
 *
 * `sub` is set when the child is partitioned itself, one level down, by an explicit map. Its
 * grandchildren are named `{table}_{suffix}_{suffix}`.
 */
export type PartitionChild = {
  readonly suffix: string;
  readonly bound: PartitionBound;
  readonly sub?: TablePartition;
};

/**
 * A managed range rule.
 *
 * Postgres does not store this. Introspection leaves it unset, and plan
 * comparison ignores it. `okm partitions maintain` reads it from the declared
 * catalog.
 */
export type PartitionRule = {
  readonly every: string;
  readonly from: string;
  readonly ahead: number;
  readonly at?: string;
  readonly keepFor?: string;
  readonly keepThen?: "detach" | "drop";
};

/** Partition declaration stored on a table. Absent fields match an older catalog. */
export type TablePartition = {
  readonly method: PartitionMethod;
  readonly columns: readonly string[];
  /**
   * The key when it is one expression, as SQL. `columns` is then empty. A declaration prints it
   * from `okmodel/expr`, and introspection reads `pg_get_expr(partexprs)`. A comparison against a
   * live table reprints the declared text on the server first, like an index expression.
   */
  readonly expression?: string;
  /** `external` when another tool owns the children. Absent on a parent-only read. */
  readonly ownership?: "managed" | "external";
  readonly children?: readonly PartitionChild[];
  readonly rule?: PartitionRule;
  /** Hash modulus. Absent on range and list. Comparison uses the children. */
  readonly count?: number;
};

/**
 * Table-level row security when no policy carries it.
 *
 * Absent means row security is off. Policies carry enable and force when
 * the table has any, so this is set only for a table with no policy.
 */
export type RowSecurity = {
  readonly enable: boolean;
  readonly force: boolean;
};

/**
 * Unlogged, fillfactor, and per-table autovacuum, as the catalog stores them.
 *
 * Absent on a table that does not set `storage`. `unlogged` is present only
 * when the table is unlogged. Autovacuum keys are the SQL parameter names and
 * the values are canonical text (`true`, `500`, `0.02`), so the hash does not
 * depend on how the author spelled a number.
 */
export type TableStorage = {
  readonly unlogged?: true;
  readonly fillfactor?: number;
  readonly autovacuum?: Readonly<Record<string, string>>;
};

/** Table definition. Columns, indexes, and constraints are their own objects. */
export type TableDefinition = {
  readonly partition?: TablePartition;
  /** Enable and force when the table has no policy. Absent means off. */
  readonly rowSecurity?: RowSecurity;
  /** Absent when the table is logged and uses Postgres defaults. */
  readonly storage?: TableStorage;
};

/**
 * Column definition.
 *
 * `dataType` is the type name (`uuid`, `text`, `varchar(200)`), not a SQL
 * expression. At most one of `defaultExpression`, `identity`, and `generated`
 * is set.
 */
export type ColumnDefinition = {
  readonly dataType: string;
  readonly nullable: boolean;
  readonly defaultExpression?: string;
  readonly identity?: {
    readonly always: boolean;
    readonly start?: string;
    readonly increment?: string;
    readonly min?: string;
    readonly max?: string;
    readonly cache?: string;
    readonly cycle?: boolean;
  };
  /**
   * Counter series for a number people see.
   *
   * Absent on a native sequence and on every column that is not one.
   * A schema that does not use it keeps the previous column hash.
   */
  readonly series?: SeriesDefinition;
  readonly generated?: { readonly stored: boolean; readonly expression: string };
  /**
   * Collation name, such as `C`.
   *
   * Absent when the column uses the type's default collation. A client
   * generator is not stored here.
   */
  readonly collation?: string;
  /**
   * Name of a NOT NULL constraint that is not validated.
   *
   * Introspection sets it on PostgreSQL 18 when `nullable` is false and the
   * constraint is `NOT VALID`, so rows with NULL may still exist. Absent
   * otherwise, and never set on a nullable column. A schema does not declare
   * it. The planner validates the constraint when the schema says NOT NULL.
   */
  readonly unvalidatedNotNull?: string;
};

/**
 * Index definition.
 *
 * `nameKey` is the stable token the name was generated from. It does not
 * follow a later field rename. Column order is significant.
 */
/**
 * One key of an index that is not a plain ascending column.
 *
 * A column key sets `column`. An expression key sets `expression`. `order`,
 * `nulls`, and `opclass` are present only when they are not the btree default.
 */
export type IndexElement = {
  readonly column?: string;
  readonly expression?: string;
  readonly order?: "desc";
  readonly nulls?: "first" | "last";
  readonly opclass?: string;
};

/**
 * Storage parameters, as Postgres reports them.
 *
 * Keys are sorted. Values are the text `reloptions` uses (`90`, `on`, `off`),
 * so a round trip matches `pg_get_indexdef`.
 */
export type IndexStorage = Readonly<Record<string, string>>;

/**
 * One index as the catalog stores it.
 *
 * `method` is absent for btree. `include` is absent when there are no covering columns.
 */
export type IndexDefinition = {
  readonly columns: readonly string[];
  readonly unique: boolean;
  readonly nameKey: string;
  readonly predicate?: string;
  readonly expression?: string;
  /** Absent means btree. A btree index does not store the method. */
  readonly method?: string;
  /** Covering columns. Absent when the index has none. */
  readonly include?: readonly string[];
  /** Keys that are not a plain ascending column list. */
  readonly elements?: readonly IndexElement[];
  readonly storage?: IndexStorage;
  /** PostgreSQL 15. Absent means nulls are distinct. */
  readonly nullsNotDistinct?: boolean;
};

/** Constraint family. */
export type ConstraintKind = "primaryKey" | "unique" | "foreignKey" | "check" | "exclusion";

/** Operator on one exclusion element. */
export type ExclusionOperator = "eq" | "overlaps" | "adjacent";

/**
 * One element of an exclusion constraint.
 *
 * `column` is a table column. `expression` is a range constructor. One of
 * the two is set.
 */
export type ExclusionElement = {
  readonly column?: string;
  readonly expression?: string;
  readonly operator: ExclusionOperator;
};

import { referentialAction, type ReferentialAction } from "./action.js";

export { referentialAction, type ReferentialAction };

/** Constraint definition. `nameKey` stays put when a field is renamed. */
export type ConstraintDefinition = {
  readonly constraintKind: ConstraintKind;
  readonly columns: readonly string[];
  readonly nameKey: string;
  readonly deferrable: boolean;
  readonly initially: "immediate" | "deferred";
  readonly nullsNotDistinct: boolean;
  /**
   * `false` when the check is `NOT ENFORCED`.
   *
   * Absent means enforced. PostgreSQL 18 stores that state.
   */
  readonly enforced?: boolean;
  readonly expression?: string;
  /** Exclusion elements. Absent on every other constraint kind. */
  readonly exclusion?: readonly ExclusionElement[];
  /** PostgreSQL 18 `WITHOUT OVERLAPS` on the last primary-key column. */
  readonly withoutOverlaps?: true;
  /** PostgreSQL 18 `PERIOD` on the last foreign-key column of each side. */
  readonly period?: true;
  readonly references?: {
    readonly parent: ObjectRef;
    readonly columns: readonly string[];
    readonly onDelete?: ReferentialAction;
    readonly onUpdate?: ReferentialAction;
    /** `full` is `MATCH FULL`. Absent is `MATCH SIMPLE`. */
    readonly match?: "full";
    /**
     * Columns cleared by `ON DELETE SET NULL` or `SET DEFAULT`.
     *
     * Absent when the action names no column list. PostgreSQL accepts the
     * list only on delete.
     */
    readonly onDeleteColumns?: readonly string[];
  };
};

/**
 * Enum definition.
 *
 * `labels` is the stored order. That order is part of the catalog hash.
 */
type EnumDefinition = {
  readonly labels: readonly string[];
};

/**
 * Domain definition.
 *
 * `base` is the Postgres type the domain is created over. `check` is the
 * domain check, stored as written. A later base type is refused (OKM1020).
 */
export type DomainDefinition = {
  readonly base: string;
  readonly check: string;
};

/**
 * One field of a composite type.
 *
 * `nullable` is the author's rule. PostgreSQL stores no NOT NULL on an
 * attribute; the column check is what enforces it.
 */
export type CompositeFieldDefinition = {
  readonly name: string;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly comment?: string;
};

/**
 * Composite definition.
 *
 * `fields` is catalog order. The planner compares fields by name, so a
 * reorder alone is not a migration.
 */
export type CompositeDefinition = {
  readonly fields: readonly CompositeFieldDefinition[];
};

/**
 * Range definition.
 *
 * `subtype` is the bound type. `multirange` is the multirange created with
 * the range. There is no canonical function.
 */
export type RangeDefinition = {
  readonly subtype: string;
  readonly subtypeDiff?: string;
  readonly collation?: string;
  readonly multirange: string;
};

/** A catalog type: an enum, a domain, a composite, or a range. */
export type TypeDefinition =
  | EnumDefinition
  | DomainDefinition
  | CompositeDefinition
  | RangeDefinition;

/** How a counter series starts again. A string is one calendar unit. */
export type SeriesReset =
  | "day"
  | "week"
  | "month"
  | "quarter"
  | "year"
  | {
      readonly every: number;
      readonly unit: "day" | "week" | "month" | "quarter" | "year";
      readonly from: string;
    };

/**
 * One counter series, stored on the column that shows the number.
 *
 * `counter` is always true. A native sequence is a sequence object instead.
 */
export type SeriesDefinition = {
  readonly name: string;
  readonly as: "smallint" | "integer" | "bigint";
  readonly start: string;
  readonly increment: string;
  readonly counter: true;
  readonly min?: string;
  readonly max?: string;
  readonly cache?: string;
  readonly cycle?: boolean;
  readonly reset?: SeriesReset;
  readonly at?: string;
  readonly by?: string;
  readonly byType?: string;
  readonly scope?: readonly { readonly name: string; readonly type: string }[];
  readonly when?: string;
  readonly moves?: "renumber";
  readonly comment?: string;
};

/** Sequence definition. Start and increment are decimal integers. */
export type SequenceDefinition = {
  readonly dataType: "smallint" | "integer" | "bigint";
  readonly start: string;
  readonly increment: string;
  readonly cycle: boolean;
  /** Present only when it is not the PostgreSQL default for this increment. */
  readonly min?: string;
  readonly max?: string;
  readonly cache?: string;
  /**
   * The column that owns the sequence, or `"none"`. A migration snapshot and a
   * catalog read from a database record it. A schema does not, and no hash covers it.
   */
  readonly ownedBy?: { readonly table: string; readonly column: string } | "none";
};

/** Shared fields on every catalog object. */
export type CatalogEnvelope<K extends ObjectKind, I extends ObjectIdentity, D> = {
  readonly kind: K;
  readonly identity: I;
  readonly owner: Owner;
  readonly definition: D;
  readonly dependencies: readonly DependencyEdge[];
  /**
   * Declared functions, views, and tables the object's SQL text names, by the handle the
   * template interpolated. A plan orders its statements by them. Absent when there are none.
   *
   * Unlike `dependencies` they may form a cycle, a missing target is not an error, and no hash
   * covers them: they say when an object can be created, not what it is.
   */
  readonly uses?: readonly DependencyEdge[];
  readonly provenance: Provenance;
  /**
   * Comment text, verbatim.
   *
   * Absent means the comment is not managed. It is never trimmed.
   */
  readonly comment?: string;
};

/** A table, possibly partitioned. Copied partition keys are not objects. */
export type TableObject = CatalogEnvelope<
  "table",
  NamespaceIdentity & { readonly kind: "table" },
  TableDefinition
>;

/** A column of a table. */
export type ColumnObject = CatalogEnvelope<
  "column",
  AnchoredIdentity & { readonly kind: "column" },
  ColumnDefinition
>;

/** A secondary index. */
export type IndexObject = CatalogEnvelope<
  "index",
  AnchoredIdentity & { readonly kind: "index" },
  IndexDefinition
>;

/** A table constraint. */
export type ConstraintObject = CatalogEnvelope<
  "constraint",
  AnchoredIdentity & { readonly kind: "constraint" },
  ConstraintDefinition
>;

/** A sequence. */
export type SequenceObject = CatalogEnvelope<
  "sequence",
  NamespaceIdentity & { readonly kind: "sequence" },
  SequenceDefinition
>;

/** An enum. Identity is `(namespace, name)`. */
export type TypeObject = CatalogEnvelope<
  "type",
  NamespaceIdentity & { readonly kind: "type" },
  TypeDefinition
>;

/**
 * An extension.
 *
 * The record is identity, schema, relocatable, and version. Core stores it
 * and does not interpret it. The extension object produces it.
 */
export type ExtensionObject = CatalogEnvelope<"extension", ExtensionIdentity, ExtensionDefinition>;

/** One function language. */
export type FunctionLanguage = "sql" | "plpgsql";

/** One volatility. */
export type FunctionVolatility = "volatile" | "stable" | "immutable";

/** `PARALLEL SAFE` or `PARALLEL RESTRICTED`. The server's default, unsafe, is not stored. */
export type FunctionParallel = "safe" | "restricted";

/** `SECURITY INVOKER` or `SECURITY DEFINER`. */
export type FunctionSecurity = "invoker" | "definer";

/** `IN`, `OUT`, or `INOUT`. Absent means `IN`. */
type ArgumentMode = "in" | "out" | "inout";

/**
 * One argument. The name is not part of the identity.
 *
 * Identity types are `IN` and `INOUT` only. `OUT` stays in the definition.
 */
export type FunctionArgument = {
  readonly name: string;
  readonly type: string;
  /** Absent means `IN`, so a function argument does not store a mode. */
  readonly mode?: ArgumentMode;
  /** SQL default, already encoded. Absent means the argument is required. */
  readonly default?: string;
};

/**
 * Function definition.
 *
 * The body of a plpgsql or plain SQL function is the source Postgres stores
 * (`prosrc`). A `LANGUAGE sql` body that starts with `BEGIN ATOMIC` is marked
 * `atomic`: Postgres reprints that body and leaves `prosrc` empty.
 */
export type FunctionDefinition = {
  readonly arguments: readonly FunctionArgument[];
  /**
   * Return type.
   *
   * A procedure stores an empty string. PostgreSQL procedures have no return type.
   */
  readonly returns: string;
  readonly language: FunctionLanguage;
  readonly volatility: FunctionVolatility;
  readonly security: FunctionSecurity;
  readonly body: string;
  /**
   * The body the schema wrote, with role keys where {@link body} has the configured names.
   *
   * Absent when the body names no role. The startup hash reads this one.
   */
  readonly bodyKeys?: string;
  /** The roles config added this function. The startup hash leaves it out. */
  readonly fromRoles?: true;
  readonly searchPath?: string;
  /** Absent means the server's default, unsafe, so existing hashes stay. A procedure has none. */
  readonly parallel?: FunctionParallel;
  /**
   * Role that owns the function after create.
   *
   * Absent means the role that runs the statement. A later change of this
   * field is not a body change.
   */
  readonly ownedBy?: string;
  readonly atomic?: true;
  /** Set only for a procedure. Absent means a function, so existing hashes stay. */
  readonly routine?: "procedure";
  /** The body commits. Absent means it does not. */
  readonly commits?: true;
  /** Declared `RAISE` names. Each code is a five-character SQLSTATE. */
  readonly raises?: readonly { readonly name: string; readonly code: string }[];
};

/** One trigger timing. */
export type TriggerTiming = "before" | "after" | "instead";

/** One trigger event. Stored order is insert, update, delete, truncate. */
export type TriggerEvent = "insert" | "update" | "delete" | "truncate";

/** One trigger level. */
export type TriggerLevel = "row" | "statement";

/**
 * Transition tables on a statement-level trigger.
 *
 * `old` is the name for the rows the statement removed or replaced.
 * `new` is the name for the rows it inserted or wrote. Absent means the
 * trigger has no transition tables.
 */
type TriggerReferencing = {
  readonly old?: string;
  readonly new?: string;
};

/** The function a trigger calls. Argument types keep an overload distinct. */
export type TriggerCall = {
  readonly namespace: Namespace;
  readonly name: string;
  readonly argTypes: readonly string[];
};

/**
 * Trigger definition.
 *
 * `updateOf` lists SQL column names for `UPDATE OF`. `when` is the predicate
 * text. The table and the function are dependency edges.
 */
export type TriggerDefinition = {
  readonly timing: TriggerTiming;
  readonly events: readonly TriggerEvent[];
  readonly level: TriggerLevel;
  readonly calls: TriggerCall;
  readonly updateOf?: readonly string[];
  readonly when?: string;
  /** Transition tables. Absent means the trigger does not name them. */
  readonly referencing?: TriggerReferencing;
};

/** One event-trigger event. `login` is refused. */
export type EventTriggerEvent =
  | "ddl_command_start"
  | "ddl_command_end"
  | "sql_drop"
  | "table_rewrite";

/**
 * When an event trigger fires.
 *
 * `origin` is PostgreSQL's `O` (the default ENABLE). `disabled` is `D`.
 * `replica` is `R`. `always` is `A`.
 */
export type EventTriggerEnabled = "origin" | "disabled" | "replica" | "always";

/**
 * Event-trigger definition.
 *
 * There is no `OR REPLACE`. A change of event, tags, or function is a drop
 * and a create. `enabled` is `ALTER EVENT TRIGGER`. `ownedBy` is set on
 * create and is not a definition change.
 */
export type EventTriggerDefinition = {
  readonly event: EventTriggerEvent;
  /** Command tags, uppercase. Absent means every tag the event accepts. */
  readonly tags?: readonly string[];
  readonly enabled: EventTriggerEnabled;
  readonly calls: TriggerCall;
  /** Role that owns the event trigger after create. */
  readonly ownedBy?: string;
};

/** An event trigger. Identity is the database-wide name. */
export type EventTriggerObject = CatalogEnvelope<
  "eventTrigger",
  EventTriggerIdentity,
  EventTriggerDefinition
>;

/** A function. Identity is `(schema, name, argTypes[])`. */
export type FunctionObject = CatalogEnvelope<"function", FunctionIdentity, FunctionDefinition>;

/** A trigger. Identity is `(table, name)`. */
export type TriggerObject = CatalogEnvelope<
  "trigger",
  AnchoredIdentity & { readonly kind: "trigger" },
  TriggerDefinition
>;

/** One output column of a view or materialized view. */
export type ViewColumn = {
  readonly name: string;
  readonly dataType: string;
  /** Absent means the column comment is not managed. */
  readonly comment?: string;
};

/**
 * View definition.
 *
 * `query` is the server reprint when one has been read (`pg_get_viewdef`),
 * and the author's SQL until then. Column dependencies are separate edges.
 */
export type ViewDefinition = {
  readonly columns: readonly ViewColumn[];
  readonly query: string;
  /**
   * `WITH (security_invoker = true)`.
   *
   * The default for every view. Omitted only for `{ definer: reason }`.
   */
  readonly securityInvoker?: true;
  /** `WITH (security_barrier = true)`. Set for a definer view, and when `barrier` is set. */
  readonly securityBarrier?: true;
  /** `WITH [LOCAL | CASCADED] CHECK OPTION`. Absent when the view has none. */
  readonly checkOption?: "local" | "cascaded";
};

/**
 * Materialized view definition.
 *
 * There is no replace. `refresh` is the populate mode. Postgres does not
 * store it; introspection leaves it unset.
 */
export type MaterializedViewDefinition = {
  readonly columns: readonly ViewColumn[];
  readonly query: string;
  readonly refresh?: "concurrently";
  /**
   * Skip the plan's populate step.
   *
   * Postgres does not store this. Introspection leaves it unset, and plan
   * comparison ignores it.
   */
  readonly populate?: "later";
  /** Access method. Omitted for the default heap, which Postgres does not need named. */
  readonly using?: string;
  /** Storage parameters, in the order they are written. */
  readonly storage?: readonly (readonly [string, string])[];
  /** Tablespace, when it is not the database default. */
  readonly tablespace?: string;
};

/** A view. Identity is `(namespace, name)`. */
export type ViewObject = CatalogEnvelope<
  "view",
  NamespaceIdentity & { readonly kind: "view" },
  ViewDefinition
>;

/** A materialized view. Identity is `(namespace, name)`. */
export type MaterializedViewObject = CatalogEnvelope<
  "materializedView",
  NamespaceIdentity & { readonly kind: "materializedView" },
  MaterializedViewDefinition
>;

/**
 * Role definition.
 *
 * Only `login` and `inherit` are altered in place. A password is not stored.
 */
type RoleDefinition = {
  readonly login: boolean;
  readonly inherit: boolean;
};

/**
 * Grant definition.
 *
 * The privilege is the identity. `GRANT OPTION` is not in this version.
 */
type GrantDefinition = Record<string, never>;

/**
 * Default-privilege definition.
 *
 * The key is the identity. The statement is `ALTER DEFAULT PRIVILEGES`.
 */
type DefaultPrivilegeDefinition = Record<string, never>;

/** A role. Identity is the name. Roles are never dropped (D119). */
export type RoleObject = CatalogEnvelope<"role", RoleIdentity, RoleDefinition>;

/** A grant. Identity is `(role, object, privilege)`. */
export type GrantObject = CatalogEnvelope<"grant", GrantIdentity, GrantDefinition>;

/** A default privilege. Identity is `(forRole, namespace, objectKind, grantee, privilege)`. */
export type DefaultPrivilegeObject = CatalogEnvelope<
  "defaultPrivilege",
  DefaultPrivilegeIdentity,
  DefaultPrivilegeDefinition
>;

/** Which statements a policy covers. `all` is every command. */
export type PolicyCommand = "all" | "select" | "insert" | "update" | "delete";

/**
 * One row-level security policy.
 *
 * `expression` is the `USING` text. For `all` it is also the `WITH CHECK`
 * text when `check` is absent. `force` is true when the table is
 * `FORCE ROW LEVEL SECURITY`. Optional fields are absent on the policies
 * `rlsTenancy` emits, so those catalogs keep their hash.
 */
export type PolicyDefinition = {
  readonly command: PolicyCommand;
  readonly expression: string;
  readonly force: boolean;
  /** Present only for a restrictive policy. Absent means permissive. */
  readonly restrictive?: true;
  /**
   * Role names in `TO`. Absent means `PUBLIC` for a policy the author wrote
   * as public, and means no `TO` clause for a generated tenancy policy.
   */
  readonly roles?: readonly string[];
  /**
   * The author wrote no `to`. The project load reads it. It is not stored or hashed.
   */
  readonly unaddressed?: true;
  /**
   * The name in {@link roles} that the roles config added: `roles.reporting`, on a policy with no
   * `to` that covers SELECT. The startup catalog leaves it out, because `connect()` does not
   * know the config.
   */
  readonly reader?: string;
  /**
   * The {@link roles} the schema wrote, by role key.
   *
   * Absent when the configured names are the keys. The startup hash reads this list.
   */
  readonly roleKeys?: readonly string[];
  /** `WITH CHECK` when it differs from `USING`. */
  readonly check?: string;
  /** `INSERT`: `expression` is the `WITH CHECK` text and there is no `USING`. */
  readonly checkOnly?: true;
  /** The policy is stored while row security on the table is off. */
  readonly disabled?: true;
  /**
   * Functions the text calls through a typed `fn()` call, in order.
   *
   * Absent when it calls none, so a policy without a call keeps its hash. Each one is a
   * dependency edge, and a catalog moved to another namespace moves the call with its text.
   */
  readonly calls?: readonly TriggerCall[];
};

/** A policy. Identity is `(parent, name)`. */
export type PolicyObject = CatalogEnvelope<
  "policy",
  AnchoredIdentity & { readonly kind: "policy" },
  PolicyDefinition
>;

/** A token of the default text search parser. */
export type SearchToken =
  | "asciiword"
  | "word"
  | "numword"
  | "asciihword"
  | "hword"
  | "numhword"
  | "hword_asciipart"
  | "hword_part"
  | "hword_numpart"
  | "email"
  | "protocol"
  | "url"
  | "host"
  | "url_path"
  | "file"
  | "sfloat"
  | "float"
  | "int"
  | "uint"
  | "version"
  | "tag"
  | "entity";

/** Dictionaries of each token, read in order. Empty leaves the token out. */
export type SearchMapping = Readonly<Record<SearchToken, readonly string[]>>;

/** A text search configuration's definition. */
export type SearchLanguageDefinition = {
  readonly mapping: SearchMapping;
};

/** A text search configuration. */
export type SearchLanguageObject = CatalogEnvelope<
  "searchLanguage",
  NamespaceIdentity & { readonly kind: "searchLanguage" },
  SearchLanguageDefinition
>;

/**
 * One built catalog object.
 */
export type CatalogObject =
  | TableObject
  | ColumnObject
  | IndexObject
  | ConstraintObject
  | SequenceObject
  | TypeObject
  | ExtensionObject
  | SearchLanguageObject
  | FunctionObject
  | TriggerObject
  | EventTriggerObject
  | ViewObject
  | MaterializedViewObject
  | RoleObject
  | GrantObject
  | DefaultPrivilegeObject
  | PolicyObject;

/** Format version stored in the serialized catalog. */
export const CATALOG_VERSION = 1;

/** A catalog document. Object order is identity-key order. */
export type Catalog = {
  readonly version: typeof CATALOG_VERSION;
  readonly objects: readonly CatalogObject[];
};
