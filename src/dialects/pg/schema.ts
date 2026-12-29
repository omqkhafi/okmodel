/**
 * `schema()` compiles tables into one catalog.
 *
 * Work happens here, not in `table()` and not at import.
 */

import { qualifiedIdent } from "./quote.js";
import type { DeclaredComputed, KnownTables } from "./computed-types.js";
import { counterSeries } from "./series-counter.js";
import { OkmError, catalogError, throwNamed } from "../../contracts/error.js";
import type { PartitionFeature, ValidateFeature, WatchFeature } from "../../contracts/feature.js";
import { withLocation } from "../../contracts/location.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import { sameEnumLabels } from "../../contracts/catalog/enum.js";
import { staticNamespace } from "../../contracts/catalog/identity.js";
import {
  assertColumnIdentifier,
  assertIdentifier,
  assertStoredText,
  printedIdentifier,
  recoveredNameKey,
} from "../../contracts/catalog/identifier.js";
import type { ConstraintInput, IndexInput } from "../../contracts/catalog/object.js";
import type {
  Catalog,
  CatalogObject,
  ObjectIdentity,
  ObjectRef,
  Provenance,
} from "../../contracts/catalog/types.js";
import {
  readClientGenerator,
  type ClientFill,
  type ClientGenerator,
} from "../../contracts/generator.js";
import { loadCatalogCompiler, loadCompileExclusion } from "./catalog-load.js";
import { columnHandle, isIndexCall } from "./handles.js";
import { strictHandles } from "./strict-handles.js";
import { isSqlText } from "./sql-text.js";
import { rememberSchemaFacts } from "./constraint-index.js";
import type { HeldCheck } from "./catalog-draft.js";
import {
  ColumnBuilder,
  compositeMark,
  deferFields,
  formatType,
  retimed,
  type ColumnState,
  type ForeignKeySpec,
  readAction,
  readOnDelete,
  type ReferenceModifier,
  type ValidateModifier,
} from "./column.js";
import {
  formatPostgresFloor,
  isPostgresMajor,
  MIN_POSTGRES_FIX,
  minPostgresDefinition,
  parsePostgresFloor,
  UUIDV7_POSTGRES,
  refuseTemporal,
  type PostgresMajor,
} from "./floor.js";
import {
  type ArchiveModel,
  type ColumnModel,
  type RelationModel,
  type SchemaHook,
  type TableModel,
} from "./model.js";
import { definition, labelDecode } from "./misuse.js";
import { isRelationCall, type ManyThroughRelation, type RelationEdge } from "./relations.js";
import { decodeText, encodeText } from "./text.js";
import { hasTemporal, temporalMissing, timeMode, type Retime, type TimeMode } from "./time.js";
import type {
  FieldsOfList,
  HasArchive,
  HasVersioned,
  PresetsOfList,
  SealedOfList,
  Trait,
  TraitModel,
} from "./trait.js";
import { type Casing, type Names, namesFor } from "./casing.js";
import { noteSources } from "./fn/call-mark.js";
import { type ColumnTenancy, type TenantFields, isLogicalUnique, readTenancy } from "./tenancy.js";
import type { SchemaSession } from "./session-slot.js";
import {
  type AnyTable,
  type ColumnHandle,
  type IndexCall,
  type InsertFrom,
  type RowFrom,
  type SqlText,
  type UpdateFrom,
  bindIndexNames,
  clearIndexNames,
  emittedTypeName,
} from "./table.js";

/**
 * Codec defaults for one schema.
 *
 * `timestamps` is the applied `defaults.time`. Spec section 6.6 records the
 * defaults.
 */
export type SchemaCodecs = {
  readonly bigint: "string" | "number" | "bigint";
  readonly numeric: "string" | "number";
  readonly timestamps: TimeMode;
};

/**
 * Engine requirement recorded for connect.
 *
 * The stored value is `>=` and a major. `minPostgres` and the deprecated
 * string form normalise to the same object.
 */
export type SchemaRequires = {
  /**
   * @deprecated Use `minPostgres`. `">=17"` is the same floor as `minPostgres: 17`.
   */
  readonly postgres?: string;
};

/**
 * Input for {@link schema}.
 *
 * Later keys are part of the type and rejected when present.
 *
 * @typeParam TTables - Tables in declaration order
 * @typeParam TTime - `defaults.time` the input accepts. `"date"` and `"temporal"`
 *   select the `schema()` overloads that swap row types
 */
export type SchemaInput<TTables extends readonly AnyTable[], TTime extends TimeMode = "iso"> = {
  readonly tables: TTables;
  /**
   * Oldest Postgres major this schema runs on.
   *
   * Omitted means 15. A feature that needs a newer major is refused here.
   */
  readonly minPostgres?: PostgresMajor;
  /**
   * @deprecated Use {@link SchemaInput.minPostgres}. `">=17"` is the same floor as `minPostgres: 17`.
   */
  readonly requires?: SchemaRequires;
  /**
   * The SQL spelling of a key you did not name.
   *
   * Omitted keeps every key as written. `"snake"` and `"camel"` rewrite tables
   * and columns, and every name derived from them. `sqlName` always wins.
   */
  readonly casing?: Casing;
  /**
   * What a bare `t.id()` means, how bigint and numeric columns read, and how
   * date and time columns read.
   *
   * `id` is a client generator from `okmodel/ids` (`uuidv4`, `uuidv7`, `okid(...)`).
   * Omitted, the database default is `gen_random_uuid()`. A column option wins.
   * `bigint` is `"string"` (the default), `"number"`, or `"bigint"`. `numeric`
   * is `"string"` or `"number"`. `time` is `"iso"` (the default), `"date"`, or
   * `"temporal"`.
   */
  readonly defaults?: SchemaDefaults<TTime>;
  /**
   * Traits applied to every table.
   *
   * A table opts out with `omitDefaults` and a reason. A table's own `traits`
   * are added as well.
   */
  readonly traits?: readonly Trait[];
  /**
   * Column tenancy.
   *
   * Every table gains the key unless it passes `global("reason")`.
   */
  readonly tenancy?: ColumnTenancy;
  /**
   * The session context of `okmodel/session`.
   *
   * A signed context puts a verifier, one getter per setting, and a key table in the
   * database, and `rlsTenancy` policies read the tenant through them. Pass the value
   * `sessionSettings()` returns. `connect()`, `createClient()`, and `testing()` use it when
   * they get no `session`, so `db.with()` is there without passing it twice. An explicit
   * `connect({ session })` wins. An unsigned context adds nothing to the catalog.
   */
  readonly session?: SchemaSession;
  /**
   * Extensions this schema installs.
   *
   * Each entry is an `extension()` declaration. A string, including `"citext"`, is OKM1120.
   */
  readonly extensions?: readonly CatalogContributor[];
  /**
   * Sequences declared once and used by columns, or owned by no column.
   *
   * A column-owned series does not need to be listed. Identity sequences are not listed.
   */
  readonly sequences?: readonly {
    contribute(namespace: ReturnType<typeof staticNamespace>, objects: CatalogObject[]): void;
  }[];
  /** Functions and procedures from `fn()`. */
  readonly functions?: readonly CatalogContributor[];
  /** Table triggers, event triggers, and event presets. */
  readonly triggers?: readonly CatalogContributor[];
  /** Views and materialized views. */
  readonly views?: readonly CatalogContributor[];
  /**
   * Text search configurations the schema owns.
   *
   * `searchLanguage()` from `okmodel/pg/search`.
   */
  readonly searchLanguages?: readonly SearchLanguageDeclaration[];
};

/**
 * A declaration `schema()` asks for catalog records.
 *
 * The method is bivariant so `extension()`, `fn()`, `trigger()`, and `view()`
 * all fit. A value with no `contribute` is OKM1120.
 */
type CatalogContributor = {
  contribute(...args: readonly unknown[]): unknown;
};

/** A `searchLanguage()` value, as `schema({ searchLanguages })` takes it. */
type SearchLanguageDeclaration = {
  readonly kind: "searchLanguage";
  readonly name: string;
  readonly since: number;
  contribute(namespace: ReturnType<typeof staticNamespace>): CatalogObject;
};

/**
 * Project defaults for `schema()`. A column option wins over each one.
 */
export type SchemaDefaults<TTime extends TimeMode = TimeMode> = {
  /**
   * What a bare `t.id()` means.
   *
   * A client generator from `okmodel/ids`: `uuidv4`, `uuidv7`, or `okid(...)`.
   * It is filled on insert and stays out of the catalog. Omitted, the database
   * default is `gen_random_uuid()`. `"none"` is not a schema default: a column
   * that takes its id on insert is `t.id({ supplied: true })`.
   */
  readonly id?: ClientGenerator<string>;
  /**
   * How a bare `t.bigint()` or `t.identity()` reads.
   *
   * Omitted is `"string"`. `"number"` and `"bigint"` install that codec.
   * `{ as }` on the column wins, including `{ as: "string" }`.
   */
  readonly bigint?: "string" | "number" | "bigint";
  /**
   * How a bare `t.numeric()` reads.
   *
   * Omitted is `"string"`. `"number"` installs that codec. `{ as }` on the
   * column wins, including `{ as: "string" }`.
   */
  readonly numeric?: "string" | "number";
  /**
   * How date and time columns read and write.
   *
   * Omitted is `"iso"`: ISO-8601 strings on every runtime. `"date"` is a JS
   * `Date` for `date`, `timestamp`, and `timestamptz` (milliseconds).
   * `"temporal"` is Temporal values and needs a `Temporal` global: Node 26+,
   * Bun 1.4+, or a polyfill. `{ mode }` on a column wins. The catalog does
   * not change.
   */
  readonly time?: TTime;
};

/**
 * A schema whose date and time columns follow `defaults.time`.
 *
 * `"iso"` and an omitted default keep the schema type. `"date"` and
 * `"temporal"` swap the text of every column that names no mode.
 *
 * @typeParam S - Schema type
 * @typeParam M - `defaults.time`
 */
type TimedSchema<S, M extends TimeMode> = M extends "iso"
  ? S
  : S extends { readonly "~byName": infer B }
    ? Omit<S, "~byName"> & {
        readonly "~byName": {
          readonly [N in keyof B]: Omit<B[N], "~row" | "~insert" | "~update"> & {
            readonly "~row": RetimeShape<B[N], "~row", M>;
            readonly "~insert": RetimeShape<B[N], "~insert", M>;
            readonly "~update": RetimeShape<B[N], "~update", M>;
          };
        };
      }
    : S;

/**
 * A schema whose bare bigint and numeric columns follow `defaults`.
 *
 * An omitted mode, or `"string"`, keeps the schema type. A column that names
 * `as` is a plain string, number, or bigint, so this remap leaves it.
 */
/** `"date"` or `"temporal"` when `defaults.time` names one. */
type TimeOf<D> = D extends { readonly time: infer T extends "date" | "temporal" } ? T : never;

type ApplyCodecs<S, D> =
  BigintMode<D> extends "string"
    ? NumericMode<D> extends "string"
      ? S
      : RemapSchema<S, "string", NumericMode<D>>
    : RemapSchema<S, BigintMode<D>, NumericMode<D>>;

type BigintMode<D> = D extends { readonly bigint: infer A }
  ? A extends "number"
    ? "number"
    : A extends "bigint"
      ? "bigint"
      : "string"
  : "string";

type NumericMode<D> = D extends { readonly numeric: infer A }
  ? A extends "number"
    ? "number"
    : "string"
  : "string";

type RemapSchema<S, B, N> = S extends { readonly "~byName": infer Tables }
  ? Omit<S, "~byName"> & {
      readonly "~byName": {
        readonly [Name in keyof Tables]: RemapTable<Tables[Name], B, N>;
      };
    }
  : S;

type RemapTable<T, B, N> = T extends {
  readonly "~row": infer Row;
  readonly "~insert": infer Insert;
  readonly "~update": infer Update;
}
  ? Omit<T, "~row" | "~insert" | "~update"> & {
      readonly "~row": { readonly [K in keyof Row]: MapCodec<Row[K], B, N> };
      readonly "~insert": { readonly [K in keyof Insert]: MapCodec<Insert[K], B, N> };
      readonly "~update": { readonly [K in keyof Update]: MapCodec<Update[K], B, N> };
    }
  : T;

type MapCodec<V, B, N> = V extends readonly (infer E)[]
  ? V extends (infer _)[]
    ? MapCodec<E, B, N>[]
    : readonly MapCodec<E, B, N>[]
  : [BigintBrand<V>] extends [never]
    ? [NumericBrand<V>] extends [never]
      ? V
      : N extends "number"
        ? number
        : V
    : B extends "number"
      ? number
      : B extends "bigint"
        ? bigint
        : V;

type BigintBrand<V> = V extends {
  padStart(maxLength: number, fillString?: string, okm?: infer K): string;
}
  ? unknown extends K
    ? never
    : K extends "okm-bigint"
      ? V
      : never
  : never;

type NumericBrand<V> = V extends {
  padEnd(maxLength: number, fillString?: string, okm?: infer K): string;
}
  ? unknown extends K
    ? never
    : K extends "okm-numeric"
      ? V
      : never
  : never;

type RetimeShape<T, K extends string, M extends TimeMode> = T extends {
  readonly [P in K]: infer R;
}
  ? { readonly [F in keyof R]: Retime<R[F], M> }
  : never;

/**
 * A compiled schema.
 *
 * `~byName` is what `Row`, `Insert`, and `Update` index. `catalog` is the
 * document `catalogHash` and `serializeCatalog` accept.
 *
 * @typeParam TTables - Tables in declaration order
 */
export type BuiltSchema<TTables extends readonly AnyTable[]> = {
  readonly "~byName": {
    readonly [T in TTables[number] as T["~name"]]: T;
  };
  readonly catalog: Catalog;
  readonly types: "emitted" | "inferred";
  readonly casing: Casing | undefined;
  readonly codecs: SchemaCodecs;
  /**
   * Declared floor, normalised to `>=` and a major.
   *
   * Absent when the schema names no floor. Connect then uses 15.
   */
  readonly requires: SchemaRequires | undefined;
  readonly tables: TTables;
  /**
   * Schema traits, when the call passed a non-empty list.
   *
   * Omitted otherwise, so a schema that uses no traits does not carry the key.
   */
  readonly traits?: readonly Trait[];
  /**
   * Column tenancy, when the call passed it.
   *
   * Omitted otherwise, so a schema with no tenancy does not carry the key.
   */
  readonly tenancy?: ColumnTenancy;
  /** The session context, when the call passed one. `okm migrate apply` and `okm push` read its keys. */
  readonly session?: SchemaSession;
  /** Query model. Built once, beside the catalog document. */
  readonly model: { readonly [T in TTables[number] as T["~name"]]: TableModel };
};

/**
 * A schema whose tenant tables carry the tenant key on the row.
 *
 * A table marked `~global` keeps its own type. No tenancy leaves the schema
 * type unchanged.
 *
 * @typeParam S - Schema type before tenancy
 * @typeParam TTables - Tables in declaration order
 * @typeParam TTenancy - Column tenancy, or `undefined`
 */
type TenancySchema<
  S,
  TTables extends readonly AnyTable[],
  TTenancy,
> = TTenancy extends ColumnTenancy
  ? Omit<S, "~byName"> & {
      readonly tenancy: TTenancy;
      readonly "~byName": {
        readonly [T in TTables[number] as T["~name"]]: T extends { readonly "~global": string }
          ? T
          : T extends { readonly "~path": string }
            ? T
            : T & {
                readonly "~row": RowFrom<TenantFields<TTenancy["key"], TTenancy["type"]>>;
                readonly "~insert": InsertFrom<TenantFields<TTenancy["key"], TTenancy["type"]>>;
                readonly "~update": UpdateFrom<TenantFields<TTenancy["key"], TTenancy["type"]>>;
              };
      };
    }
  : S;

/**
 * A schema whose default traits are part of every table's row type.
 *
 * A table with `omitDefaults` keeps its own type. An empty trait list does not
 * change the schema type.
 *
 * @typeParam TTables - Tables in declaration order
 * @typeParam TTraits - Schema default traits
 */
type SchemaWithTraits<
  TTables extends readonly AnyTable[],
  TTraits extends readonly { readonly fields: Readonly<Record<string, object>> }[],
> = [keyof FieldsOfList<TTraits> | keyof PresetsOfList<TTraits>] extends [never]
  ? BuiltSchema<TTables>
  : Omit<BuiltSchema<TTables>, "~byName"> & {
      readonly "~byName": {
        readonly [T in TTables[number] as T["~name"]]: ApplySchemaTraits<
          T,
          FieldsOfList<TTraits>,
          TTraits
        >;
      };
    };

type ApplySchemaTraits<TTable, TFields, TTraits> = TTable extends {
  readonly "~omitDefaults": true;
}
  ? TTable
  : TTable & {
      readonly "~row": RowFrom<TFields>;
      readonly "~insert": InsertFrom<Omit<TFields, SealedOfList<TTraits>>>;
      readonly "~update": UpdateFrom<Omit<TFields, SealedOfList<TTraits>>>;
    } & HasArchive<TTraits> &
      HasVersioned<TTraits> &
      PresetsOfList<TTraits>;

/** Options `table()` may have stored. Not the generic handles map. */
type StoredOptions = {
  readonly sqlName?: string;
  readonly renamedFrom?: string;
  readonly comment?: string;
  readonly storage?: unknown;
  readonly presets?: Readonly<Record<string, unknown>>;
  readonly unique?: Readonly<Record<string, readonly string[]>>;
  readonly primaryKey?:
    | readonly string[]
    | { readonly columns: readonly string[]; readonly withoutOverlaps?: true };
  readonly exclusions?: (columns: Readonly<Record<string, ColumnHandle>>) => Readonly<
    Record<
      string,
      {
        readonly on: readonly (readonly [unknown, "eq" | "overlaps" | "adjacent"])[];
        readonly where?: unknown;
        readonly deferrable?: { readonly "~defer": "immediate" | "deferred" };
        readonly comment?: string;
      }
    >
  >;
  readonly indexes?: (columns: Readonly<Record<string, ColumnHandle>>) => readonly IndexCall[];
  readonly checks?: Readonly<
    Record<
      string,
      | ((columns: Readonly<Record<string, ColumnHandle>>) => SqlText)
      | {
          readonly expression: (columns: Readonly<Record<string, ColumnHandle>>) => SqlText;
          readonly enforced?: false;
          readonly comment?: string;
        }
    >
  >;
  readonly foreignKeys?: (
    columns: Readonly<Record<string, ColumnHandle>>,
  ) => Readonly<Record<string, ForeignKeySpec>>;
  readonly partition?: PartitionFeature;
  readonly partitions?: unknown;
};

/** Fields `schema()` reads from a column. Avoids instantiating {@link ColumnBuilder}. */
type ColumnView = {
  readonly state: ColumnState<unknown>;
};

type PreparedColumn = {
  readonly field: string;
  readonly sqlName: string;
  readonly dataType: string;
  /** What the builder holds. The query model reads its flags and codecs from here. */
  readonly state: ColumnState<unknown>;
  /** Date and time mode after `defaults.time`. Absent on other columns. */
  readonly time: TimeMode | undefined;
  /** File or trait provenance. The compiler copies it onto the column object. */
  readonly provenance: Provenance;
};

type FkEdge = RelationEdge;

type Prepared = {
  readonly tsName: string;
  readonly sqlName: string;
  readonly parent: ObjectRef;
  readonly provenance: Provenance;
  readonly columns: readonly PreparedColumn[];
  readonly primary: readonly string[];
  readonly uniques: readonly (readonly string[])[];
  readonly byField: ReadonlyMap<string, PreparedColumn>;
  readonly bySql: ReadonlyMap<string, PreparedColumn>;
  readonly relationOptions: unknown;
  /**
   * Traits that apply to this table.
   *
   * Absent when it has none. The write path reads `touch` and `sealed` from
   * these objects, so that code stays out of startup.
   */
  readonly traits?: readonly Trait[];
  /** Set by `archivable()`. Absent on every other table. */
  readonly archive?: ArchiveModel;
  /** Own and trait presets, merged. Absent when the table has none. */
  readonly presets?: Readonly<Record<string, unknown>> | undefined;
  readonly foreignKeys?: (
    columns: Readonly<Record<string, ColumnHandle>>,
  ) => Readonly<Record<string, ForeignKeySpec>>;
  readonly handles: Readonly<Record<string, ColumnHandle>>;
  /** Table options. The compiler reads the comment. Series reads tenancy off the same object. */
  readonly options: StoredOptions | undefined;
  /** Series identities. Empty when the table object is built, then filled by the compiler. */
  readonly tableDependencies: ObjectIdentity[];
  readonly primaryKey?: ConstraintInput;
  readonly exclusions: readonly ConstraintInput[];
  readonly namedUniques: readonly ConstraintInput[];
  readonly indexes: readonly IndexInput[];
  readonly checks: readonly HeldCheck[];
};

/**
 * `~views` when `schema({ views })` declared any, so `db.views` is typed.
 * Nothing at runtime carries the key.
 */
type SchemaViews<TViews extends readonly unknown[]> = TViews extends readonly []
  ? unknown
  : { readonly "~views": TViews };

/**
 * `~session` when `schema({ session })` got one, so `connect` and `testing()` default their
 * session type to it. Nothing at runtime carries the key.
 */
type SessionSlot<TSession> = TSession extends undefined
  ? unknown
  : { readonly "~session": TSession };

/**
 * Compiles tables into a catalog.
 *
 * Names, dependencies, and provenance are fixed here. Calling it twice on
 * the same tables returns equal catalog bytes.
 *
 * @typeParam TTables - Tables in declaration order
 * @param config - Tables, casing, codecs, and the row-type mode
 * @returns The schema and its catalog
 */
export function schema<
  const TTables extends readonly AnyTable[],
  const TTraits extends readonly { readonly fields: Readonly<Record<string, object>> }[],
  const TTenancy extends ColumnTenancy | undefined = undefined,
  const TViews extends readonly unknown[] = readonly [],
  const TDefaults extends SchemaDefaults<"iso"> = SchemaDefaults<"iso">,
  const TSession extends SchemaSession | undefined = undefined,
>(
  config: Omit<SchemaInput<TTables>, "traits" | "tenancy" | "views" | "defaults" | "session"> & {
    readonly session?: TSession;
    readonly traits: TTraits;
    readonly tenancy?: TTenancy;
    readonly views?: TViews;
    readonly computed?: undefined;
    readonly defaults?: TDefaults;
  },
): ApplyCodecs<
  TenancySchema<SchemaWithTraits<TTables, TTraits>, TTables, TTenancy> &
    SchemaViews<TViews> &
    SessionSlot<TSession>,
  TDefaults
>;
export function schema<
  const TTables extends readonly AnyTable[],
  const TTenancy extends ColumnTenancy | undefined = undefined,
  const TViews extends readonly unknown[] = readonly [],
  const TDefaults extends SchemaDefaults<"iso"> = SchemaDefaults<"iso">,
  const TSession extends SchemaSession | undefined = undefined,
>(
  config: Omit<SchemaInput<TTables>, "tenancy" | "views" | "defaults" | "session"> & {
    readonly session?: TSession;
    readonly tenancy?: TTenancy;
    readonly views?: TViews;
    readonly computed?: undefined;
    readonly defaults?: TDefaults;
  },
): ApplyCodecs<
  TenancySchema<BuiltSchema<TTables>, TTables, TTenancy> &
    SchemaViews<TViews> &
    SessionSlot<TSession>,
  TDefaults
>;
export function schema<
  const TTables extends readonly AnyTable[],
  const TTraits extends readonly { readonly fields: Readonly<Record<string, object>> }[] =
    readonly [],
  const TTenancy extends ColumnTenancy | undefined = undefined,
  const TViews extends readonly unknown[] = readonly [],
  const TDefaults extends SchemaDefaults & { readonly time: "date" | "temporal" } =
    SchemaDefaults & { readonly time: "date" | "temporal" },
  const TSession extends SchemaSession | undefined = undefined,
>(
  config: Omit<SchemaInput<TTables>, "traits" | "tenancy" | "views" | "defaults" | "session"> & {
    readonly session?: TSession;
    readonly traits?: TTraits;
    readonly tenancy?: TTenancy;
    readonly views?: TViews;
    readonly computed?: undefined;
    readonly defaults: TDefaults;
  },
): ApplyCodecs<
  TimedSchema<
    TenancySchema<SchemaWithTraits<TTables, TTraits>, TTables, TTenancy> &
      SchemaViews<TViews> &
      SessionSlot<TSession>,
    TimeOf<TDefaults>
  >,
  TDefaults
>;
/**
 * Declares values read with the parent rows, as `schema({ computed })`.
 *
 * The callbacks are stored as given and never run here. A read selects one
 * with `computed: { name: true }`.
 *
 * @typeParam TTables - Tables in declaration order
 * @typeParam TComputed - Table name, then value name, to a callback of the row
 * @param config - Tables, `computed`, and the other schema options
 * @returns The schema and its catalog
 */
export function schema<
  const TTables extends readonly AnyTable[],
  const TComputed extends DeclaredComputed<
    TenancySchema<SchemaWithTraits<TTables, TTraits>, TTables, TTenancy>,
    TTables[number]["~name"]
  >,
  const TTraits extends readonly { readonly fields: Readonly<Record<string, object>> }[] =
    readonly [],
  const TTenancy extends ColumnTenancy | undefined = undefined,
  const TViews extends readonly unknown[] = readonly [],
  const TDefaults extends SchemaDefaults<"iso"> = SchemaDefaults<"iso">,
  const TSession extends SchemaSession | undefined = undefined,
>(
  config: Omit<SchemaInput<TTables>, "traits" | "tenancy" | "views" | "defaults" | "session"> & {
    readonly session?: TSession;
    readonly traits?: TTraits;
    readonly tenancy?: TTenancy;
    readonly views?: TViews;
    readonly defaults?: TDefaults;
    readonly computed: TComputed & KnownTables<TComputed, TTables[number]["~name"]>;
  },
): ApplyCodecs<
  TenancySchema<SchemaWithTraits<TTables, TTraits>, TTables, TTenancy> &
    SchemaViews<TViews> &
    SessionSlot<TSession> & { readonly "~computed": TComputed },
  TDefaults
>;
export function schema<
  const TTables extends readonly AnyTable[],
  const TDefaults extends SchemaDefaults & { readonly time: "date" | "temporal" },
  const TComputed extends DeclaredComputed<
    TimedSchema<
      TenancySchema<SchemaWithTraits<TTables, TTraits>, TTables, TTenancy>,
      TimeOf<TDefaults>
    >,
    TTables[number]["~name"]
  >,
  const TTraits extends readonly { readonly fields: Readonly<Record<string, object>> }[] =
    readonly [],
  const TTenancy extends ColumnTenancy | undefined = undefined,
  const TViews extends readonly unknown[] = readonly [],
  const TSession extends SchemaSession | undefined = undefined,
>(
  config: Omit<SchemaInput<TTables>, "traits" | "tenancy" | "views" | "defaults" | "session"> & {
    readonly session?: TSession;
    readonly traits?: TTraits;
    readonly tenancy?: TTenancy;
    readonly views?: TViews;
    readonly defaults: TDefaults;
    readonly computed: TComputed & KnownTables<TComputed, TTables[number]["~name"]>;
  },
): ApplyCodecs<
  TimedSchema<
    TenancySchema<SchemaWithTraits<TTables, TTraits>, TTables, TTenancy> &
      SchemaViews<TViews> &
      SessionSlot<TSession> & { readonly "~computed": TComputed },
    TimeOf<TDefaults>
  >,
  TDefaults
>;
export function schema<const TTables extends readonly AnyTable[]>(
  config: SchemaInput<TTables, TimeMode> & { readonly computed?: unknown },
): BuiltSchema<TTables> {
  const raw = config as { readonly codecs?: unknown; readonly types?: unknown };
  if ("codecs" in config) {
    refuseValue(
      "schema()",
      "the option `codecs`",
      raw.codecs,
      "Move bigint and numeric to defaults, or remove codecs.",
    );
  }
  if ("types" in config) {
    refuseValue("schema()", "the option `types`", raw.types, "Remove types.");
  }
  closedKeys("schema()", config, [
    "casing",
    "computed",
    "defaults",
    "extensions",
    "functions",
    "minPostgres",
    "requires",
    "searchLanguages",
    "sequences",
    "tables",
    "session",
    "tenancy",
    "traits",
    "triggers",
    "views",
  ]);
  const schemaTraits = openSchemaTraits(config.traits);
  const tenancy = readTenancy(config.tenancy);
  if (!Array.isArray(config.tables)) {
    definition("schema() needs a tables array.");
  }
  requireListed("extensions", config.extensions);
  requireListed("functions", config.functions);
  requireListed("triggers", config.triggers);
  requireListed("views", config.views);
  requireListed("sequences", config.sequences);
  requireListed("searchLanguages", config.searchLanguages);
  const casing = readCasing(config.casing);
  const names = namesFor(casing);
  const signed = config.session?.signed !== undefined;
  const tables = rewritePass(config.tables, tenancy, schemaTraits, names, signed);
  const hooks = collectHooks(tenancy, schemaTraits, config.tables, config.views);
  const types = "emitted" as const;
  const idDefault = readIdDefault(config.defaults);
  const codecs = codecsFromDefaults(config.defaults);
  const requires = readFloor(config.minPostgres, config.requires);
  const namespace = staticNamespace("public");
  const accepted = acceptTables(config.tables);
  const prepared: Prepared[] = [];
  const foreignKeys: ConstraintInput[] = [];
  const extra = { gist: false };
  const sqlNames = new Set<string>();
  const enums = new Map<string, EnumNote>();

  for (const item of tables) {
    checkFeatures(item.name, item.options);
    const built = compileTable(
      item,
      namespace,
      names,
      codecs,
      requires,
      idDefault,
      enums,
      schemaTraits,
      tenancy === undefined,
      tenancy,
      extra,
    );
    if (sqlNames.has(built.sqlName)) {
      catalogError(
        "OKM1023",
        `Table ${built.tsName} uses SQL name ${built.sqlName}, which another table already uses. Accepted names: ${list(accepted)}.`,
      );
    }
    sqlNames.add(built.sqlName);
    prepared.push(built);
  }
  const byName = new Map<string, Prepared>();
  for (const item of prepared) {
    byName.set(item.tsName, item);
  }
  const edges: FkEdge[] = [];
  for (const item of prepared) {
    compileForeignKeys(item, byName, accepted, foreignKeys, edges);
    compileNamedForeignKeys(item, byName, accepted, foreignKeys, requires);
  }
  const model = {} as Record<string, TableModel>;
  const declaredTables = new Map(config.tables.map((one) => [one.name, one]));
  const scopeFields =
    tenancy === undefined ? undefined : tenancy.keys !== undefined ? tenancy.keys : [tenancy.key];
  let temporal = false;
  for (const item of prepared) {
    const one = tableModel(
      item,
      edges,
      byName,
      accepted,
      scopeFields,
      isExternalTable(declaredTables.get(item.tsName)),
      declaredTableNamespace(declaredTables.get(item.tsName)),
    );
    const declared = validateOf(declaredTables.get(item.tsName), item.byField);
    model[item.tsName] = declared === undefined ? one : { ...one, validate: declared };
    temporal ||= item.columns.some((column) => column.time === "temporal");
  }
  // A temporal column with no Temporal global fails in connect(), before a query.
  const clientHooks: readonly SchemaHook[] | undefined = temporal
    ? [requireTemporalHook, ...(hooks ?? [])]
    : hooks;
  bindViews(config.views, model, tenancy, tables, names);

  // Catalog objects run on first read, from a module this file does not import (D360).
  // Import pays for the query model only (D138).
  let document: Catalog | undefined;
  const compileInput = {
    namespace,
    names,
    requires,
    tables: config.tables,
    prepared,
    enums,
    extensions: config.extensions,
    functions: config.functions,
    triggers: config.triggers,
    views: config.views,
    sequences: config.sequences,
    searchLanguages: config.searchLanguages,
    schemaTraits,
    extra,
    foreignKeys,
    ...(config.session !== undefined ? { session: config.session } : {}),
    ...(tenancy === undefined
      ? {}
      : {
          tenancyFields: tenancy.keys !== undefined ? tenancy.keys : [tenancy.key],
          ...(tenancy.strategy === "rls" ? { tenancyKeyType: tenancy.type } : {}),
          ...(tenancy.isPath === undefined
            ? {}
            : { isPath: (table: string): boolean => tenancy.isPath?.(table) === true }),
          ...(tenancy.pathOf === undefined
            ? {}
            : { pathOf: (table: string) => tenancy.pathOf?.(table) }),
        }),
  };
  const built = {
    get catalog(): Catalog {
      if (document === undefined) document = loadCatalogCompiler()(compileInput);
      return document;
    },
    types,
    casing,
    codecs,
    requires,
    tables: config.tables,
    model,
    computed: config.computed,
    // Read by the tenancy record, which keeps each `global()` view's reason.
    ...(config.views === undefined ? {} : { views: config.views }),
    ...(schemaTraits !== undefined && schemaTraits.length > 0 ? { traits: schemaTraits } : {}),
    ...(tenancy !== undefined ? { tenancy } : {}),
    ...(config.session !== undefined ? { session: config.session } : {}),
    ...(clientHooks !== undefined ? { hooks: clientHooks } : {}),
  } as unknown as BuiltSchema<TTables>;
  rememberSchemaFacts(built, compileInput);
  return built;
}

function acceptTables(tables: readonly AnyTable[]): readonly string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const emitted = new Map<string, string>();
  for (const item of tables) {
    if (typeof item.name !== "string" || item.name.length === 0) {
      definition("schema() tables need a name.");
    }
    if (item.name === "capabilities") {
      catalogError(
        "OKM1023",
        withLocation("Table capabilities uses the client name capabilities.", item.source),
        { fix: { summary: "Rename the table." } },
      );
    }
    if (seen.has(item.name)) {
      catalogError(
        "OKM1023",
        withLocation(
          `Table ${item.name} is declared more than once. Accepted names: ${list([...names].sort())}.`,
          item.source,
        ),
      );
    }
    seen.add(item.name);
    names.push(item.name);
    const typeName = emittedTypeName(item.name);
    const previous = emitted.get(typeName);
    if (previous !== undefined) {
      catalogError(
        "OKM1023",
        `Table ${item.name} and ${previous} both emit ${typeName}. Accepted names: ${list([...names].sort())}.`,
      );
    }
    emitted.set(typeName, item.name);
  }
  names.sort();
  return names;
}

type EnumNote = {
  readonly labels: readonly string[];
  readonly table: string;
  readonly provenance: Provenance;
  readonly comment?: string;
  readonly grants?: unknown;
};

function noteEnum(
  notes: Map<string, EnumNote>,
  labels: readonly string[],
  name: string,
  table: string,
  provenance: Provenance,
  comment?: string,
  grants?: unknown,
): void {
  const previous = notes.get(name);
  if (previous !== undefined && !sameEnumLabels(previous.labels, labels)) {
    catalogError(
      "OKM1020",
      `Enum ${name} lists ${previous.labels.join(", ")} on ${previous.table} and ${labels.join(", ")} on ${table}. One enum has one label list.`,
    );
  }
  if (previous === undefined || table < previous.table) {
    const kept = comment ?? previous?.comment;
    const keptGrants = grants ?? previous?.grants;
    notes.set(name, {
      labels,
      table,
      provenance,
      ...(kept !== undefined ? { comment: kept } : {}),
      ...(keptGrants !== undefined ? { grants: keptGrants } : {}),
    });
  }
}

/**
 * Reads `schema({ traits })`.
 *
 * An omitted or empty list stays `undefined`, so the table loop does nothing.
 *
 * @param value - The option the caller passed
 * @returns The list, or `undefined`
 */
/**
 * Runs tenancy's rewrite, then any trait rewrite, once.
 *
 * Tenancy widens uniques first. A trait such as `archivable()` then rewrites
 * those uniques. A schema with neither leaves the tables unchanged.
 *
 * @param tables - Tables passed to `schema()`
 * @param tenancy - Column tenancy, when set
 * @param schemaTraits - Schema traits, when any were passed
 * @param names - Name lookups for the schema's casing
 * @returns Tables ready to compile
 */
function rewritePass(
  tables: readonly AnyTable[],
  tenancy: ColumnTenancy | undefined,
  schemaTraits: readonly Trait[] | undefined,
  names: Names,
  signed: boolean,
): readonly AnyTable[] {
  let next = tenancy === undefined ? bareTables(tables) : tenancy.rewrite(tables, names, signed);
  for (const trait of carriers("rewrite", [], schemaTraits, tables)) {
    const rewrite = (
      trait as {
        rewrite: (
          this: object,
          tables: readonly AnyTable[],
          names: Names,
          schemaTraits: readonly Trait[] | undefined,
        ) => readonly AnyTable[];
      }
    ).rewrite;
    next = rewrite.call(trait, next, names, schemaTraits);
  }
  return next;
}

/**
 * Distinct objects that carry a function under `key`, in rewrite or hook order.
 *
 * @param key - The method to look for
 * @param first - Values checked before the traits (views, tenancy)
 * @param schemaTraits - Schema traits, when any were passed
 * @param tables - Tables passed to `schema()`
 * @returns Each carrier once
 */
function carriers(
  key: "rewrite" | "hook",
  first: readonly unknown[],
  schemaTraits: readonly Trait[] | undefined,
  tables: readonly AnyTable[],
): readonly object[] {
  const found = new Set<object>();
  const add = (value: unknown): void => {
    if (
      typeof value === "object" &&
      value !== null &&
      typeof (value as Record<string, unknown>)[key] === "function"
    ) {
      found.add(value);
    }
  };
  first.forEach(add);
  schemaTraits?.forEach(add);
  for (const item of tables) {
    const own = (item.options as { readonly traits?: unknown } | undefined)?.traits;
    if (Array.isArray(own)) own.forEach(add);
  }
  return [...found];
}

/**
 * Collects client and table hooks from tenancy and traits.
 *
 * @param tenancy - Column tenancy, when set
 * @param schemaTraits - Schema traits, when any were passed
 * @param tables - Tables passed to `schema()`
 * @returns The hooks, or `undefined` when nothing opted in
 */
function collectHooks(
  tenancy: ColumnTenancy | undefined,
  schemaTraits: readonly Trait[] | undefined,
  tables: readonly AnyTable[],
  views: unknown,
): readonly SchemaHook[] | undefined {
  const found: SchemaHook[] = [];
  for (const value of carriers(
    "hook",
    [...(Array.isArray(views) ? views : []), tenancy],
    schemaTraits,
    tables,
  )) {
    found.push((value as { readonly hook: SchemaHook }).hook.bind(value));
  }
  return found.length === 0 ? undefined : found;
}

/**
 * Asks each view to publish a read model.
 *
 * The function that does it lives on the view object, so this file does not
 * import `okmodel/view`.
 *
 * @param views - `schema({ views })`
 * @param model - Query model, mutated with one entry per view
 * @param tenancy - Column tenancy, when the schema set it
 * @param tables - Tables after the tenancy rewrite
 * @param names - Name lookups for the schema's casing
 */
function bindViews(
  views: unknown,
  model: { [name: string]: TableModel },
  tenancy: ColumnTenancy | undefined,
  tables: readonly AnyTable[],
  names: Names,
): void {
  if (!Array.isArray(views)) return;
  const scoped = new Set<string>();
  for (const item of views) {
    if (typeof item !== "object" || item === null) continue;
    const install = (item as { readonly install?: ViewBind }).install;
    install?.call(item, model, tenancy, tables, names, scoped);
  }
  // A view over a view declared later is unlogged too: repeat until no view changes.
  const settle = views.flatMap((item) => {
    const one = (item as { readonly settle?: ViewSettle } | null)?.settle;
    return typeof one === "function" ? [one.bind(item)] : [];
  });
  for (let again = settle.length > 0; again;) {
    again = settle.map((one) => one(model)).some(Boolean);
  }
}

/** The `settle` method a view declaration may carry. */
type ViewSettle = (model: { [name: string]: TableModel }) => boolean;

/** The `install` method a view declaration may carry. */
type ViewBind = (
  model: { [name: string]: TableModel },
  tenancy: ColumnTenancy | undefined,
  tables: readonly AnyTable[],
  names: Names,
  scoped: Set<string>,
) => void;

/**
 * Reads the archive model a trait rewrite stored on the table.
 *
 * @param item - Table after the rewrite pass
 * @returns The model, omitted when the table is not archivable
 */
function archiveModel(item: AnyTable): { readonly archive: ArchiveModel } | undefined {
  const archive = (item as { readonly archiveModel?: ArchiveModel }).archiveModel;
  return archive === undefined ? undefined : { archive };
}

function bareTables(tables: readonly AnyTable[]): readonly AnyTable[] {
  for (const item of tables) {
    const options = item.options as
      | {
          readonly tenancy?: unknown;
          readonly tenantIndexes?: unknown;
          readonly unscoped?: unknown;
        }
      | undefined;
    if (options?.tenancy !== undefined) {
      definition(`Table ${item.name} sets tenancy, and the schema does not.`);
    }
    if (options?.tenantIndexes !== undefined) {
      definition(`Table ${item.name} sets tenantIndexes, and the schema has no tenancy.`);
    }
    if (options?.unscoped !== undefined) {
      definition(`Table ${item.name} sets unscoped, and the schema has no tenancy.`);
    }
  }
  return tables;
}

/** Refuses a `traits` entry that `trait()` from `okmodel/traits` did not make. */
function checkTraitValues(list: readonly unknown[], where: string): void {
  for (const item of list) {
    if (typeof (item as { readonly apply?: unknown } | null)?.apply !== "function") {
      refuseValue(
        where,
        "the option `traits`",
        item,
        'Pass the values that trait() from "okmodel/traits" returns.',
      );
    }
  }
}

function openSchemaTraits(value: unknown): readonly Trait[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) definition("schema() traits must be a list of traits.");
  checkTraitValues(value, "schema()");
  return value.length === 0 ? undefined : (value as readonly Trait[]);
}

/**
 * Collects the traits for one table and lets each add its columns.
 *
 * Schema defaults come first. `omitDefaults` drops them and keeps traits
 * declared on the table. No list means the table's own columns, unchanged.
 *
 * @param table - Table name, for errors
 * @param columns - Columns the table declared
 * @param schemaTraits - Traits from `schema()`
 * @param options - This table's options
 * @returns The merged columns and the traits that applied, or `undefined`
 */
function openTableTraits(
  table: string,
  columns: Readonly<Record<string, object>>,
  schemaTraits: readonly Trait[] | undefined,
  options:
    | {
        readonly traits?: unknown;
        readonly omitDefaults?: unknown;
        readonly presets?: Readonly<Record<string, unknown>>;
      }
    | undefined,
):
  | {
      readonly columns: Record<string, object>;
      readonly traits: readonly Trait[];
      readonly presets?: Readonly<Record<string, unknown>> | undefined;
    }
  | undefined {
  let shared = schemaTraits;
  if (options?.omitDefaults !== undefined) {
    readOmitDefaults(table, options.omitDefaults);
    shared = undefined;
  }
  const own = options?.traits;
  if (own !== undefined && !Array.isArray(own)) {
    definition(`Table ${table} traits must be a list of traits.`);
  }
  if (own !== undefined) checkTraitValues(own, `Table ${table}`);
  const local = Array.isArray(own) && own.length > 0 ? (own as readonly Trait[]) : undefined;
  if ((shared === undefined || shared.length === 0) && local === undefined) return undefined;
  const traits =
    local === undefined
      ? shared
      : shared === undefined || shared.length === 0
        ? local
        : [...shared, ...local];
  if (traits === undefined) return undefined;
  const model: TraitModel = { columns: { ...columns }, presets: options?.presets };
  for (const trait of traits) trait.apply(model, { table });
  return { ...model, traits };
}

/** Shared by tables without traits, so that path allocates nothing. */
const NO_TRAITS: readonly Trait[] = Object.freeze([]);

function compileTable(
  item: AnyTable,
  namespace: ReturnType<typeof staticNamespace>,
  names: Names,
  codecs: SchemaCodecs,
  requires: SchemaRequires | undefined,
  idDefault: SchemaIdDefault | undefined,
  enums: Map<string, EnumNote>,
  schemaTraits: readonly Trait[] | undefined,
  bare: boolean,
  tenancy: ColumnTenancy | undefined,
  extra: { gist: boolean },
): Prepared {
  const options = item.options as StoredOptions | undefined;
  const applied = openTableTraits(
    item.name,
    item.columns,
    schemaTraits,
    item.options as
      | {
          readonly traits?: unknown;
          readonly omitDefaults?: unknown;
          readonly presets?: Readonly<Record<string, unknown>>;
        }
      | undefined,
  );
  readTableNames(item.name, options);
  const sqlName = names.table(item);
  assertIdentifier(sqlName, `table ${item.name}`);
  const provenance: Provenance =
    item.source === undefined
      ? { origin: "file", name: item.name }
      : { origin: "file", name: item.name, source: item.source };
  const parent: ObjectRef = { namespace, name: sqlName };
  const tableDependencies: ObjectIdentity[] = [];

  const columns: PreparedColumn[] = [];
  const columnPrimary: string[] = [];
  /** SQL name to field, for the identity columns that mark themselves as the primary key. */
  const identityKeys = new Map<string, string>();
  const byField = new Map<string, PreparedColumn>();
  const bySql = new Map<string, PreparedColumn>();
  const built: Record<string, ColumnHandle> = {};
  const sourceColumns: Readonly<Record<string, object>> =
    applied === undefined ? item.columns : applied.columns;
  for (const [field, builder] of Object.entries(sourceColumns)) {
    if (!(builder instanceof ColumnBuilder)) {
      definition(`Column ${item.name}.${field} must be a column builder.`);
    }
    const column = applySchemaCodec(
      applySchemaTime(
        applySchemaId(builder as unknown as ColumnView, idDefault),
        codecs.timestamps,
        `${item.name}.${field}`,
      ),
      codecs,
    );
    const columnSql = column.state.sqlName ?? names.name(field);
    if (bySql.has(columnSql)) {
      catalogError(
        "OKM1023",
        `Table ${item.name} columns ${bySql.get(columnSql)?.field ?? ""} and ${field} use SQL name ${columnSql}. Name one with sqlName.`,
      );
    }
    if (names.casing !== undefined)
      assertColumnIdentifier(columnSql, `column ${item.name}.${field}`);
    const mark =
      applied !== undefined ? (builder as { readonly trait?: unknown }).trait : undefined;
    const traitName = typeof mark === "string" ? mark : undefined;
    const columnProvenance: Provenance =
      traitName === undefined
        ? provenance
        : {
            origin: "trait",
            name: traitName,
            ...(provenance.source !== undefined ? { source: provenance.source } : {}),
          };
    const prepared: PreparedColumn = {
      field,
      sqlName: columnSql,
      dataType: formatType(modelType(column.state), column.state.dims),
      state: column.state,
      time: column.state.time && (column.state.time.mode ?? codecs.timestamps),
      provenance: columnProvenance,
    };
    columns.push(prepared);
    byField.set(field, prepared);
    bySql.set(prepared.sqlName, prepared);
    built[field] = columnHandle(prepared.sqlName, { dataType: prepared.dataType });
    if (column.state.primaryKey) {
      if (column.state.nullable) {
        catalogError("OKM1020", `Primary key ${item.name}.${field} is nullable.`);
      }
      columnPrimary.push(prepared.sqlName);
      if (column.state.identity !== undefined) identityKeys.set(prepared.sqlName, field);
    }
    if (column.state.defaultSql === "uuidv7()") {
      refuseUuidV7(requires);
    }
    const labels = column.state.enumLabels;
    if (labels !== undefined) {
      noteEnum(
        enums,
        labels,
        column.state.typeDependency ?? prepared.sqlName,
        sqlName,
        provenance,
        column.state.enumComment,
        column.state.enumGrants,
      );
    }
    const composite = compositeMark(column.state.encode);
    if (composite !== undefined) {
      for (const item of composite.enums) {
        noteEnum(enums, item.labels, item.name, sqlName, provenance, item.comment, item.grants);
      }
    }
  }

  // Every callback below reads this view, so a handle the table lacks fails with its name
  // instead of printing as `null` in the SQL.
  const handles = strictHandles(item.name, built);
  const optionPrimary = readPrimaryKey(item.name, options, byField);
  if (optionPrimary.withoutOverlaps === true) refuseTemporal(requires);
  // An identity column is its own primary key only when no `primaryKey` list holds it. A list that
  // holds it is the key, and the column adds none.
  const ownPrimary = columnPrimary.filter(
    (name) => !(identityKeys.has(name) && optionPrimary.columns.includes(name)),
  );
  if (ownPrimary.length > 1) {
    catalogError(
      "OKM1020",
      `Table ${item.name} has more than one primary key (${ownPrimary.join(", ")}). One primary key is accepted.`,
    );
  }
  const own = ownPrimary[0];
  if (own !== undefined && optionPrimary.columns.length > 0) {
    const identity = identityKeys.get(own);
    catalogError(
      "OKM1020",
      identity === undefined
        ? `Table ${item.name} has two primary keys. One primary key is accepted.`
        : `Table ${item.name} has two primary keys: the identity column ${identity} and the primaryKey list. Add ${identity} to primaryKey, or drop the list.`,
    );
  }
  const primary = optionPrimary.columns.length > 0 ? optionPrimary.columns : ownPrimary;
  const primaryKey: ConstraintInput | undefined =
    primary.length === 0
      ? undefined
      : {
          parent,
          constraintKind: "primaryKey",
          columns: primary,
          provenance,
          ...(optionPrimary.withoutOverlaps === true ? { withoutOverlaps: true as const } : {}),
        };
  if (primary.length > 0 && optionPrimary.withoutOverlaps === true) {
    const last = bySql.get(primary[primary.length - 1] ?? "");
    if (last === undefined || !isRangeDataType(last.dataType, last.state.encode)) {
      definition(`Primary key ${item.name} WITHOUT OVERLAPS needs a range as its last column.`);
    }
  }
  const exclusions =
    options?.exclusions === undefined
      ? []
      : compileTableExclusions(item.name, options, parent, provenance, byField, tenancy, extra);
  const namedUniques =
    options?.unique === undefined
      ? []
      : compileUniques(item.name, options, parent, provenance, byField);
  const sqlNameOf = (field: string): string => byField.get(field)?.sqlName ?? field;
  const indexes =
    options?.indexes === undefined
      ? []
      : compileIndexes(
          item.name,
          `Table ${item.name} indexes`,
          options.indexes,
          handles,
          parent,
          provenance,
          bare,
          sqlNameOf,
        );
  for (const held of applied === undefined ? NO_TRAITS : applied.traits) {
    if (held.indexes === undefined) continue;
    indexes.push(
      ...compileIndexes(
        item.name,
        `Trait ${held.name} indexes on ${item.name}`,
        held.indexes as (columns: Readonly<Record<string, ColumnHandle>>) => readonly IndexCall[],
        handles,
        parent,
        {
          origin: "trait",
          name: held.name,
          ...(provenance.source !== undefined ? { source: provenance.source } : {}),
        },
        bare,
        sqlNameOf,
      ),
    );
  }
  const checks =
    options?.checks === undefined
      ? []
      : compileChecks(item.name, options, handles, parent, provenance, byField);

  return {
    tsName: item.name,
    sqlName,
    parent,
    provenance,
    columns,
    primary,
    uniques: uniqueTargets(primary, columns, bySql, options, handles),
    byField,
    bySql,
    relationOptions: relationInput(item.name, options),
    ...(applied !== undefined ? { traits: applied.traits } : {}),
    presets: applied?.presets ?? options?.presets,
    ...(options?.foreignKeys !== undefined ? { foreignKeys: options.foreignKeys } : {}),
    handles,
    options,
    tableDependencies,
    ...(primaryKey !== undefined ? { primaryKey } : {}),
    exclusions,
    namedUniques,
    indexes,
    checks,
    ...archiveModel(item),
  };
}

function uniqueTargets(
  primary: readonly string[],
  columns: readonly PreparedColumn[],
  bySql: ReadonlyMap<string, PreparedColumn>,
  options: StoredOptions | undefined,
  handles: Readonly<Record<string, ColumnHandle>>,
): readonly (readonly string[])[] {
  const uniques: string[][] = [];
  if (primary.length > 0) {
    const fields: string[] = [];
    for (const sqlName of primary) {
      const column = bySql.get(sqlName);
      if (column !== undefined) fields.push(column.field);
    }
    if (fields.length > 0) uniques.push(fields);
  }
  for (const column of columns) {
    if (column.state.unique !== undefined) uniques.push([column.field]);
  }
  const named = options?.unique;
  if (named !== undefined) {
    for (const fields of Object.values(named)) uniques.push([...fields]);
  }
  const build = options?.indexes;
  if (build !== undefined) {
    const calls = build(handles);
    if (Array.isArray(calls)) {
      for (const call of calls) {
        if (call.isUnique !== true || call.predicate === undefined) continue;
        const fields: string[] = [];
        let whole = true;
        for (const sqlName of call.columns) {
          const column = bySql.get(sqlName);
          if (column === undefined) {
            whole = false;
            break;
          }
          fields.push(column.field);
        }
        if (whole && fields.length > 0) uniques.push(fields);
      }
    }
  }
  return uniques;
}

function relationInput(tableName: string, options: StoredOptions | undefined): unknown {
  const relations = (options as { readonly relations?: unknown } | undefined)?.relations;
  if (relations === undefined) return undefined;
  if (typeof relations !== "object" || relations === null || Array.isArray(relations)) {
    definition(`Table ${tableName} relations must be an object of one() and many() calls.`);
  }
  return relations;
}

function compileUniques(
  tableName: string,
  options: StoredOptions | undefined,
  parent: ObjectRef,
  provenance: Provenance,
  byField: ReadonlyMap<string, PreparedColumn>,
): ConstraintInput[] {
  const unique = options?.unique;
  if (unique === undefined) return [];
  const accepted = [...byField.keys()].sort();
  const held: ConstraintInput[] = [];
  for (const [name, fields] of Object.entries(unique)) {
    if (!Array.isArray(fields)) {
      refuseValue(
        `Unique ${tableName}.${name}`,
        "its columns",
        fields,
        "Pass a list of column names. The object key is the stored constraint name.",
      );
    }
    if (fields.length === 0) {
      definition(`Unique ${tableName}.${name} needs a column.`);
    }
    const columns: string[] = [];
    for (const field of fields) {
      const column = byField.get(field);
      if (column === undefined) {
        throwNamed(
          "OKM1020",
          field,
          accepted,
          `Unique ${tableName}.${name} names ${field}, which is not a column of ${tableName}. Accepted names: ${list(accepted)}.`,
        );
      }
      columns.push(column.sqlName);
    }
    const logical = isLogicalUnique(unique, name);
    held.push({
      parent,
      constraintKind: "unique",
      columns,
      ...(logical ? {} : { name }),
      nameKey: name,
      provenance,
    });
  }
  return held;
}

function compileIndexes(
  tableName: string,
  where: string,
  build: (columns: Readonly<Record<string, ColumnHandle>>) => readonly IndexCall[],
  handles: Readonly<Record<string, ColumnHandle>>,
  parent: ObjectRef,
  provenance: Provenance,
  bare: boolean,
  sqlNameOf: (field: string) => string,
): IndexInput[] {
  bindIndexNames(sqlNameOf);
  let calls: readonly IndexCall[];
  try {
    calls = build(handles);
  } finally {
    clearIndexNames();
  }
  if (!Array.isArray(calls)) {
    definition(`${where} must return an array.`);
  }
  const held: IndexInput[] = [];
  for (const call of calls) {
    if (bare && call.tenantGlobal !== undefined) {
      definition(`Table ${tableName} index().global() needs tenancy.`);
    }
    if (bare && call.tenantScoped === true) {
      definition(`Table ${tableName} index().scoped() needs tenancy.`);
    }
    const built = readIndex(tableName, call);
    const entry: IndexInput = {
      parent,
      columns: built.columns,
      unique: built.isUnique === true,
      nameKey: built.nameKey ?? (built.columns.length > 0 ? built.columns.join("_") : "expr"),
      name: built.sqlName,
      predicate: built.predicate,
      expression: built.expression,
      method: built.method,
      include: built.included,
      elements: built.elements,
      storage: built.storage,
      nullsNotDistinct: built.nullsNotDistinct,
      ...(built.commentText !== undefined ? { comment: built.commentText } : {}),
      provenance,
    };
    const { uses } = built as { readonly uses?: readonly unknown[] };
    held.push(uses === undefined ? entry : noteSources(entry, uses));
  }
  return held;
}

type CheckBuild = (columns: Readonly<Record<string, ColumnHandle>>) => SqlText;

function compileChecks(
  tableName: string,
  options: StoredOptions | undefined,
  handles: Readonly<Record<string, ColumnHandle>>,
  parent: ObjectRef,
  provenance: Provenance,
  byField: ReadonlyMap<string, PreparedColumn>,
): HeldCheck[] {
  const checks = options?.checks;
  if (checks === undefined) return [];
  const held: HeldCheck[] = [];
  for (const [name, build] of Object.entries(checks)) {
    const where = `Check ${tableName}.${name}`;
    let fn: CheckBuild;
    let enforced = true;
    let comment: string | undefined;
    if (typeof build === "function") {
      fn = build as CheckBuild;
    } else if (typeof build === "object" && build !== null) {
      closedKeys(where, build, ["expression", "enforced", "comment"]);
      const record = build as {
        readonly expression?: unknown;
        readonly enforced?: unknown;
        readonly comment?: unknown;
      };
      if (typeof record.expression !== "function") {
        refuseValue(
          where,
          "its expression",
          record.expression,
          "Pass a function, or { expression }.",
        );
      }
      if (record.enforced !== undefined && record.enforced !== false) {
        refuseValue(
          where,
          "the option `enforced`",
          record.enforced,
          "Pass enforced: false, or omit it. A check is enforced unless that is false.",
        );
      }
      if (record.comment !== undefined && typeof record.comment !== "string") {
        refuseValue(where, "the option `comment`", record.comment, "Pass a string.");
      }
      fn = record.expression as CheckBuild;
      enforced = record.enforced !== false;
      comment = record.comment;
    } else {
      refuseValue(where, "a check", build, "Pass a function, or { expression }.");
    }
    const used: string[] = [];
    const value = fn(track(handles, used));
    const text = readCheck(tableName, name, value);
    const columns: string[] = [];
    for (const field of used) {
      const column = byField.get(field);
      if (column !== undefined) columns.push(column.sqlName);
    }
    held.push({
      input: noteSources(
        {
          parent,
          constraintKind: "check",
          columns,
          nameKey: name,
          expression: text,
          provenance,
          ...(comment !== undefined ? { comment } : {}),
        } satisfies ConstraintInput,
        [value],
      ),
      ...(enforced ? {} : { enforced: false as const }),
    });
  }
  return held;
}

type NormalizedReference = Omit<ReferenceModifier, "onDelete"> & {
  readonly onDelete?: "cascade" | "restrict" | "no action" | "set null" | "set default";
};

function normalizedReference(reference: ReferenceModifier): NormalizedReference;
function normalizedReference(
  reference: ReferenceModifier | undefined,
): NormalizedReference | undefined;
function normalizedReference(
  reference: ReferenceModifier | undefined,
): NormalizedReference | undefined {
  if (reference === undefined) return undefined;
  const onDelete = readOnDelete("references()", reference.onDelete);
  const onDeleteColumns = onDelete.onDeleteColumns ?? reference.onDeleteColumns;
  const onUpdate = readAction("references()", "onUpdate", reference.onUpdate);
  if (reference.match !== undefined && reference.match !== "full") {
    refuseValue(
      "references()",
      "the option `match`",
      reference.match,
      'Pass "full", or omit match.',
    );
  }
  deferFields(reference.deferrable, "references()");
  return {
    table: reference.table,
    ...(onDelete.onDelete !== undefined ? { onDelete: onDelete.onDelete } : {}),
    ...(onDeleteColumns !== undefined ? { onDeleteColumns } : {}),
    ...(onUpdate !== undefined ? { onUpdate } : {}),
    ...(reference.columns !== undefined ? { columns: reference.columns } : {}),
    ...(reference.along !== undefined ? { along: reference.along } : {}),
    ...(reference.match === "full" ? { match: "full" as const } : {}),
    ...(reference.deferrable !== undefined ? { deferrable: reference.deferrable } : {}),
    ...(reference.comment !== undefined ? { comment: reference.comment } : {}),
  };
}

function compileForeignKeys(
  item: Prepared,
  byName: ReadonlyMap<string, Prepared>,
  accepted: readonly string[],
  foreignKeys: ConstraintInput[],
  edges: FkEdge[],
): void {
  for (const column of item.columns) {
    const reference = normalizedReference(column.state.references);
    if (reference === undefined) {
      continue;
    }
    const target = targetTable(byName, accepted, reference.table);
    const localColumns = localKey(item, column, reference);
    const targetColumns = resolveTarget(item, column, target, reference);
    if (localColumns.length !== targetColumns.length) {
      catalogError(
        "OKM1021",
        `Foreign key ${item.tsName}.${column.field} on ${target.tsName} has ${localColumns.length} local columns and ${targetColumns.length} target columns.`,
      );
    }
    if (
      (reference.onDelete === "set null" || reference.onUpdate === "set null") &&
      reference.onDeleteColumns === undefined
    ) {
      for (const local of localColumns) {
        if (!local.state.nullable) {
          definition(
            `Foreign key ${item.tsName}.${column.field} uses set null. ${item.tsName}.${local.field} must be nullable.`,
          );
        }
      }
    }
    const localNames: string[] = [];
    const remoteNames: string[] = [];
    for (let index = 0; index < localColumns.length; index += 1) {
      const local = localColumns[index];
      const remote = targetColumns[index];
      if (local === undefined || remote === undefined) continue;
      if (local.dataType !== remote.dataType) {
        catalogError(
          "OKM1022",
          `Foreign key ${item.tsName}.${local.field} is ${local.dataType} and ${target.tsName}.${remote.field} is ${remote.dataType}. Accepted type: ${remote.dataType}.`,
        );
      }
      localNames.push(local.sqlName);
      remoteNames.push(remote.sqlName);
    }
    foreignKeys.push({
      parent: item.parent,
      constraintKind: "foreignKey",
      columns: localNames,
      nameKey: column.sqlName,
      provenance: item.provenance,
      references: {
        parent: target.parent,
        columns: remoteNames,
        ...(reference.onDelete !== undefined ? { onDelete: reference.onDelete } : {}),
        ...(reference.onUpdate !== undefined ? { onUpdate: reference.onUpdate } : {}),
        ...(reference.match === "full" ? { match: "full" as const } : {}),
        ...(reference.onDeleteColumns !== undefined
          ? { onDeleteColumns: reference.onDeleteColumns }
          : {}),
      },
      ...deferFields(reference.deferrable, "references()"),
      ...(reference.comment !== undefined ? { comment: reference.comment } : {}),
    });
    edges.push({
      fromTable: item.tsName,
      fromField: column.field,
      toTable: target.tsName,
      local: localNames,
      remote: remoteNames,
    });
  }
}

/** The table a foreign key points at, or OKM1020 naming the nearest table. */
function targetTable(
  byName: ReadonlyMap<string, Prepared>,
  accepted: readonly string[],
  name: string,
  key?: string,
): Prepared {
  const target = byName.get(name);
  if (target !== undefined) return target;
  const subject =
    key === undefined ? `Table ${name}` : `Foreign key ${key} names table ${name}, which`;
  throwNamed(
    "OKM1020",
    name,
    accepted,
    `${subject} is not in the schema. Accepted names: ${list(accepted)}.`,
  );
}

function compileNamedForeignKeys(
  item: Prepared,
  byName: ReadonlyMap<string, Prepared>,
  accepted: readonly string[],
  foreignKeys: ConstraintInput[],
  requires: SchemaRequires | undefined,
): void {
  const keys = item.foreignKeys?.(item.handles);
  if (keys === undefined) return;
  for (const name of Object.keys(keys)) {
    const spec = keys[name];
    if (spec === undefined) continue;
    const where = `Foreign key ${item.tsName}.${name}`;
    closedKeys(where, spec, [
      "columns",
      "references",
      "onDelete",
      "onUpdate",
      "match",
      "deferrable",
      "comment",
      "period",
    ]);
    closedKeys(`${where} references`, spec.references, ["table", "columns"]);
    const target = targetTable(byName, accepted, spec.references.table, `${item.tsName}.${name}`);
    const reference = normalizedReference({
      table: spec.references.table,
      columns: spec.references.columns,
      ...(spec.onDelete !== undefined ? { onDelete: spec.onDelete } : {}),
      ...(spec.onUpdate !== undefined ? { onUpdate: spec.onUpdate } : {}),
      ...(spec.match !== undefined ? { match: spec.match } : {}),
      ...(spec.deferrable !== undefined ? { deferrable: spec.deferrable } : {}),
    });
    const sqlOf = (found: Prepared, column: string): string =>
      (found.byField.get(column) ?? found.bySql.get(column))?.sqlName ?? column;
    const columns = spec.columns.map((column) => sqlOf(item, column));
    if (spec.period === true) {
      refuseTemporal(requires);
      const local =
        item.byField.get(spec.columns[spec.columns.length - 1] ?? "") ??
        item.bySql.get(spec.columns[spec.columns.length - 1] ?? "");
      const remoteName = spec.references.columns[spec.references.columns.length - 1] ?? "";
      const remote = target.byField.get(remoteName) ?? target.bySql.get(remoteName);
      if (
        local === undefined ||
        remote === undefined ||
        !isRangeDataType(local.dataType, local.state.encode) ||
        !isRangeDataType(remote.dataType, remote.state.encode)
      ) {
        definition(
          `Foreign key ${item.tsName}.${name} PERIOD needs a range as the last column of each side.`,
        );
      }
    }
    foreignKeys.push({
      parent: item.parent,
      constraintKind: "foreignKey",
      name,
      columns,
      ...(spec.period === true ? { period: true as const } : {}),
      nameKey: recoveredNameKey("foreignKey", item.parent.name, name, columns),
      provenance: item.provenance,
      ...(spec.comment !== undefined ? { comment: spec.comment } : {}),
      references: {
        parent: target.parent,
        columns: spec.references.columns.map((column) => sqlOf(target, column)),
        ...(reference.onDelete !== undefined ? { onDelete: reference.onDelete } : {}),
        ...(reference.onUpdate !== undefined ? { onUpdate: reference.onUpdate } : {}),
        ...(reference.match === "full" ? { match: "full" as const } : {}),
        ...(reference.onDeleteColumns !== undefined
          ? { onDeleteColumns: reference.onDeleteColumns }
          : {}),
      },
      ...deferFields(reference.deferrable, "foreignKeys()"),
    });
  }
}

function keyFail(
  item: Prepared,
  column: PreparedColumn,
  problem: string,
  accepted: readonly string[],
  input?: string,
): never {
  const message = `Foreign key ${item.tsName}.${column.field} ${problem} Accepted columns: ${list(accepted)}.`;
  if (input === undefined) catalogError("OKM1021", message);
  throwNamed("OKM1021", input, accepted, message);
}

function localKey(
  item: Prepared,
  column: PreparedColumn,
  reference: ReferenceModifier,
): readonly PreparedColumn[] {
  const along = reference.along;
  if (along === undefined || along.length === 0) return [column];
  const accepted = [...item.byField.keys()].sort();
  const columns: PreparedColumn[] = [column];
  for (const name of along) {
    const extra = item.byField.get(name) ?? item.bySql.get(name);
    if (extra === undefined) {
      keyFail(item, column, `includes ${name}, which is not a column.`, accepted, name);
    }
    columns.push(extra);
  }
  return columns;
}

function resolveTarget(
  item: Prepared,
  column: PreparedColumn,
  target: Prepared,
  reference: ReferenceModifier,
): readonly PreparedColumn[] {
  const accepted = [...target.byField.keys()].sort();
  const named = reference.columns;
  if (named !== undefined) {
    const found: PreparedColumn[] = [];
    for (const name of named) {
      const match = target.byField.get(name) ?? target.bySql.get(name);
      if (match === undefined) {
        keyFail(
          item,
          column,
          `references ${name} on ${target.tsName}, which is not a column.`,
          accepted,
          name,
        );
      }
      found.push(match);
    }
    if (found.length !== 1 && reference.along === undefined) {
      keyFail(item, column, `on ${target.tsName} is ambiguous. Use foreignKeys.`, accepted);
    }
    return found;
  }
  if (target.primary.length === 0) {
    keyFail(item, column, `on ${target.tsName} has no primary key.`, accepted);
  }
  if (target.primary.length !== 1) {
    keyFail(item, column, `on ${target.tsName} is ambiguous.`, target.primary);
  }
  const sqlName = target.primary[0] ?? "";
  const match = target.bySql.get(sqlName);
  if (match === undefined) {
    keyFail(item, column, `on ${target.tsName} is missing its target.`, accepted);
  }
  return [match];
}

/**
 * Applies `defaults.bigint` and `defaults.numeric` when the column names no `as`.
 *
 * @param column - Column as declared
 * @param codecs - Schema defaults
 * @returns The column reads should see
 */
function applySchemaCodec(column: ColumnView, codecs: SchemaCodecs): ColumnView {
  const state = column.state;
  const apply = state.applyDefaultCodec;
  if (apply === undefined || state.typeLabel !== undefined || state.dims !== 0) return column;
  const next = apply(codecs);
  if (next === undefined) return column;
  return new ColumnBuilder({
    ...state,
    ...next,
  } as ColumnState<unknown>) as unknown as ColumnView;
}

/** OKM1120 unless `omitDefaults` is `{ reason }`. */
function readOmitDefaults(table: string, value: unknown): void {
  if (typeof value === "string") {
    refuseValue(
      `Table ${table}`,
      "the option `omitDefaults`",
      value,
      'Pass omitDefaults: { reason: "..." }.',
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuseValue(
      `Table ${table}`,
      "the option `omitDefaults`",
      value,
      'Pass omitDefaults: { reason: "..." }.',
    );
  }
  closedKeys(`Table ${table} omitDefaults`, value, ["reason"]);
  const reason = (value as { readonly reason?: unknown }).reason;
  if (typeof reason !== "string" || reason.trim().length === 0) {
    refuseValue(
      `Table ${table} omitDefaults`,
      "the option `reason`",
      reason,
      'Pass omitDefaults: { reason: "..." }.',
    );
  }
}

function readTableNames(tableName: string, options: StoredOptions | undefined): void {
  if (options?.sqlName !== undefined) {
    if (options.sqlName.length === 0) {
      definition(`Table ${tableName} sqlName must be a non-empty SQL identifier.`);
    }
    assertIdentifier(options.sqlName, `table ${tableName} sqlName`);
  }
  if (options?.renamedFrom !== undefined) {
    if (options.renamedFrom.length === 0) {
      definition(`Table ${tableName} renamedFrom must be a non-empty previous name.`);
    }
    assertIdentifier(options.renamedFrom, `table ${tableName} renamedFrom`);
  }
}

function requireListed(key: string, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    refuseValue(
      "schema()",
      key,
      value,
      `Pass ${key} as a list of declarations, or omit it. A string is not a declaration.`,
    );
  }
  for (const item of value) {
    const contribute = (item as { readonly contribute?: unknown } | null)?.contribute;
    if (typeof contribute !== "function") {
      refuseValue(
        "schema()",
        `an entry of ${key}`,
        item,
        `Each ${key} entry is a declaration, such as extension(), fn(), trigger(), or view().`,
      );
    }
  }
}

function readCasing(casing: Casing | undefined): Casing | undefined {
  if (casing !== undefined && casing !== "snake" && casing !== "camel") {
    definition(`schema() casing ${String(casing)} must be snake or camel.`);
  }
  return casing;
}

function codecsFromDefaults(defaults: SchemaDefaults | undefined): SchemaCodecs {
  const record = readDefaultsObject(defaults);
  const bigint = record?.bigint ?? "string";
  const numeric = record?.numeric ?? "string";
  if (bigint !== "string" && bigint !== "number" && bigint !== "bigint") {
    refuseValue(
      "schema({ defaults })",
      "the option `bigint`",
      bigint,
      'Pass "string", "number", or "bigint".',
    );
  }
  if (numeric !== "string" && numeric !== "number") {
    refuseValue(
      "schema({ defaults })",
      "the option `numeric`",
      numeric,
      'Pass "string" or "number".',
    );
  }
  return { bigint, numeric, timestamps: timeMode(record?.time ?? "iso", "schema() defaults.time") };
}

function readDefaultsObject(defaults: unknown): SchemaDefaults | undefined {
  if (defaults === undefined) return undefined;
  if (typeof defaults !== "object" || defaults === null || Array.isArray(defaults)) {
    refuseValue(
      "schema()",
      "the option `defaults`",
      defaults,
      "Pass defaults: { bigint, numeric, time, id }.",
    );
  }
  closedKeys("schema({ defaults })", defaults, ["bigint", "numeric", "time", "id"]);
  return defaults as SchemaDefaults;
}

/** The schema a table's `namespace` option names, or `undefined` when it sets none. */
function declaredTableNamespace(table: object | undefined): string | undefined {
  const value = (table as { readonly options?: { readonly namespace?: unknown } } | undefined)
    ?.options?.namespace;
  return typeof value === "string" ? value : undefined;
}

/**
 * Whether the declared table carries the `external(...)` mark.
 *
 * Reads the symbol `withOwner` stores, so the owner module stays out of the
 * query graph. `connect` uses the flag to place the table from the build record.
 */
function isExternalTable(table: object | undefined): boolean {
  if (table === undefined) return false;
  return (
    (table as { readonly [key: symbol]: unknown })[Symbol.for("okmodel.tableOwner")] === "external"
  );
}

function tableModel(
  item: Prepared,
  edges: readonly FkEdge[],
  byName: ReadonlyMap<string, Prepared>,
  accepted: readonly string[],
  scopeFields: readonly string[] | undefined,
  external: boolean,
  declaredNamespace: string | undefined,
): TableModel {
  const primary: string[] = [];
  for (const sqlName of item.primary) {
    const column = item.bySql.get(sqlName);
    if (column !== undefined) primary.push(column.field);
  }
  let conceal = false;
  const partitionKey = item.options?.partition?.fields ?? [];
  const columns: ColumnModel[] = item.columns.map((column) => {
    const state = column.state;
    const hidden = state.filterable === true ? "filter" : state.hidden;
    if (hidden || state.sensitive) conceal = true;
    // A counter is the database's to write, so an explicit insert or update is OKM1120.
    const counter =
      state.seriesDraft !== undefined && counterSeries(state.seriesDraft, item.options);
    const writable =
      state.guarded !== true &&
      state.omitWrite !== true &&
      !counter &&
      state.generated === undefined;
    const fill = state.clientDefault;
    return {
      field: column.field,
      sql: column.sqlName,
      dataType: column.dataType,
      encode: (state.dims === 0 && state.named !== undefined
        ? state.named(`${item.tsName}.${column.field}`)
        : state.encode) as (value: unknown) => string,
      // A text the codec cannot read names `table.field`, so the log says which column.
      decode:
        state.decode === decodeText
          ? undefined
          : labelDecode(state.decode as (wire: string) => unknown, item.tsName, column.field),
      hidden,
      sensitive: state.sensitive,
      ...(state.hiddenByDefault === true && state.generated?.build !== undefined
        ? { vectorBuild: state.generated.build as NonNullable<ColumnModel["vectorBuild"]> }
        : {}),
      guarded: state.guarded,
      writable,
      guardUpdate: writable && primary.includes(column.field),
      ...(writable && primary.includes(column.field) && partitionKey.includes(column.field)
        ? { move: true as const }
        : {}),
      ...(fill !== undefined ? { fill, clientDefault: "client" as const } : {}),
      ...(state.dims > 0 ? { elementEncode: state.elementEncode } : {}),
      accepts: state.accepts,
      ...(column.time !== undefined ? { time: column.time } : {}),
      nullable: state.nullable,
    };
  });
  return {
    name: item.tsName,
    sql: item.sqlName,
    ns: declaredNamespace ?? "public",
    ref: qualifiedIdent(declaredNamespace ?? "public", item.sqlName),
    ...(declaredNamespace !== undefined ? { namespace: declaredNamespace } : {}),
    ...(external ? { external: true as const } : {}),
    primary,
    uniques: item.uniques,
    columns,
    relations: resolveRelations(item, edges, byName, accepted, scopeFields),
    ...(conceal ? { conceal: true as const } : {}),
    ...((item.options?.storage as { unlogged?: boolean } | undefined)?.unlogged === true
      ? { unlogged: true as const }
      : {}),
    ...(item.traits !== undefined ? { traits: item.traits } : {}),
    ...(item.provenance.source !== undefined ? { source: item.provenance.source } : {}),
    ...(item.archive !== undefined ? { archive: item.archive } : {}),
    ...(item.presets !== undefined ? { presets: item.presets } : {}),
    ...watchModel(item, scopeFields),
    ...(partitionKey.length > 0 ? { partitionKey } : {}),
  };
}

/**
 * Table options whose value is made by a function the app imports, and the members the core
 * calls on it. A value that lacks one was not made by that function.
 */
const FEATURE_OPTIONS = {
  watch: ["objects", "start", "until"],
  partition: ["compile", "check"],
} as const;

/** Whether `value` is what the feature's function returns: its mark and every member the core calls. */
function isFeatureValue(key: keyof typeof FEATURE_OPTIONS, value: unknown): boolean {
  const held = value as Record<string, unknown> | null | undefined;
  if (held?.["~feature"] !== key) return false;
  if (key === "partition" && !Array.isArray(held.fields)) return false;
  return FEATURE_OPTIONS[key].every((member) => typeof held[member] === "function");
}

/**
 * Refuses a feature option that is not the value its function returns.
 *
 * `watch` and `partition` hold the value their function returns, whole. Any other value is
 * refused with what was passed: plain data, a function that was not called, `null`, an array,
 * the other feature's value, or an object that has the mark and not the members. `validate` holds
 * a list of rules from `v`.
 *
 * @param name - Table name, for the message
 * @param options - The options the caller passed to `table()`
 */
function checkFeatures(name: string, options: object | undefined): void {
  if (options === undefined) return;
  const record = options as Record<string, unknown>;
  const where = `Table ${name}`;
  const rules = record.validate;
  if (rules !== undefined) {
    const answer = 'Pass a list of rules from `v` in "okmodel/validate": validate: [v.rule(...)].';
    if (!Array.isArray(rules)) refuseValue(where, "the option `validate`", rules, answer);
    for (const rule of rules) {
      if ((rule as { readonly "~feature"?: unknown } | null)?.["~feature"] !== "validate") {
        refuseValue(where, "a rule in the option `validate`", rule, answer);
      }
    }
  }
  for (const key of ["watch", "partition"] as const) {
    const value = record[key];
    if (value !== undefined && !isFeatureValue(key, value)) {
      // An object with this feature's mark and a missing member was built or changed by hand.
      const marked = (value as { readonly "~feature"?: unknown } | null)?.["~feature"] === key;
      refuseValue(
        where,
        `the option \`${key}\``,
        marked ? {} : value,
        `Pass the value that \`${key}()\` from "okmodel/pg/${key}" returns${marked ? ", unchanged" : ""}.`,
      );
    }
  }
}

/**
 * The first rule a table declares, on a field or in its `validate` option.
 *
 * A table with no rule does not validate its writes and keeps no validation
 * member on its model. The rule is a value from `okmodel/validate`: the core
 * calls it and never imports that module.
 *
 * @param source - The table as declared
 * @param held - The effective columns, which the checks read the types from
 * @returns The rule, or `undefined` when the table holds none
 */
function validateOf(
  source: AnyTable | undefined,
  held: ReadonlyMap<string, PreparedColumn>,
):
  | {
      readonly feature: ValidateFeature;
      readonly source: AnyTable;
      readonly held: ReadonlyMap<string, PreparedColumn>;
    }
  | undefined {
  if (source === undefined) return undefined;
  const row = (source.options as { readonly validate?: readonly ValidateFeature[] } | undefined)
    ?.validate;
  const first = row?.[0];
  if (first !== undefined) return { feature: first, source, held };
  for (const column of Object.values(source.columns)) {
    const rule = (column as { readonly state?: { readonly validate?: ValidateModifier } }).state
      ?.validate?.rules[0];
    if (rule !== undefined) return { feature: rule, source, held };
  }
  return undefined;
}

function watchModel(
  item: Prepared,
  scopeFields: readonly string[] | undefined,
):
  | {
      readonly watch: {
        readonly push: boolean;
        readonly tenant?: readonly string[];
        readonly feed?: { readonly keep: number | string };
        readonly feature: WatchFeature;
      };
    }
  | undefined {
  const declared = (item.options as { readonly watch?: WatchFeature } | undefined)?.watch;
  if (declared === undefined) return undefined;
  const keep = declared.feed?.keep;
  const base = {
    push: declared.push,
    ...(typeof keep === "number" || typeof keep === "string" ? { feed: { keep } } : {}),
    feature: declared,
  };
  const tenancy = (
    item.options as { readonly tenancy?: { readonly kind?: string; readonly via?: string } }
  ).tenancy;
  if (scopeFields === undefined || tenancy?.kind === "global") return { watch: base };
  // A `via()` table has no tenant column: its tenant is the one its path ends at.
  if (tenancy?.via !== undefined) return { watch: { ...base, tenant: scopeFields } };
  const tenant = scopeFields.filter((field) =>
    item.columns.some((column) => column.field === field),
  );
  return tenant.length > 0 ? { watch: { ...base, tenant } } : { watch: base };
}

function resolveRelations(
  item: Prepared,
  edges: readonly FkEdge[],
  byName: ReadonlyMap<string, Prepared>,
  accepted: readonly string[],
  scopeFields: readonly string[] | undefined,
): readonly RelationModel[] {
  const raw = item.relationOptions;
  if (raw === undefined) return [];
  const describe = (table: string) => byName.get(table);
  const record = raw as Record<string, unknown>;
  const names = Object.keys(record);
  const resolved: RelationModel[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    const call = record[name];
    if (!isRelationCall(call)) {
      refuseValue(
        `Table ${item.tsName}`,
        `the relation \`${name}\``,
        call,
        "Pass one(), many(), manyThrough(), morph(), or morphMany().",
      );
    }
    const own = (call as Partial<ManyThroughRelation>).resolve;
    if (own !== undefined) {
      resolved.push(
        own({
          owner: item.tsName,
          name,
          edges,
          tables: accepted,
          describe,
          ...(scopeFields === undefined ? {} : { scopeFields }),
        }),
      );
      continue;
    }
    if (!byName.has(call.table)) {
      throwNamed(
        "OKM1020",
        call.table,
        accepted,
        `Relation ${item.tsName}.${name} names ${call.table}, which is not in the schema. Accepted names: ${list(accepted)}.`,
      );
    }
    const field = call.field;
    const one = call.kind === "one";
    const matches = edges.filter(
      (edge) =>
        (one ? edge.fromTable : edge.toTable) === item.tsName &&
        (one ? edge.toTable : edge.fromTable) === call.table &&
        (field === undefined || edge.fromField === field),
    );
    const edge = matches[0];
    if (matches.length !== 1 || edge === undefined) {
      const hint = matches.map((found) => found.fromField).sort();
      catalogError(
        "OKM1021",
        `Relation ${item.tsName}.${name} on ${call.table} is ambiguous. Accepted columns: ${hint.length === 0 ? "none" : hint.join(", ")}.`,
      );
    }
    resolved.push(
      one
        ? { name, kind: "one", table: call.table, local: edge.local, remote: edge.remote }
        : { name, kind: "many", table: call.table, local: edge.remote, remote: edge.local },
    );
  }
  return resolved;
}

function keyFields(
  listed:
    | readonly string[]
    | { readonly columns: readonly string[]; readonly withoutOverlaps?: true },
): readonly string[] {
  if (isColumnList(listed)) return listed;
  return listed.columns;
}

function keyOverlaps(
  listed:
    | readonly string[]
    | { readonly columns: readonly string[]; readonly withoutOverlaps?: true },
): boolean {
  return !isColumnList(listed) && listed.withoutOverlaps === true;
}

function isColumnList(
  listed: readonly string[] | { readonly columns: readonly string[] },
): listed is readonly string[] {
  return Array.isArray(listed);
}

function readPrimaryKey(
  tableName: string,
  options: StoredOptions | undefined,
  byField: ReadonlyMap<string, PreparedColumn>,
): { readonly columns: readonly string[]; readonly withoutOverlaps?: true } {
  const listed = options?.primaryKey;
  if (listed === undefined) return { columns: [] };
  if (!isColumnList(listed)) {
    closedKeys(`Table ${tableName} primaryKey`, listed, ["columns", "withoutOverlaps"]);
  }
  const fields = keyFields(listed);
  const withoutOverlaps = keyOverlaps(listed);
  if (!Array.isArray(fields) || fields.length === 0) {
    definition(`Table ${tableName} primaryKey needs a column.`);
  }
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const field of fields) {
    if (typeof field !== "string" || field.length === 0 || seen.has(field)) {
      definition(`Table ${tableName} primaryKey repeats a column.`);
    }
    seen.add(field);
    const column = byField.get(field);
    if (column === undefined || column.state.nullable) {
      catalogError("OKM1020", `Primary key ${tableName}.${field} is missing or nullable.`);
    }
    columns.push(column.sqlName);
  }
  return withoutOverlaps ? { columns, withoutOverlaps: true } : { columns };
}

function compileTableExclusions(
  tableName: string,
  options: StoredOptions,
  parent: ObjectRef,
  provenance: Provenance,
  byField: ReadonlyMap<string, PreparedColumn>,
  tenancy: ColumnTenancy | undefined,
  extra: { gist: boolean },
): ConstraintInput[] {
  const declared = options.exclusions?.(
    Object.fromEntries(
      [...byField.keys()].map((field) => {
        const column = byField.get(field);
        const dataType = column?.dataType;
        return [
          field,
          columnHandle(column?.sqlName ?? field, dataType === undefined ? {} : { dataType }),
        ];
      }),
    ),
  );
  if (declared === undefined) return [];
  const compile = loadCompileExclusion();
  const held: ConstraintInput[] = [];
  const columns = new Map<string, { readonly sql: string; readonly dataType: string }>();
  for (const [field, column] of byField) {
    const info = { sql: column.sqlName, dataType: column.dataType };
    columns.set(field, info);
    columns.set(column.sqlName, info);
  }
  const tenantFields =
    tenancy === undefined || tenancy.isPath?.(tableName) === true
      ? []
      : (tenancy.keys ?? [tenancy.key]);
  const tenantKeys = tenantFields.flatMap((field) => {
    const column = byField.get(field);
    return column === undefined ? [field] : [field, column.sqlName];
  });
  for (const [key, spec] of Object.entries(declared)) {
    const compiled = compile(
      tableName,
      key,
      spec,
      columns,
      tenantKeys,
      tenancy?.isPath?.(tableName) === true,
    );
    if (compiled.gist) extra.gist = true;
    const name = `${parent.name}_${key}_excl`;
    const entry: ConstraintInput = {
      parent,
      constraintKind: "exclusion",
      name,
      nameKey: key,
      columns: compiled.elements.flatMap((element) =>
        element.column === undefined ? [] : [element.column],
      ),
      exclusion: compiled.elements,
      provenance,
      ...(compiled.expression !== undefined ? { expression: compiled.expression } : {}),
      ...deferFields(spec.deferrable, "exclusions()"),
      ...(spec.comment !== undefined ? { comment: spec.comment } : {}),
    };
    held.push(noteSources(entry, [spec]));
  }
  return held;
}

function modelType(state: {
  readonly baseType: string;
  readonly typeDependency: string | undefined;
}): string {
  if (state.typeDependency === undefined || state.typeDependency !== state.baseType)
    return state.baseType;
  return printedIdentifier(state.typeDependency);
}

/** Same symbol `column-mark.ts` stores. The PERIOD check reads it without calling `rangeMark`. */
const RANGE_MARK = Symbol.for("okmodel.range");

function isRangeDataType(dataType: string, encode: (value: unknown) => string): boolean {
  return (
    dataType.endsWith("range") ||
    (encode as { readonly [RANGE_MARK]?: unknown })[RANGE_MARK] !== undefined
  );
}

/** Database default or client generator that replaces a bare `t.id()`. */
type SchemaIdDefault =
  | { readonly kind: "database"; readonly sql: "uuidv7()" | "gen_random_uuid()" }
  | { readonly kind: "client"; readonly fill: ClientFill };

/**
 * Applies `defaults.id` to a bare `t.id()`. A column choice is left alone.
 *
 * @param column - Column as declared
 * @param idDefault - Schema id default, when set
 * @returns The column insert and the catalog should see
 */
function applySchemaId(column: ColumnView, idDefault: SchemaIdDefault | undefined): ColumnView {
  if (idDefault === undefined || column.state.idSource !== "implicit") return column;
  const fill = idDefault.kind === "client" ? idDefault.fill : undefined;
  const okid = fill?.name === "okid";
  return new ColumnBuilder({
    ...column.state,
    defaultSql: idDefault.kind === "database" ? idDefault.sql : undefined,
    clientDefault: fill,
    idSource: "column",
    ...(okid
      ? {
          baseType: "text",
          collation: "C",
          encode: encodeText,
          decode: decodeText,
          sqlForm: "quote" as const,
        }
      : {}),
  } as ColumnState<unknown>) as unknown as ColumnView;
}

/**
 * Applies `defaults.time` to a date or time column that names no mode.
 *
 * A `date` or `temporal` column gets a codec that names `label` when a value
 * has no representation in its mode.
 *
 * @param column - Column as declared
 * @param mode - Schema time default
 * @param label - `table.field`
 * @returns The column with that mode's codec, and its mode recorded
 */
function applySchemaTime(column: ColumnView, mode: TimeMode, label: string): ColumnView {
  const time = column.state.time;
  const used = time?.mode ?? mode;
  if (time === undefined || used === "iso") return column;
  return retimed(column.state, used, time.codec(used, label)) as unknown as ColumnView;
}

function requireTemporalHook(): void {
  if (!hasTemporal()) temporalMissing();
}

/**
 * Reads `defaults.id`.
 *
 * @param defaults - Schema option
 * @returns The id default, or `undefined` when the option is omitted
 */
function readIdDefault(defaults: SchemaDefaults | undefined): SchemaIdDefault | undefined {
  const record = readDefaultsObject(defaults);
  if (record === undefined) return undefined;
  const id = record.id;
  if (id === undefined) return undefined;
  const fill = readClientGenerator(id);
  if (fill !== undefined) return { kind: "client", fill };
  const word = typeof id === "string" ? id : String(id);
  const none = word === "none" ? "A column that takes its id is t.id({ supplied: true }). " : "";
  definition(
    `schema() defaults.id ${word} is not a client generator.`,
    `${none}Pass uuidv7, uuidv4, or okid(...) from "okmodel/ids".`,
  );
}

/**
 * Rejects `uuidv7()` when the schema declares a Postgres older than the feature.
 *
 * A bare `t.id()` stores `gen_random_uuid()` and is not this expression.
 * An omitted floor does not name a version, so an explicit `uuidv7()` stays until apply.
 *
 * @param requires - Declared engine range
 */
function refuseUuidV7(requires: SchemaRequires | undefined): void {
  const declared = parsePostgresFloor(requires?.postgres);
  if (!(declared > 0) || declared >= UUIDV7_POSTGRES) return;
  const need = String(UUIDV7_POSTGRES);
  const message = `uuidv7() needs PostgreSQL ${need} or higher, and this schema's minPostgres is ${String(declared)}.`;
  throw new OkmError("OKM1812", message, {
    fix: {
      summary: `Set minPostgres to ${need}, or use t.id() without the uuidv7 default.`,
    },
  });
}

/**
 * Normalises `minPostgres` and the deprecated string form to one floor.
 *
 * Passing both is an error. Any other value is an error. Omitted is `undefined`.
 * An empty `requires` object stores `{}`.
 *
 * @param minPostgres - Numeric floor
 * @param requires - Deprecated `{ postgres }` range
 * @returns The stored floor, or `undefined` when neither key was passed
 */
function readFloor(minPostgres: unknown, requires: unknown): SchemaRequires | undefined {
  if (minPostgres !== undefined && requires !== undefined) {
    definition("minPostgres or requires.postgres, not both.");
  }
  if (minPostgres === undefined && requires === undefined) return undefined;
  let major = minPostgres;
  if (minPostgres === undefined) {
    if (typeof requires !== "object" || requires === null || Array.isArray(requires)) {
      definition(minPostgresDefinition(), MIN_POSTGRES_FIX);
    }
    closedKeys("schema({ requires })", requires, ["postgres"]);
    const postgres = (requires as { readonly postgres?: unknown }).postgres;
    if (postgres === undefined) return {};
    major = typeof postgres === "string" ? parsePostgresFloor(postgres) : NaN;
  }
  if (!isPostgresMajor(major)) definition(minPostgresDefinition(), MIN_POSTGRES_FIX);
  return { postgres: formatPostgresFloor(major) };
}

function readIndex(tableName: string, call: IndexCall): IndexCall {
  if (!isIndexCall(call)) {
    refuseValue(
      `Table ${tableName} indexes`,
      "an index",
      call,
      "Return index() calls. A hand-built object is not an index.",
    );
  }
  if (call.sqlName !== undefined && call.sqlName.length === 0) {
    definition(`Index on ${tableName} name must be a non-empty SQL identifier.`);
  }
  if (call.columns.length === 0 && call.expression === undefined) {
    definition(`Index on ${tableName} needs a column.`);
  }
  for (const name of call.columns) {
    if (typeof name !== "string" || name.length === 0) {
      definition(`Index on ${tableName} must be built from column handles.`);
    }
  }
  return call;
}

function readCheck(tableName: string, name: string, value: SqlText): string {
  if (!isSqlText(value) || !value.text.trim()) {
    refuseValue(
      `Check ${tableName}.${name}`,
      "its expression",
      value,
      "Return sql`...` from the check. A bare string is not SQL.",
    );
  }
  assertStoredText(value.text, `check ${tableName}.${name}`);
  return value.text;
}

function track(
  handles: Readonly<Record<string, ColumnHandle>>,
  used: string[],
): Readonly<Record<string, ColumnHandle>> {
  return new Proxy(handles, {
    get(target, key) {
      if (typeof key === "string" && Object.hasOwn(target, key)) {
        used.push(key);
        return target[key];
      }
      return Reflect.get(target, key);
    },
  });
}

function list(names: readonly string[]): string {
  return names.length === 0 ? "(none)" : names.join(", ");
}
