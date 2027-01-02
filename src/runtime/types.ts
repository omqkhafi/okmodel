/**
 * Types for a connected client.
 *
 * Row shapes are the schema's `~row`. Operators are the tagged helpers.
 * A plain object is not a where value when the column type is an object.
 */

import type { TextSearchLanguage } from "../dialects/pg/operators.js";
import type { ClientFeature } from "../contracts/feature.js";
import type { Duration } from "../contracts/option.js";
import type { LockMode, VersionAny, WaitMode } from "./lock-mode.js";
import type { LostCommitMode } from "./tx-outcome.js";
import type { ResyncMode, WatchFrom } from "./watch-from.js";
import type { DriverCapabilities, DriverTimeouts, Notice } from "../contracts/driver.js";
import type { StatementsReport } from "../adapters/pg/bunsql-shared.js";
import type { OptionalInsert, RequiredInsert } from "../contracts/rows.js";
import type { QuerySchema } from "../dialects/pg/model.js";
import type {
  ComputedRow,
  Computation,
  FiltersOf,
  NumericKeys,
  RelFilter,
  RelationKeys,
  RelationsOf,
  RowOf,
  WhereOf,
} from "../dialects/pg/computed-types.js";
import type { Bucket } from "../dialects/pg/ops/bucket.js";
import type { Fragment } from "../dialects/pg/ops/fragment.js";
import type { Window } from "../dialects/pg/ops/window.js";
import type { Inc } from "../dialects/pg/ops/inc.js";
import type {
  ArrAppend,
  ArrRemove,
  Distance,
  Headline,
  JsonSet,
  Nearest,
  Or,
  Relevance,
  SearchMatch,
  Similarity,
  Untagged,
} from "../dialects/pg/operators.js";
import type { PathAssign, PathSelect } from "../dialects/pg/path-types.js";
import type { FieldWhere, IsJsonObject, WhereValue } from "../dialects/pg/where.js";
import type { AppliedRule, Limits, ReadCall, ReadDone, ReadOp } from "./plan.js";
import type { SessionContext, SessionValues, SettingMap } from "./session/index.js";

export type { Limits } from "./plan.js";
import type { WarningIgnore } from "./warnings/catalog.js";

export type { ComputedRow } from "../dialects/pg/computed-types.js";

/** Array and JSON writes the column value type can accept. */
type WriteOp<V> = [unknown] extends [V]
  ? JsonSet<unknown> | ArrAppend<unknown> | ArrRemove<unknown>
  :
      | (V extends readonly (infer E)[] ? ArrAppend<E> | ArrRemove<E> : never)
      | (IsJsonObject<V> extends true ? JsonSet<unknown> : never);

/**
 * `inc` on a number or bigint column.
 *
 * A `string` column is not included. `text` is a string, and so is `numeric`
 * or `bigint` when the codec keeps the decimal text. The statement still
 * accepts `inc` on a numeric database type.
 */
type IncOf<V> = [unknown] extends [V]
  ? Inc<number> | Inc<bigint>
  : [NonNullable<V>] extends [number]
    ? Inc<number>
    : [NonNullable<V>] extends [bigint]
      ? Inc<bigint>
      : never;

/** The column when it is `hidden({ filterable: true })`, otherwise `never`. */
type FilterBit<C> = C extends { "~flags": { "~filter": true } } ? C : never;

/**
 * Columns `where` and `orderBy` share.
 *
 * The row, plus `hidden({ filterable: true })`. A table with none of those
 * columns keeps {@link RowOf}. The extra keys are built only for a table that
 * opted in. The check distributes over the column union.
 */
type FilterableOf<S extends QuerySchema, K extends keyof S["~byName"]> = S["~byName"][K] extends {
  "~columns": infer C;
}
  ? FilterBit<C[keyof C]> extends never
    ? RowOf<S, K>
    : RowOf<S, K> & {
        readonly [P in keyof C as FilterBit<C[P]> extends never ? never : P]: FilterBit<
          C[P]
        > extends {
          readonly "~value": infer V;
          readonly "~flags": infer F;
        }
          ? F extends { readonly nullable: true }
            ? V | null
            : V
          : never;
      }
  : RowOf<S, K>;

/** The column when it is hidden, filterable or not, otherwise `never`. */
type HiddenBit<C> = C extends { "~flags": { readonly hidden: true } } ? C : never;

/**
 * The keys a root `select` may name, and the value each returns.
 *
 * The row, plus every hidden column: the default row leaves them out and a named `select`
 * returns them, as the runtime does. A table with no hidden column keeps {@link RowOf}.
 */
type SelectableOf<S extends QuerySchema, K extends keyof S["~byName"]> = S["~byName"][K] extends {
  "~columns": infer C;
}
  ? HiddenBit<C[keyof C]> extends never
    ? RowOf<S, K>
    : RowOf<S, K> & {
        readonly [P in keyof C as HiddenBit<C[P]> extends never ? never : P]: HiddenBit<
          C[P]
        > extends {
          readonly "~value": infer V;
          readonly "~flags": infer F;
        }
          ? F extends { readonly nullable: true }
            ? V | null
            : V
          : never;
      }
  : RowOf<S, K>;

/** Column filters plus `hidden({ filterable: true })`, and relation filters. */
type FilterFiltersOf<S extends QuerySchema, K extends keyof S["~byName"]> = FieldWhere<
  FilterableOf<S, K>
> & {
  readonly [R in RelationKeys<RelationsOf<S, K>>]?: RelFilter<S, RelationsOf<S, K>[R]> | undefined;
};

/**
 * `Shape`, plus `never` for any key `T` adds.
 *
 * Lives in a later overload's constraint, so a call an earlier overload
 * accepts does not build it. An intersection parameter would allow those keys.
 */
type ExactConstraint<T, Shape> = Shape & Record<Exclude<keyof T, keyof Shape>, never>;

/** `Fields`, plus `never` for a key `W` adds. A plain hidden column stays out. */
type ClosedWhere<W, Fields> = [ExtraKeys<NonNullable<W>, keyof Fields>] extends [never]
  ? Fields
  : Fields & Record<ExtraKeys<NonNullable<W>, keyof Fields>, never>;

/** Keys of `T` outside `Keys`. Distributes, so one `or()` branch cannot hide a key. */
type ExtraKeys<T, Keys extends PropertyKey> = T extends unknown ? Exclude<keyof T, Keys> : never;

/**
 * `unknown` when `version` is exactly `Version.any` or exactly `number`.
 *
 * A union of the two is `never`. The integer update and the claim are separate
 * targets, and a union of them still accepts that value once `wait` and
 * `limit` are present. The `update` parameter intersects this.
 */
type OneVersion<T> = T extends { readonly version: infer V }
  ? [V] extends [VersionAny]
    ? unknown
    : [V] extends [number]
      ? unknown
      : never
  : unknown;

/**
 * `T` with no `undefined` in a value. A write refuses it (OKM1129), a read drops it.
 *
 * A write `where` has to name the rows it changes, so a key that may be `undefined`
 * is a type error instead of a wider write.
 */
type Defined<T> = { readonly [P in keyof T]?: Exclude<T[P], undefined> };

/** {@link WhereOf} for a write: no value is `undefined`, in a branch of `or()` either. */
type WriteWhereOf<S extends QuerySchema, K extends keyof S["~byName"]> =
  | Defined<FiltersOf<S, K>>
  | Or<Defined<FiltersOf<S, K>>>;

/** The `where` value on a fresh call object. */
type WhereOfTarget<T> = T extends { readonly where: infer W } ? W : undefined;

/**
 * `where` for a later overload: filterable hidden columns, and no other extra key.
 *
 * An `or()` value seals each branch. A plain object seals its own keys.
 */
type FilterWhereOf<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  W,
  F = FilterFiltersOf<S, K>,
> = [NonNullable<W>] extends [Or<infer B>]
  ? [ExtraKeys<NonNullable<B>, keyof FilterFiltersOf<S, K>>] extends [never]
    ? Or<F>
    : {
        readonly value: readonly Record<
          ExtraKeys<NonNullable<B>, keyof FilterFiltersOf<S, K>>,
          never
        >[];
      }
  : ClosedWhere<W, F>;

/** {@link FilterWhereOf} for a write: no value is `undefined`. */
type WriteFilterWhereOf<S extends QuerySchema, K extends keyof S["~byName"], W> = FilterWhereOf<
  S,
  K,
  W,
  Defined<FilterFiltersOf<S, K>>
>;

/** The `orderBy` value on a fresh call object. */
type OrderOfTarget<T> = T extends { readonly orderBy: infer O } ? O : undefined;

/** A sort a dotted `orderBy` key may hold. The same set {@link OrderBy} lists. */
type PathOrder =
  | "asc"
  | "desc"
  | { readonly dir: "asc" | "desc"; readonly nulls?: "first" | "last" }
  | Relevance
  | Nearest
  | Distance
  | Similarity
  | undefined;

/** The operand a resolved path accepts in `where` or `orderBy`. */
type PathAccept<Mode extends "where" | "order", V> = Mode extends "where"
  ? WhereValue<NonNullable<V>> | undefined
  : PathOrder;

/**
 * Extra keys that are not a resolved path, or whose value does not fit that path.
 *
 * Built only after `Extra` is known to be non-`never`, so a call with no extra
 * key does not resolve paths.
 */
type PathBad<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  W,
  Extra,
  Mode extends "where" | "order",
> = Extra extends string
  ? PathSelect<S, K, Extra> extends infer Got
    ? [Got] extends [never]
      ? Extra
      : (Extra extends keyof W ? W[Extra] : never) extends PathAccept<Mode, Got>
        ? never
        : Extra
    : Extra
  : Extra;

/**
 * `true` when `W` has no key outside `Keys`, or every extra key is a dotted path.
 *
 * A success is `true`, not the field map. Intersecting the call with that map
 * would rebuild `where` on every read. An `or()` value seals each branch.
 * The path check runs only for a key the row does not have.
 */
type WhereSeal<S extends QuerySchema, K extends keyof S["~byName"], W, Keys extends PropertyKey> = [
  W,
] extends [undefined]
  ? true
  : string extends keyof NonNullable<W>
    ? true
    : [NonNullable<W>] extends [Or<infer B>]
      ? [ExtraKeys<NonNullable<B>, Keys>] extends [never]
        ? true
        : [PathBad<S, K, NonNullable<B>, ExtraKeys<NonNullable<B>, Keys>, "where">] extends [never]
          ? true
          : {
              readonly value: readonly Record<
                PathBad<S, K, NonNullable<B>, ExtraKeys<NonNullable<B>, Keys>, "where">,
                never
              >[];
            }
      : [ExtraKeys<NonNullable<W>, Keys>] extends [never]
        ? true
        : [PathBad<S, K, NonNullable<W>, ExtraKeys<NonNullable<W>, Keys>, "where">] extends [never]
          ? true
          : Record<PathBad<S, K, NonNullable<W>, ExtraKeys<NonNullable<W>, Keys>, "where">, never>;

/** `true` when `O` has no key outside `Keys`, or every extra key is a dotted path. */
type OrderSeal<S extends QuerySchema, K extends keyof S["~byName"], O, Keys extends PropertyKey> = [
  O,
] extends [undefined]
  ? true
  : string extends keyof NonNullable<O>
    ? true
    : [ExtraKeys<NonNullable<O>, Keys>] extends [never]
      ? true
      : [PathBad<S, K, NonNullable<O>, ExtraKeys<NonNullable<O>, Keys>, "order">] extends [never]
        ? true
        : Record<PathBad<S, K, NonNullable<O>, ExtraKeys<NonNullable<O>, Keys>, "order">, never>;

/** `unknown` when `Seal` passed. Otherwise `Field` carries the `never` keys. */
type SealField<Seal, Field extends PropertyKey> = [Seal] extends [true]
  ? unknown
  : { readonly [K in Field]: Seal };

/** Column and relation keys `where` may name. Filterable hidden columns join when `F` is true. */
type WhereKeys<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  F extends boolean,
> = F extends true ? keyof FilterFiltersOf<S, K> : keyof FiltersOf<S, K>;

/** Column keys `orderBy` may name. An include order stays on these. */
type ColumnOrderKeys<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  F extends boolean,
> = F extends true ? keyof FilterableOf<S, K> : keyof RowOf<S, K>;

/** Column keys `orderBy` may name. A relation name is not one of these. */
type OrderKeys<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  F extends boolean,
> = ColumnOrderKeys<S, K, F>;

/** Column keys plus relation names. Only a relation `orderBy` overload seals with this. */
type RelationOrderKeys<S extends QuerySchema, K extends keyof S["~byName"], F extends boolean> =
  | ColumnOrderKeys<S, K, F>
  | RelationKeys<RelationsOf<S, K>>;

/** `where` on this call, sealed, and skipped when the call has no `where`. */
type WhereField<S extends QuerySchema, K extends keyof S["~byName"], O, F extends boolean> =
  WhereOfTarget<O> extends infer W
    ? [W] extends [undefined]
      ? unknown
      : SealField<WhereSeal<S, K, W, WhereKeys<S, K, F>>, "where">
    : unknown;

/** `orderBy` on this call, sealed, and skipped when the call has no `orderBy`. */
type OrderField<S extends QuerySchema, K extends keyof S["~byName"], O, F extends boolean> =
  OrderOfTarget<O> extends infer B
    ? [B] extends [undefined]
      ? unknown
      : SealField<OrderSeal<S, K, B, OrderKeys<S, K, F>>, "orderBy">
    : unknown;

/** Option names an include object may carry. Nested `include` and `all` stay. */
type IncludeOpt = "all" | "include" | "limit" | "orderBy" | "select" | "where";

/** One include value: `true`, or an object whose where, order, and nested include are sealed. */
type IncludeNode<S extends QuerySchema, Rel, V, F extends boolean> = Rel extends {
  readonly morph: { readonly targets: readonly string[] };
}
  ? [V] extends [true]
    ? true
    : Record<"select" | "where" | "orderBy" | "limit", never>
  : [V] extends [true]
    ? true
    : V extends Record<string, unknown>
      ? IncludeNodeObject<S, Rel, V, F>
      : true;

type IncludeNodeObject<S extends QuerySchema, Rel, V, F extends boolean> = [
  ExtraKeys<V, IncludeOpt>,
] extends [never]
  ? Rel extends { readonly table: infer T extends string }
    ? T extends keyof S["~byName"]
      ? IncludeParts<S, T, V, F>
      : true
    : true
  : Record<ExtraKeys<V, IncludeOpt>, never>;

/** `true` when every part of one include object is in range. The first failure is kept. */
type IncludeParts<S extends QuerySchema, T extends keyof S["~byName"], V, F extends boolean> = [
  IncludeWhere<S, T, V, F>,
] extends [true]
  ? [IncludeOrder<S, T, V, F>] extends [true]
    ? [IncludeNested<S, T, V, F>] extends [true]
      ? true
      : IncludeNested<S, T, V, F>
    : IncludeOrder<S, T, V, F>
  : IncludeWhere<S, T, V, F>;

type IncludeWhere<
  S extends QuerySchema,
  T extends keyof S["~byName"],
  V,
  F extends boolean,
> = V extends { readonly where: infer W }
  ? [W] extends [undefined]
    ? true
    : WhereSeal<S, T, W, WhereKeys<S, T, F>> extends infer Seal
      ? [Seal] extends [true]
        ? true
        : { readonly where: Seal }
      : true
  : true;

type IncludeOrder<
  S extends QuerySchema,
  T extends keyof S["~byName"],
  V,
  F extends boolean,
> = V extends { readonly orderBy: infer B }
  ? [B] extends [undefined]
    ? true
    : OrderSeal<S, T, B, ColumnOrderKeys<S, T, F>> extends infer Seal
      ? [Seal] extends [true]
        ? true
        : { readonly orderBy: Seal }
      : true
  : true;

type IncludeNested<
  S extends QuerySchema,
  T extends keyof S["~byName"],
  V,
  F extends boolean,
> = V extends { readonly include: infer I }
  ? [I] extends [undefined]
    ? true
    : IncludeTree<S, T, NonNullable<I>, F> extends infer Tree
      ? [Tree] extends [true]
        ? true
        : { readonly include: Tree }
      : true
  : true;

/** `true` when every relation include is in range. A bad one keeps its `never` keys. */
type IncludeTree<S extends QuerySchema, K extends keyof S["~byName"], I, F extends boolean> = [
  I,
] extends [Record<string, unknown>]
  ? {
      readonly [R in keyof I]-?: [R] extends [keyof RelationsOf<S, K>]
        ? IncludeNode<S, RelationsOf<S, K>[R], I[R], F>
        : Record<R & string, never>;
    } extends infer M
    ? { readonly [R in keyof M]: [M[R]] extends [true] ? never : M[R] }[keyof M] extends never
      ? true
      : M
    : true
  : true;

/** Seals `include` only when the call passes one. */
type IncludeField<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  O,
  F extends boolean,
> = O extends { readonly include: infer I }
  ? [I] extends [undefined]
    ? unknown
    : IncludeTree<S, K, NonNullable<I>, F> extends infer T
      ? [T] extends [true]
        ? unknown
        : { readonly include: T }
      : unknown
  : unknown;

/**
 * Extra `where`, `orderBy`, and include keys on one read.
 *
 * Absent fields stay `unknown`, so a call that does not pass them does not
 * build the column map. `F` adds `hidden({ filterable: true })` on the later overload.
 */
type ReadSeal<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  O,
  F extends boolean,
> = WhereField<S, K, O, F> & OrderField<S, K, O, F> & IncludeField<S, K, O, F>;

/**
 * The read seal for an `orderBy` that may name a relation.
 *
 * The column seal stays on the first overloads. This one is reached only when
 * that order is not a column order, so a plain `find` does not build it.
 */
type RelationSeal<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  O,
  F extends boolean,
> = WhereField<S, K, O, F> &
  IncludeField<S, K, O, F> &
  SealField<OrderSeal<S, K, OrderOfTarget<O>, RelationOrderKeys<S, K, F>>, "orderBy">;

/** `page` option names. `search` and `lock` are not among them. */
type PageKey =
  | "where"
  | "select"
  | "orderBy"
  | "include"
  | "ignore"
  | "limit"
  | "after"
  | "route"
  | "signal"
  | "timeout";

/** `unknown` when `page` options stay inside {@link PageKey}. Otherwise the extra keys are `never`. */
type PageTop<O> = [ExtraKeys<O, PageKey>] extends [never]
  ? unknown
  : Record<ExtraKeys<O, PageKey>, never>;

/** `find` option names, including a transaction lock. */
type FindKey =
  | "distinct"
  | "ignore"
  | "include"
  | "limit"
  | "lock"
  | "offset"
  | "orderBy"
  | "route"
  | "search"
  | "select"
  | "signal"
  | "timeout"
  | "wait"
  | "where";

/** `one` option names. `limit`, `offset`, and `search` are not among them. */
type OneKey =
  | "ignore"
  | "include"
  | "lock"
  | "orderBy"
  | "route"
  | "select"
  | "signal"
  | "timeout"
  | "wait"
  | "where";

/** `count` and `exists` option names. */
type CountKey = "route" | "signal" | "timeout" | "where";

/** `unknown` when `O` stays inside `Keys`. Otherwise the extra keys are `never`. */
type Top<O, Keys extends PropertyKey> = [ExtraKeys<O, Keys>] extends [never]
  ? unknown
  : Record<ExtraKeys<O, Keys>, never>;

/** Read seals plus an unknown top-level `page` option. */
type PageSeal<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  O,
  F extends boolean,
> = PageTop<O> & ReadSeal<S, K, O, F>;

/**
 * `aggregate` `where`, sealed with filterable hidden columns.
 *
 * A call with no `where` pays the undefined check only. `orderBy` stays the
 * group, count, and select names: a hidden column is not one of them.
 */
type AggWhere<S extends QuerySchema, K extends keyof S["~byName"], O> = [WhereOfTarget<O>] extends [
  undefined,
]
  ? unknown
  : SealField<WhereSeal<S, K, WhereOfTarget<O>, WhereKeys<S, K, true>>, "where"> & {
      readonly where?: FilterFiltersOf<S, K> | Or<FilterFiltersOf<S, K>>;
    };

/** `find` options whose `where` and `orderBy` include `hidden({ filterable: true })`. */
type FindFilterOptions<S extends QuerySchema, K extends keyof S["~byName"], L> = Omit<
  FindOptions<S, K>,
  "where" | "orderBy" | "search" | "include"
> &
  L & {
    readonly where?: FilterFiltersOf<S, K> | Or<FilterFiltersOf<S, K>>;
    readonly orderBy?: OrderBy<FilterableOf<S, K>>;
    readonly search?: TextSearch<FilterableOf<S, K>>;
    readonly include?: IncludeBody<S, K, true>;
  };

/** `one` and `page` options with the same filterable key set. */
type ReadFilterOptions<S extends QuerySchema, K extends keyof S["~byName"]> = Omit<
  ReadOptions<S, K>,
  "where" | "orderBy" | "include"
> & {
  readonly where?: FilterFiltersOf<S, K> | Or<FilterFiltersOf<S, K>>;
  readonly orderBy?: OrderBy<FilterableOf<S, K>>;
  readonly include?: IncludeBody<S, K, true>;
};

/** `count` options with the same filterable key set. */
type CountFilterOptions<S extends QuerySchema, K extends keyof S["~byName"]> = CallOptions & {
  readonly where?: FilterFiltersOf<S, K> | Or<FilterFiltersOf<S, K>>;
  readonly search?: TextSearch<FilterableOf<S, K>>;
  /** `true` counts distinct rows. A list counts distinct values of those fields. */
  readonly distinct?: true | readonly (keyof RowOf<S, K> & string)[];
};

/** `count` options whose `where` has no key outside the filterable set. */
type CountFilterTarget<S extends QuerySchema, K extends keyof S["~byName"], W> = Omit<
  CountFilterOptions<S, K>,
  "where"
> & {
  readonly where?: FilterWhereOf<S, K, W>;
};

/** `exists` options whose `where` has no key outside the filterable set. */
type ExistsFilterTarget<S extends QuerySchema, K extends keyof S["~byName"], W> = CallOptions & {
  readonly where?: FilterWhereOf<S, K, W>;
};

/** The `set` value on a fresh update. */
type SetOfTarget<T> = T extends { readonly set: infer S } ? S : undefined;

/** Extra `set` keys that are not a composite field, or whose value does not fit that field. */
type SetBad<S extends QuerySchema, K extends keyof S["~byName"], Set, Extra> = Extra extends string
  ? PathAssign<S, K, Extra> extends infer V
    ? [V] extends [never]
      ? Extra
      : (Extra extends keyof Set ? Set[Extra] : never) extends V | undefined
        ? never
        : Extra
    : Extra
  : Extra;

/**
 * `set` for a later `update` overload.
 *
 * No extra key keeps {@link UpdateSet} and does not resolve paths. A composite
 * field key is accepted. A to-one path is not.
 */
type SetCheck<S extends QuerySchema, K extends keyof S["~byName"], Set> = [Set] extends [undefined]
  ? UpdateSet<S, K>
  : [ExtraKeys<NonNullable<Set>, keyof UpdateSet<S, K>>] extends [never]
    ? UpdateSet<S, K>
    : [SetBad<S, K, NonNullable<Set>, ExtraKeys<NonNullable<Set>, keyof UpdateSet<S, K>>>] extends [
          never,
        ]
      ? UpdateSet<S, K> & {
          readonly [E in ExtraKeys<NonNullable<Set>, keyof UpdateSet<S, K>> & string]?: PathAssign<
            S,
            K,
            E
          >;
        }
      : UpdateSet<S, K> &
          Record<
            SetBad<S, K, NonNullable<Set>, ExtraKeys<NonNullable<Set>, keyof UpdateSet<S, K>>>,
            never
          >;

/** `where` for a later `update` overload. A dotted path is checked only when a key is extra. */
type PathUpdateWhere<S extends QuerySchema, K extends keyof S["~byName"], W> = [W] extends [
  undefined,
]
  ? Defined<FilterFiltersOf<S, K>> | Or<Defined<FilterFiltersOf<S, K>>>
  : [NonNullable<W>] extends [Or<infer B>]
    ? [ExtraKeys<NonNullable<B>, keyof FilterFiltersOf<S, K>>] extends [never]
      ? Or<Defined<FilterFiltersOf<S, K>>>
      : [
            PathBad<
              S,
              K,
              NonNullable<B>,
              ExtraKeys<NonNullable<B>, keyof FilterFiltersOf<S, K>>,
              "where"
            >,
          ] extends [never]
        ? Or<Defined<FilterFiltersOf<S, K>>>
        : {
            readonly value: readonly Record<
              PathBad<
                S,
                K,
                NonNullable<B>,
                ExtraKeys<NonNullable<B>, keyof FilterFiltersOf<S, K>>,
                "where"
              >,
              never
            >[];
          }
    : [ExtraKeys<NonNullable<W>, keyof FilterFiltersOf<S, K>>] extends [never]
      ? Defined<FilterFiltersOf<S, K>>
      : [
            PathBad<
              S,
              K,
              NonNullable<W>,
              ExtraKeys<NonNullable<W>, keyof FilterFiltersOf<S, K>>,
              "where"
            >,
          ] extends [never]
        ? Defined<FilterFiltersOf<S, K>> & {
            readonly [
              E in ExtraKeys<NonNullable<W>, keyof FilterFiltersOf<S, K>> & string
            ]?: WhereValue<NonNullable<PathSelect<S, K, E>>>;
          }
        : Defined<FilterFiltersOf<S, K>> &
            Record<
              PathBad<
                S,
                K,
                NonNullable<W>,
                ExtraKeys<NonNullable<W>, keyof FilterFiltersOf<S, K>>,
                "where"
              >,
              never
            >;

/** One `update` object whose `where` and `set` have no key outside the accepted set. */
type UpdateFilterTarget<S extends QuerySchema, K extends keyof S["~byName"], W, Set> = Omit<
  Extract<UpdateArg<S, K>, { readonly set: unknown }>,
  "where" | "set"
> & {
  readonly where?: PathUpdateWhere<S, K, W>;
  readonly set: SetCheck<S, K, Set>;
};

/**
 * One `delete` object whose `where` includes `hidden({ filterable: true })`.
 *
 * `limit` caps the delete at that many matching rows, in any order.
 */
type DeleteFilterTarget<S extends QuerySchema, K extends keyof S["~byName"], W> = {
  readonly where?: WriteFilterWhereOf<S, K, W>;
  readonly limit?: number;
};

/** `delete` target. `limit` keeps at most that many matching rows, with no order. */
type DeleteTarget<S extends QuerySchema, K extends keyof S["~byName"]> = {
  readonly where?: Untagged<Defined<FiltersOf<S, K>>>;
  readonly limit?: number;
};

/**
 * `orderBy`. `asc` is nulls last and `desc` is nulls first unless `nulls` is set.
 *
 * A `hidden({ filterable: true })` column is a key, the same set `where` uses.
 * A plain `.hidden()` column is not. The row stays the select list.
 * `page` refuses `relevance()`, `nearest()`, `distance()`, and `similarity()` (OKM1120).
 * The keyset cursor has no rank or score to encode.
 */
type OrderBy<Row> = {
  readonly [K in keyof Row]?:
    | "asc"
    | "desc"
    | { readonly dir: "asc" | "desc"; readonly nulls?: "first" | "last" }
    | Relevance
    | Nearest
    | Distance
    | Similarity
    | undefined;
};

/**
 * Text to look for.
 *
 * A string is enough when the table has one column built for search. `in`
 * names the column when it has more than one.
 */
type TextSearch<Row> =
  | string
  | {
      /** Text to look for. */
      readonly for: string;
      /** Column to search. Required when the table has more than one. */
      readonly in?: keyof Row & string;
      /** How to match. Omitted means `natural`. */
      readonly match?: SearchMatch;
      /** A language such as `english`, or a `searchLanguage()` value. Omitted uses the database default. */
      readonly language?: string | TextSearchLanguage;
    };

type Related<S extends QuerySchema, T extends keyof S["~byName"], Opt> = Opt extends {
  readonly select: infer Sel;
}
  ? Selected<RowOf<S, T>, Sel>
  : RowOf<S, T>;

/** True when `connect({ limits })` set `Key`: the call may then state no limit. */
type Defaults<S, Key extends keyof Limits> = S extends {
  readonly "~limits": { readonly [P in Key]: number };
}
  ? true
  : false;

/**
 * No argument when `connect({ limits })` set `Key`.
 *
 * Without that key the call still needs its options, so a client that set
 * nothing keeps today's error.
 */
type BareArgs<S, Key extends keyof Limits> = Defaults<S, Key> extends true ? [] : [never];

/** Fields a to-many include may name besides `limit` and `all`. */
type IncludeFields<S extends QuerySchema, T extends keyof S["~byName"], F extends boolean> = {
  readonly select?: readonly (keyof RowOf<S, T> & string)[];
  readonly where?: FieldWhere<F extends true ? FilterableOf<S, T> : RowOf<S, T>>;
  readonly orderBy?: OrderBy<F extends true ? FilterableOf<S, T> : RowOf<S, T>>;
};

/** `limit` of a to-many include: required, or optional when `limits.include` is set. */
type IncludeLimit<S> =
  Defaults<S, "include"> extends true ? { readonly limit?: number } : { readonly limit: number };

/**
 * One include. To-many needs `limit`, unless `limits.include` is set. A morph include is `true`.
 *
 * `F` adds `hidden({ filterable: true })` to `where` and `orderBy`. The public
 * alias keeps the row, so a table that never opted in does not build that map.
 */
type IncludeBody<S extends QuerySchema, K extends keyof S["~byName"], F extends boolean> = {
  readonly [R in RelationKeys<RelationsOf<S, K>>]?: RelationsOf<S, K>[R] extends {
    readonly morph: { readonly targets: readonly string[] };
  }
    ? true
    : RelationsOf<S, K>[R] extends {
          readonly kind: "many";
          readonly table: infer T extends string;
        }
      ? T extends keyof S["~byName"]
        ?
            | (Defaults<S, "include"> extends true ? true : never)
            | (IncludeLimit<S> & IncludeFields<S, T, F>)
            | ({
                readonly all: string;
                readonly limit?: number;
              } & IncludeFields<S, T, F>)
        : never
      : RelationsOf<S, K>[R] extends {
            readonly kind: "one";
            readonly table: infer T extends string;
          }
        ? T extends keyof S["~byName"]
          ?
              | true
              | {
                  readonly select?: readonly (keyof RowOf<S, T> & string)[];
                  readonly where?: FieldWhere<F extends true ? FilterableOf<S, T> : RowOf<S, T>>;
                  readonly orderBy?: OrderBy<F extends true ? FilterableOf<S, T> : RowOf<S, T>>;
                }
          : never
        : never;
};

/** One include. To-many needs `limit`, unless `limits.include` is set. A morph include is `true`. */
type IncludeOf<S extends QuerySchema, K extends keyof S["~byName"]> = IncludeBody<S, K, false>;

/**
 * Rows a morph include can return.
 *
 * Each target's row, plus the type field set to that table name, or null when
 * the target row is missing.
 */
/** Flattens an intersection so a morph arm is one object type. */
type Flat<T> = { readonly [K in keyof T]: T[K] };

/** One arm of a morph union. Distributes over the closed target list. */
type MorphArm<
  S extends QuerySchema,
  T extends string,
  Field extends string,
> = T extends keyof S["~byName"] ? Flat<RowOf<S, T> & { readonly [P in Field]: T }> : never;

type MorphUnion<
  S extends QuerySchema,
  Targets extends readonly string[],
  Field extends string,
> = MorphArm<S, Targets[number], Field> | null;

/** Columns kept by `select`. The full row when `select` is omitted. */
type Selected<Row, Sel, Base = Row> = [Sel] extends [readonly (infer P)[]]
  ? [P] extends [keyof Row]
    ? { readonly [K in P & keyof Row]: Row[K] }
    : boolean extends HasWindow<P>
      ? Pick<Row, Extract<P, keyof Row>> & WindowFields<Row, P>
      : [P] extends [Window<string, string | number>]
        ? WindowFields<Row, P>
        : Base
  : Base;

/** `true` when a select entry is a window. A mix of fields and windows is `boolean`. */
type HasWindow<P> = P extends Window<string, string | number> ? true : false;

/** Result keys a window helper adds. A field name contributes nothing. */
type WindowFields<Row, P> = Intersect<
  P extends Window<infer A, infer V>
    ? {
        readonly [K in A]: V extends keyof Row
          ? NonNullable<Row[V]> | null
          : V extends number
            ? number
            : string;
      }
    : {}
>;

type IncludeRows<S extends QuerySchema, K extends keyof S["~byName"], Inc> = [Inc] extends [
  Record<string, unknown>,
]
  ? {
      readonly [R in keyof Inc & keyof RelationsOf<S, K>]: RelationsOf<S, K>[R] extends {
        readonly morph: {
          readonly targets: infer Targets extends readonly string[];
          readonly typeField: infer Field extends string;
        };
      }
        ? MorphUnion<S, Targets, Field>
        : RelationsOf<S, K>[R] extends {
              readonly kind: "many";
              readonly table: infer T extends keyof S["~byName"];
            }
          ? readonly Related<S, T, Inc[R]>[]
          : RelationsOf<S, K>[R] extends {
                readonly kind: "one";
                readonly table: infer T extends keyof S["~byName"];
              }
            ? Related<S, T, Inc[R]> | null
            : never;
    }
  : unknown;

/**
 * Rewrites a row so an editor shows the fields.
 *
 * A key-remapped alias such as `RowFrom` stays collapsed in hover and prints
 * the column builders. This mapped type is what quickinfo expands.
 */
type Show<T> = { [K in keyof T]: T[K] } & {};

/** Find or one row, plus includes. */
type ResultRow<S extends QuerySchema, K extends keyof S["~byName"], O> = Show<
  Selected<
    O extends { readonly select: readonly unknown[] } ? SelectableOf<S, K> : RowOf<S, K>,
    O extends { readonly select: infer Sel } ? Sel : undefined,
    RowOf<S, K>
  > &
    IncludeRows<S, K, O extends { readonly include: infer Inc } ? Inc : undefined>
>;

/** One `select` entry: a column, a window, or a dotted path. */
type SelectPiece<S extends QuerySchema, K extends keyof S["~byName"], P> =
  P extends Window<string, string | number>
    ? WindowFields<RowOf<S, K>, P>
    : P extends keyof RowOf<S, K>
      ? { readonly [X in P & keyof RowOf<S, K> & string]: RowOf<S, K>[X] }
      : P extends string
        ? PathSelect<S, K, P> extends infer V
          ? [V] extends [never]
            ? {}
            : { readonly [X in P]: V }
          : {}
        : {};

/** `select` entries that are not a column, a window, or a resolved path. */
type SelectBad<S extends QuerySchema, K extends keyof S["~byName"], P> =
  P extends Window<string, string | number>
    ? never
    : P extends keyof RowOf<S, K>
      ? never
      : P extends string
        ? [PathSelect<S, K, P>] extends [never]
          ? P
          : never
        : P;

/** Fails the call when `select` names a path that does not resolve. Absent `select` is fine. */
type SelectField<S extends QuerySchema, K extends keyof S["~byName"], O> = O extends {
  readonly select: infer Sel;
}
  ? Sel extends readonly (infer P)[]
    ? [SelectBad<S, K, P>] extends [never]
      ? unknown
      : { readonly select: never }
    : { readonly select: never }
  : unknown;

/**
 * A read whose `select` may name a dotted path.
 *
 * A later overload. A call an earlier overload accepts does not build it.
 */
type PathFind<S extends QuerySchema, K extends keyof S["~byName"], L> = Omit<
  FindOptions<S, K>,
  "select" | "where" | "orderBy"
> &
  L & {
    readonly select?: readonly (string | Window<string, string | number>)[];
    readonly where?: object;
    readonly orderBy?: object;
  };

/** `one` options with the same widened path keys. */
type PathOne<S extends QuerySchema, K extends keyof S["~byName"]> = Omit<
  ReadOptions<S, K>,
  "select" | "where" | "orderBy"
> & {
  readonly select?: readonly (string | Window<string, string | number>)[];
  readonly where?: object;
  readonly orderBy?: object;
};

/** `true` when `T` carries a dotted key or a dotted list entry. Otherwise `never`. */
type DotIn<T> = [T] extends [undefined]
  ? never
  : T extends readonly (infer P)[]
    ? [Extract<P, `${string}.${string}`>] extends [never]
      ? never
      : unknown
    : [Extract<keyof T, `${string}.${string}`>] extends [never]
      ? never
      : unknown;

/** A call that names a dotted path in `where`, `orderBy`, or `select`. */
type SomeDot<O> = [DotIn<O extends { readonly where: infer W } ? W : undefined>] extends [never]
  ? [DotIn<O extends { readonly orderBy: infer B } ? B : undefined>] extends [never]
    ? DotIn<O extends { readonly select: infer Sel } ? Sel : undefined>
    : unknown
  : unknown;

/** Known `where` keys keep their operand types. Dotted keys are checked by {@link WhereSeal}. */
type KnownWhere<S extends QuerySchema, K extends keyof S["~byName"], O> = O extends {
  readonly where: infer W;
}
  ? [W] extends [undefined]
    ? unknown
    : {
        readonly where: {
          readonly [P in keyof W & keyof FiltersOf<S, K>]?: FiltersOf<S, K>[P];
        };
      }
  : unknown;

/** One object-select entry: keep the column, or project a score or a snippet. */
type SelectValue = true | Distance | Similarity | Headline;

/**
 * `find` options whose `select` is an object of columns and values.
 *
 * Later than the list overloads, so `select: ["id"]` does not build this row.
 * `where` and `orderBy` include `hidden({ filterable: true })`, the same set
 * the later list overload uses, so a generated tsvector can be the `matches`
 * filter next to a snippet.
 */
type ValueFind<S extends QuerySchema, K extends keyof S["~byName"], L> = Omit<
  FindOptions<S, K>,
  "select" | "where" | "orderBy" | "search" | "include"
> &
  L & {
    readonly select: { readonly [key: string]: SelectValue | undefined };
    readonly where?: FilterFiltersOf<S, K> | Or<FilterFiltersOf<S, K>>;
    readonly orderBy?: OrderBy<FilterableOf<S, K>>;
    readonly search?: TextSearch<FilterableOf<S, K>>;
    readonly include?: IncludeBody<S, K, true>;
  };

/** `one` options with the same object `select` and the same filterable key set. */
type ValueOne<S extends QuerySchema, K extends keyof S["~byName"]> = Omit<
  ReadOptions<S, K>,
  "select" | "where" | "orderBy" | "include"
> & {
  readonly select: { readonly [key: string]: SelectValue | undefined };
  readonly where?: FilterFiltersOf<S, K> | Or<FilterFiltersOf<S, K>>;
  readonly orderBy?: OrderBy<FilterableOf<S, K>>;
  readonly include?: IncludeBody<S, K, true>;
};

/** Select keys that are not a column kept with `true`, or a score or a snippet. */
type SelectValueBad<S extends QuerySchema, K extends keyof S["~byName"], Sel> = {
  [P in keyof Sel]-?: Sel[P] extends undefined
    ? never
    : Sel[P] extends true
      ? P extends keyof RowOf<S, K>
        ? never
        : P
      : Sel[P] extends Distance | Similarity | Headline
        ? never
        : P;
}[keyof Sel];

/**
 * Fails the call when an object `select` keeps a missing column or holds another value.
 *
 * A list `select` is `never` here, so this check stays on the object overload.
 */
type SelectValueField<S extends QuerySchema, K extends keyof S["~byName"], O> = O extends {
  readonly select: infer Sel;
}
  ? [Sel] extends [readonly unknown[]]
    ? { readonly select: never }
    : [SelectValueBad<S, K, Sel>] extends [never]
      ? unknown
      : { readonly select: never }
  : { readonly select: never };

/** A row projected by an object `select`. A score is a number. A snippet is text. */
type ValueRow<S extends QuerySchema, K extends keyof S["~byName"], O> = Show<
  O extends { readonly select: infer Sel }
    ? {
        readonly [P in keyof Sel]: Sel[P] extends true
          ? P extends keyof RowOf<S, K>
            ? RowOf<S, K>[P]
            : never
          : Sel[P] extends Distance | Similarity
            ? number | null
            : Sel[P] extends Headline
              ? string | null
              : never;
      }
    : never
>;

/** A row when `select` names a dotted path. Omitted `select` stays the full row. */
type PathRow<S extends QuerySchema, K extends keyof S["~byName"], O> = Show<
  (O extends { readonly select: infer Sel }
    ? Sel extends readonly (infer P)[]
      ? Intersect<SelectPiece<S, K, P>>
      : RowOf<S, K>
    : RowOf<S, K>) &
    IncludeRows<S, K, O extends { readonly include: infer Inc } ? Inc : undefined>
>;

/** `groupBy` entries that are not a column, a bucket, or a resolved path. */
type GroupBad<S extends QuerySchema, K extends keyof S["~byName"], P> =
  P extends Bucket<string, string, string>
    ? never
    : P extends keyof RowOf<S, K>
      ? never
      : P extends string
        ? [PathSelect<S, K, P>] extends [never]
          ? P
          : never
        : P;

/** One group key a dotted path adds. A column or a bucket adds nothing here. */
type GroupPiece<S extends QuerySchema, K extends keyof S["~byName"], P> = P extends string
  ? P extends keyof RowOf<S, K>
    ? {}
    : PathSelect<S, K, P> extends infer V
      ? [V] extends [never]
        ? {}
        : { readonly [X in P]: V }
      : {}
  : {};

/** Fails the call when `groupBy` names a path that does not resolve. */
type GroupField<S extends QuerySchema, K extends keyof S["~byName"], O> = O extends {
  readonly groupBy: infer G;
}
  ? G extends readonly (infer P)[]
    ? [GroupBad<S, K, P>] extends [never]
      ? unknown
      : { readonly groupBy: never }
    : { readonly groupBy: never }
  : unknown;

/** `aggregate` options whose `groupBy` may name a dotted path. */
type PathAggregate<S extends QuerySchema, K extends keyof S["~byName"]> = Omit<
  AggregateOptions<S, K>,
  "groupBy" | "orderBy"
> & {
  readonly groupBy?: readonly (string | Bucket<string, string, string>)[];
  readonly orderBy?: {
    readonly [key: string]:
      | "asc"
      | "desc"
      | { readonly dir: "asc" | "desc"; readonly nulls?: "first" | "last" }
      | Relevance
      | Nearest
      | Distance
      | Similarity
      | undefined;
  };
};

/** Group keys a dotted `groupBy` adds beside {@link AggregateRow}. */
type PathGroups<S extends QuerySchema, K extends keyof S["~byName"], O> = O extends {
  readonly groupBy: infer G;
}
  ? G extends readonly (infer P)[]
    ? Intersect<GroupPiece<S, K, P>>
    : unknown
  : unknown;

/** `computed`: result name to a callback of the row, or `true` for a name `schema({ computed })` declared. */
type ComputedOption<S extends QuerySchema, K extends keyof S["~byName"]> = {
  readonly computed: {
    readonly [name: string]: ((row: ComputedRow<S, K>) => Computation<unknown> | Fragment) | true;
  };
};

/** What a callback's result reads as. A bare fragment is a number, or `null` when it divides by nothing. */
type ComputedValue<R> = R extends Computation<infer T> ? T : number | null;

/** What the declared callback `N` of table `K` reads as. */
type DeclaredValue<S, K, N> = S extends { readonly "~computed": infer D }
  ? K extends keyof D
    ? N extends keyof D[K]
      ? D[K][N] extends (row: never) => infer R
        ? ComputedValue<R>
        : never
      : never
    : never
  : never;

/** The values `computed` adds to a row. */
type ComputedCols<S, K, O> = O extends { readonly computed: infer C }
  ? {
      readonly [N in keyof C]: C[N] extends (row: never) => infer R
        ? ComputedValue<R>
        : DeclaredValue<S, K, N>;
    }
  : unknown;

/** A row with the values `computed` adds. */
type ComputedResult<S extends QuerySchema, K extends keyof S["~byName"], O> = Show<
  ResultRow<S, K, O> & ComputedCols<S, K, O>
>;

/** `where` and `orderBy` of a call with `computed`. Their keys are sealed by {@link ComputedSeal}. */
type ComputedFilter = { readonly where?: object; readonly orderBy?: object };

/** `find` options with `computed`. */
type ComputedFind<S extends QuerySchema, K extends keyof S["~byName"], L> = Omit<
  FindOptions<S, K>,
  "where" | "orderBy"
> &
  L &
  ComputedOption<S, K> &
  ComputedFilter;

/** `one` options with `computed`. */
type ComputedOne<S extends QuerySchema, K extends keyof S["~byName"]> = Omit<
  ReadOptions<S, K>,
  "where" | "orderBy"
> &
  ComputedOption<S, K> &
  ComputedFilter;

/** `page` options with `computed`. The order stays on fields: a cursor holds no computed value. */
type ComputedPage<S extends QuerySchema, K extends keyof S["~byName"]> = Omit<
  PageOptions<S, K>,
  "where"
> &
  ComputedOption<S, K> & { readonly where?: object };

/** `count` and `exists` options with `computed`. */
type ComputedCount<S extends QuerySchema, K extends keyof S["~byName"]> = CallOptions &
  ComputedOption<S, K> & { readonly where?: object };

/**
 * Seals `where` and `orderBy` on a call with `computed`: this table's fields, and the computed names.
 *
 * Each computed name takes the filters its value type takes.
 */
type ComputedSeal<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  O,
  Ordered extends boolean = true,
> = ComputedWhereField<S, K, O> &
  (Ordered extends true ? ComputedOrderField<S, K, O> : OrderField<S, K, O, false>) &
  IncludeField<S, K, O, false>;

type ComputedWhereField<S extends QuerySchema, K extends keyof S["~byName"], O> =
  WhereOfTarget<O> extends infer W
    ? [W] extends [undefined]
      ? unknown
      : SealField<
          WhereSeal<S, K, W, WhereKeys<S, K, false> | keyof ComputedCols<S, K, O>>,
          "where"
        > & {
          readonly where?: WhereOf<S, K> & FieldWhere<ComputedCols<S, K, O>>;
        }
    : unknown;

type ComputedOrderField<S extends QuerySchema, K extends keyof S["~byName"], O> =
  OrderOfTarget<O> extends infer B
    ? [B] extends [undefined]
      ? unknown
      : SealField<
          OrderSeal<S, K, B, OrderKeys<S, K, false> | keyof ComputedCols<S, K, O>>,
          "orderBy"
        > & {
          readonly orderBy?: OrderBy<RowOf<S, K> & ComputedCols<S, K, O>>;
        }
    : unknown;

/** Per-call cancellation and deadline (spec §15). */
export type CallOptions = {
  /** Aborts the call. The statement is cancelled where the driver can, and the call fails as `cancelled`. */
  readonly signal?: AbortSignal;
  /** A {@link Duration}. The call fails as `timeout` when it runs longer. */
  readonly timeout?: Duration;
  /**
   * Forces this read onto the primary or a replica.
   *
   * Absent, a topology client chooses. A single endpoint serves either value.
   */
  readonly route?: "primary" | "replica";
};

/** One warning ignore, or a list of them. `reason` is required on each. */
type CallIgnore = WarningIgnore | readonly WarningIgnore[];

/** Options shared by reads. */
type ReadOptions<S extends QuerySchema, K extends keyof S["~byName"]> = CallOptions & {
  readonly where?: WhereOf<S, K>;
  /** Field names, or a window helper (`rowNumber`, `rank`, `denseRank`, `runningTotal`). */
  readonly select?: readonly (
    | (keyof SelectableOf<S, K> & string)
    | Window<string, string | number>
  )[];
  readonly orderBy?: OrderBy<RowOf<S, K>>;
  readonly include?: IncludeOf<S, K>;
  /** Suppress a warning rule. Absent when every firing rule should report. */
  readonly ignore?: CallIgnore;
  /** Aggregates of a `many` relation, in the same statement. */
  readonly computed?: ComputedOption<S, K>["computed"];
};

/**
 * Row locks on `find`. They exist inside `tx()` only (OKM1830 outside one).
 *
 * `lock` is {@link LockMode}: `Lock.update` or `Lock.share`. `wait` is
 * {@link WaitMode}: `Wait.nowait` fails at once (kind `lock_timeout`) and
 * `Wait.skip` leaves that row out. A write claims rows with `wait` only.
 */
type LockOptions = {
  readonly lock?: LockMode;
  readonly wait?: WaitMode;
};

/** `find` options. `limit` is required unless the caller uses `.all(reason)`. */
type FindOptions<S extends QuerySchema, K extends keyof S["~byName"]> = ReadOptions<S, K> & {
  readonly limit?: number;
  /** Rows to skip. An integer from 0 up. */
  readonly offset?: number;
  /** Text to look for. The closest matches come first unless `orderBy` is set. */
  readonly search?: TextSearch<RowOf<S, K>>;
  /**
   * `true` keeps one row per different combination of the selected fields and needs `select`.
   * A list keeps the first row of each key. `orderBy` must start with those keys.
   * Not with `include` or `search`.
   */
  readonly distinct?: true | readonly (keyof RowOf<S, K> & string)[];
};

/**
 * Options for `descendants` and `ancestors`.
 *
 * `depth` is how many steps from the starting row. Omit it to walk the whole
 * tree. `self` includes that row. `relation` names which self-relation when
 * the table has more than one.
 */
type TreeOptions<S extends QuerySchema, K extends keyof S["~byName"]> = CallOptions & {
  readonly where?: WhereOf<S, K>;
  readonly select?: readonly (keyof SelectableOf<S, K> & string)[];
  readonly orderBy?: OrderBy<RowOf<S, K>>;
  /**
   * How many rows come back, after the walk's order. Required unless the
   * client set `limits.find` or the caller uses `.all(reason)`. `depth` is
   * steps, not rows.
   */
  readonly limit?: number;
  /** Suppress a warning rule. Absent when every firing rule should report. */
  readonly ignore?: CallIgnore;
  readonly depth?: number;
  /** Include the starting row. Omitted leaves it out. */
  readonly self?: boolean;
  /** Which self-relation. Required when the table has more than one. */
  readonly relation?: string;
};

/** Links `sync` added and removed. Values are the related row's primary key. */
type SyncResult = {
  readonly added: readonly unknown[];
  readonly removed: readonly unknown[];
};

/** Options for `sync`. The changed-link count is `.expect(n)` on the handle. */
type SyncOptions = CallOptions;

/** A to-many relation name on one table, including `manyThrough`. */
type ToManyName<S extends QuerySchema, K extends keyof S["~byName"]> = {
  [R in RelationKeys<RelationsOf<S, K>>]: RelationsOf<S, K>[R] extends { readonly kind: "many" }
    ? R
    : never;
}[RelationKeys<RelationsOf<S, K>>];

/** The handle `sync` returns. */
type SyncHandle = Promise<SyncResult> & {
  /** The statement, before it runs. */
  sql(): Promise<{
    readonly statements: readonly {
      readonly text: string;
      readonly params?: readonly (string | null)[];
    }[];
  }>;
  /** Throws `not_found` when the number of added and removed links is not `count`. */
  expect(count: number): SyncHandle;
};

/** A query handle. Await it, or inspect it before it runs. */
type Query<T> = Promise<T> & {
  /** Logical intent, rules, plan, SQL, parameters, and the routing decision. */
  inspect(): Inspection | Promise<Inspection>;
  /** Statement text and parameters. */
  sql():
    | { readonly text: string; readonly params: readonly (string | null)[] }
    | Promise<{ readonly text: string; readonly params: readonly (string | null)[] }>;
};

/** The handle `find` returns. `.all(reason)` reads without a limit. */
type FindRead<T> = Query<T> & {
  /** Allows `find` without `limit`. The reason is recorded on the plan. */
  all(reason: string): FindRead<T>;
  /**
   * Yields rows in keyset batches on every driver.
   *
   * `size` is how many rows one query fetches. The default is 1000.
   * `limit` on the find is the total, and `offset` skips that many rows first.
   * A table with no primary key is OKM1120.
   */
  stream(options?: {
    readonly size?: number;
  }): AsyncIterable<T extends readonly (infer R)[] ? R : T>;
};

/** The handle `one` returns. `.required()` turns a missing row into `not_found`. */
type OneRead<T> = Query<T> & {
  /** Turns a null `one()` into `not_found`. */
  required(): OneRead<NonNullable<T>>;
};

/** One page: the rows, and the cursor for the next page. `next` is `null` on the last page. */
export type Page<Row> = {
  readonly items: readonly Row[];
  readonly next: string | null;
};

/**
 * `page` options. `after` is the `next` of the page before.
 *
 * `page` refuses a window helper and `relevance()` when the call runs (OKM1120).
 * The keyset cursor has no window value or rank to encode.
 */
type PageOptions<S extends QuerySchema, K extends keyof S["~byName"]> = ReadOptions<S, K> & {
  /** Rows in the page. At least 1. */
  readonly limit: number;
  /** The `next` of the previous page, made for the same `orderBy`. */
  readonly after?: string | null;
};

/**
 * `O`, or `never` when `orderBy` holds `relevance()`, `nearest()`, `distance()`, or `similarity()`.
 *
 * One check on the call's values. It does not rebuild `orderBy` for every column.
 */
type NoRank<O> = [O] extends [{ readonly orderBy?: infer B }]
  ? [B] extends [undefined]
    ? O
    : [Relevance] extends [NonNullable<B>[keyof NonNullable<B>]]
      ? never
      : [Nearest] extends [NonNullable<B>[keyof NonNullable<B>]]
        ? never
        : [Distance] extends [NonNullable<B>[keyof NonNullable<B>]]
          ? never
          : [Similarity] extends [NonNullable<B>[keyof NonNullable<B>]]
            ? never
            : O
  : O;

/** One `orderBy` value. `asc` is nulls last and `desc` is nulls first unless `nulls` is set. */
type SortDir = "asc" | "desc" | { readonly dir: "asc" | "desc"; readonly nulls?: "first" | "last" };

/** The related row `orderBy` may name. Filterable hidden columns join when `F` is true. */
type RelatedOrderRow<
  S extends QuerySchema,
  T extends string,
  F extends boolean,
> = T extends keyof S["~byName"] ? (F extends true ? FilterableOf<S, T> : RowOf<S, T>) : never;

/**
 * One hop of `orderBy` on a relation.
 *
 * A to-one names columns. A to-many names `count`. A morph names nothing.
 */
type RelationSort<S extends QuerySchema, Rel, F extends boolean> = Rel extends {
  readonly morph: unknown;
}
  ? never
  : Rel extends { readonly kind: "many"; readonly resolve: unknown }
    ? Rel extends { readonly through: unknown }
      ? { readonly count?: SortDir }
      : never
    : Rel extends { readonly kind: "many" }
      ? { readonly count?: SortDir }
      : Rel extends { readonly kind: "one"; readonly table: infer T extends string }
        ? {
            readonly [
              C in keyof RelatedOrderRow<S, T, F> as C extends "count" ? never : C
            ]?: SortDir;
          }
        : never;

/**
 * `orderBy` for `find`, `one`, `page`, and `stream`.
 *
 * A column of this table is the same set as {@link OrderBy}. A relation is one
 * hop: `{ project: { name: "asc" } }` or `{ tasks: { count: "desc" } }`.
 * `F` adds `hidden({ filterable: true })` on this table and on a to-one target.
 */
type OrderByOf<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  F extends boolean = false,
> = OrderBy<F extends true ? FilterableOf<S, K> : RowOf<S, K>> & {
  readonly [R in RelationKeys<RelationsOf<S, K>>]?: RelationSort<S, RelationsOf<S, K>[R], F>;
};

/** `find` options whose `orderBy` may name a relation. */
type RelationFind<S extends QuerySchema, K extends keyof S["~byName"], F extends boolean, L> = Omit<
  F extends true ? FindFilterOptions<S, K, L> : FindOptions<S, K> & L,
  "orderBy"
> & {
  readonly orderBy?: OrderByOf<S, K, F>;
};

/** `one` options whose `orderBy` may name a relation. */
type RelationOne<S extends QuerySchema, K extends keyof S["~byName"], F extends boolean> = Omit<
  F extends true ? ReadFilterOptions<S, K> : ReadOptions<S, K>,
  "orderBy"
> & {
  readonly orderBy?: OrderByOf<S, K, F>;
};

/** `page` options whose `orderBy` may name a relation. */
type RelationPage<S extends QuerySchema, K extends keyof S["~byName"], F extends boolean> = Omit<
  F extends true
    ? Omit<PageOptions<S, K>, "where" | "orderBy" | "include"> & ReadFilterOptions<S, K>
    : PageOptions<S, K>,
  "orderBy"
> & { readonly orderBy?: OrderByOf<S, K, F> };

/** `page` without `limit`, when `limits.page` is set, and `orderBy` may name a relation. */
type RelationDefaultPage<S extends QuerySchema, K extends keyof S["~byName"], F extends boolean> =
  Defaults<S, "page"> extends true
    ? Omit<RelationPage<S, K, F>, "limit"> & { readonly limit?: number }
    : never;

/**
 * One `select` entry of `aggregate`: a single function and its field.
 *
 * `distinct` belongs on a count that names one field. `true` counts different
 * values of that field. `false` counts the field. It is not on `count: true`.
 */
type AggregateCall<Field extends string, Numeric extends string> =
  | { readonly count: true; readonly distinct?: never }
  | { readonly count: Field; readonly distinct?: boolean }
  | { readonly sum: Numeric; readonly distinct?: never }
  | { readonly avg: Numeric; readonly distinct?: never }
  | { readonly min: Field; readonly distinct?: never }
  | { readonly max: Field; readonly distinct?: never };

/**
 * `aggregate` options with named aggregates.
 *
 * Each entry is one function and gives one flat result key, so one call can
 * hold several of the same function and column. A name that is a group field,
 * a bucket `as`, or `count` is refused. The `select` overloads of `aggregate` take these, so a call without
 * `select` does not pay for them in type cost.
 */
type NamedAggregateOptions<S extends QuerySchema, K extends keyof S["~byName"]> = {
  readonly select: {
    readonly [name: string]: AggregateCall<keyof RowOf<S, K> & string, NumericKeys<RowOf<S, K>>>;
  };
  /** Keeps groups by their aggregates. Checked against the names of `select` on the call. */
  readonly having?: object;
};

/**
 * `having`: the same predicate form as `where`, over the aggregate names.
 *
 * `or()` may be the whole filter. An aggregate over a nullable column is
 * `T | null`, so `null` and the comparisons all type as they do in `where`.
 */
type HavingOf<Row> = FieldWhere<Row> | Or<FieldWhere<Row>>;

/** `having` without `select`: `count` is the only name. */
type CountHaving = HavingOf<{ readonly count: number }>;

/**
 * Types `having` from the names of `select`, on the call.
 *
 * It sits on the `select` overloads, so a call without `select` builds none of it.
 */
type HavingGuard<Row, O> = O extends {
  readonly select: infer M;
  readonly having?: infer H;
}
  ? {
      readonly having?:
        | ClosedWhere<
            H,
            FieldWhere<
              { readonly count: number } & { readonly [N in keyof M]: CallValue<Row, M[N]> }
            >
          >
        | Or<
            FieldWhere<
              { readonly count: number } & { readonly [N in keyof M]: CallValue<Row, M[N]> }
            >
          >;
    }
  : unknown;

/** The type of one named aggregate: a count is a number, the rest follow the field. */
type CallValue<Row, E> = E extends { readonly count: true | string }
  ? number
  : E extends
        | { readonly sum: infer N }
        | { readonly avg: infer N }
        | { readonly min: infer N }
        | { readonly max: infer N }
    ? NonNullable<Row[N & keyof Row]> | null
    : never;

/** `descendants` and `ancestors` options whose `where` is not a union. */
type TreePlainOptions<S extends QuerySchema, K extends keyof S["~byName"], W, Ord> = Omit<
  TreeOptions<S, K>,
  "where" | "orderBy"
> & {
  readonly where?: ClosedWhere<W, FiltersOf<S, K>>;
  readonly orderBy?: ClosedWhere<Ord, OrderBy<RowOf<S, K>>>;
};

/** Those options when `where` or `orderBy` names `hidden({ filterable: true })`. */
type TreeFilterOptions<S extends QuerySchema, K extends keyof S["~byName"], W, Ord> = Omit<
  TreeOptions<S, K>,
  "where" | "orderBy"
> & {
  readonly where?: FilterWhereOf<S, K, W>;
  readonly orderBy?: ClosedWhere<Ord, OrderBy<FilterableOf<S, K>>>;
};

/**
 * `aggregate` options whose `where` includes `hidden({ filterable: true })`.
 *
 * A later overload. A call the row `where` already accepts does not build it.
 */
type AggregateFilterOptions<S extends QuerySchema, K extends keyof S["~byName"], W> = Omit<
  AggregateOptions<S, K>,
  "where"
> & {
  readonly where?: FilterWhereOf<S, K, W>;
};

/** `aggregate` options. A hidden field is refused at runtime. */
type AggregateOptions<S extends QuerySchema, K extends keyof S["~byName"]> = CallOptions & {
  readonly where?: WhereOf<S, K>;
  /** Suppress a warning rule. Absent when every firing rule should report. */
  readonly ignore?: CallIgnore;
  /** One result row per distinct combination. Needs `limit`, or `.all(reason)`. */
  readonly groupBy?: readonly ((keyof RowOf<S, K> & string) | Bucket<string, string, string>)[];
  /** Adds `count`, the number of rows in the group. */
  readonly count?: true;
  /** Removed. Name the aggregate in `select`. */
  readonly countDistinct?: never;
  /** Removed. Write `select: { name: { sum: "field" } }`. */
  readonly sum?: never;
  /** Removed. Write `select: { name: { avg: "field" } }`. */
  readonly avg?: never;
  /** Removed. Write `select: { name: { min: "field" } }`. */
  readonly min?: never;
  /** Removed. Write `select: { name: { max: "field" } }`. */
  readonly max?: never;
  /**
   * Orders the groups. A `groupBy` field, a bucket `as`, `count`, or a `select` name.
   * `{ dir, nulls }` places NULLs; `asc` puts them last and `desc` first.
   * Without it, groups come in `groupBy` order.
   */
  readonly orderBy?: OrderBy<RowOf<S, K>> | { readonly [key: string]: SortDir | undefined };
  readonly limit?: number;
};

/** `true` when a group entry is a bucket. A mix of fields and buckets is `boolean`. */
type HasBucket<G> = G extends Bucket<string, string, string> ? true : false;

/**
 * One bucket key. A string group contributes nothing.
 *
 * A clock unit keeps the column's value. A calendar unit is the day in the
 * column's mode: text, a `Date`, or a `Temporal.PlainDate`.
 */
type BucketPiece<Row, G> =
  G extends Bucket<infer C, infer U, infer A>
    ? {
        readonly [K in A]:
          | BucketKey<C extends keyof Row ? NonNullable<Row[C]> : Temporal.Instant, U>
          | (C extends keyof Row ? (null extends Row[C] ? null : never) : null);
      }
    : {};

type BucketKey<V, U> = U extends "second" | "minute" | "hour"
  ? V
  : [V] extends [Date]
    ? Date
    : [V] extends [string]
      ? string
      : Temporal.PlainDate;

/** Intersection of a union of group pieces. */
type Intersect<U> = (U extends unknown ? (arg: U) => void : never) extends (arg: infer I) => void
  ? I
  : unknown;

/**
 * Group keys on an aggregate row.
 *
 * A plain field list stays `Pick`. A bucket list adds each `as` key. The value
 * is the day for a calendar unit and the column's value for a clock unit, in
 * the column's mode, and includes `null` when the column does.
 */
type GroupOf<Row, G> =
  boolean extends HasBucket<G>
    ? Pick<Row, Extract<G, keyof Row>> & Intersect<BucketPiece<Row, G>>
    : [G] extends [Bucket<string, string, string>]
      ? Intersect<BucketPiece<Row, G>>
      : Pick<Row, G & keyof Row>;

/** A group: its fields, and the aggregates the call named. */
type AggregateRow<Row, O> = Show<
  (O extends { readonly groupBy: readonly (infer G)[] } ? GroupOf<Row, G> : unknown) &
    (O extends { readonly count: true } ? { readonly count: number } : unknown) &
    (O extends { readonly select: infer M }
      ? { readonly [N in keyof M]: CallValue<Row, M[N]> }
      : unknown)
>;

/** What {@link Read.inspect} returns. */
export type Inspection = {
  readonly intent: {
    readonly op: ReadOp;
    readonly table: string;
    readonly where: unknown;
    readonly select: unknown;
    readonly orderBy: unknown;
    readonly limit: unknown;
    readonly include: unknown;
    readonly all: string | undefined;
  };
  readonly rules: readonly AppliedRule[];
  readonly plan: {
    readonly strategy: "postgres:single-statement";
    readonly statements: 1;
    readonly fingerprint: string;
  };
  readonly sql: { readonly text: string; readonly params: readonly (string | null)[] };
  readonly routing: RoutingDecision;
};

/** Why the router chose an endpoint. */
export type RoutingDecision = {
  readonly endpoint: string;
  readonly role: "primary" | "replica";
  readonly reason: string;
};

export type { OptionalInsert, RequiredInsert };

/** Insert shape of one table. */
export type InsertOf<
  S extends QuerySchema,
  K extends keyof S["~byName"],
> = S["~byName"][K] extends {
  readonly "~insert": infer I;
}
  ? I
  : never;

/** Update shape of one table. */
export type UpdateOf<
  S extends QuerySchema,
  K extends keyof S["~byName"],
> = S["~byName"][K] extends {
  readonly "~update": infer U;
}
  ? U
  : never;

/**
 * `set` values.
 *
 * `undefined` leaves the field unchanged. `null` sets null, and only on a
 * nullable column. `inc` adds to a number or bigint column. A null number
 * stays null. `json.set` and `arr` write json and arrays.
 */
type UpdateSet<S extends QuerySchema, K extends keyof S["~byName"]> = {
  readonly [F in keyof UpdateOf<S, K>]?:
    | UpdateOf<S, K>[F]
    | IncOf<UpdateOf<S, K>[F]>
    | WriteOp<NonNullable<UpdateOf<S, K>[F]>>;
};

/**
 * Rows from `version: "any"`.
 *
 * Omitted `returning`, and `returning: true`, keep the row. A field list keeps
 * those fields only.
 */
type ClaimedRow<S extends QuerySchema, K extends keyof S["~byName"], Opt> = [Opt] extends [
  undefined,
]
  ? Show<RowOf<S, K>>
  : Opt extends { readonly returning: infer R }
    ? [R] extends [true]
      ? Show<RowOf<S, K>>
      : Show<Selected<RowOf<S, K>, R>>
    : Show<RowOf<S, K>>;

/** Conflict handling on `insert` (spec §11). */
type OnConflict<S extends QuerySchema, K extends keyof S["~byName"]> =
  | "error"
  | "ignore"
  | {
      readonly on: string | readonly string[];
      readonly update: readonly (keyof UpdateOf<S, K> & string)[] | UpdateSet<S, K>;
    }
  | { readonly on: string | readonly string[]; readonly return: true };

/** `onConflict` on `insert`. A versioned table, or a union that includes one, has no `update` form. */
type InsertConflict<S extends QuerySchema, K extends keyof S["~byName"]> = S["~byName"][K] extends {
  readonly "~versioned": true;
}
  ? Exclude<OnConflict<S, K>, { readonly update: unknown }>
  : UnionVersion<S, K> extends { readonly version: number }
    ? Exclude<OnConflict<S, K>, { readonly update: unknown }>
    : OnConflict<S, K>;

/** `insert` options. `onConflict` update is omitted when any named table is versioned. */
type TableInsertOptions<S extends QuerySchema, K extends keyof S["~byName"]> = Omit<
  InsertOptions<S, K>,
  "onConflict"
> & {
  readonly onConflict?: InsertConflict<S, K>;
};

/** `insert` options that return `{ count }` and no rows. */
type InsertCountOptions<S extends QuerySchema, K extends keyof S["~byName"]> = Omit<
  TableInsertOptions<S, K>,
  "returning"
> & {
  readonly returning: false;
};

/** Options for `insert`. */
type InsertOptions<S extends QuerySchema, K extends keyof S["~byName"]> = {
  readonly onConflict?: OnConflict<S, K>;
  /** `true` returns the row, `false` returns `{ count }`, a list returns those fields. */
  readonly returning?: true | false | readonly (keyof RowOf<S, K> & string)[];
  /** Guarded fields this call may set. */
  readonly allow?: readonly (keyof RowOf<S, K> & string)[];
  readonly signal?: AbortSignal;
  readonly timeout?: Duration;
  /** `false` skips validation for this call. Codecs still run. */
  readonly validate?: boolean;
};

/**
 * Options for `archive` and `restore`.
 *
 * `returning`, `allow`, and `validate` belong to insert and update. These calls
 * always return their count.
 */
type ArchiveOptions = {
  readonly signal?: AbortSignal;
  readonly timeout?: Duration;
};

/** Options for `update`. The changed-row count is `.expect(n)` on the handle. */
type WriteOptions<S extends QuerySchema, K extends keyof S["~byName"]> = {
  /** `true` returns every row, `false` returns `{ count }`, a list returns those fields. */
  readonly returning?: true | false | readonly (keyof RowOf<S, K> & string)[];
  /** Guarded fields this call may set. */
  readonly allow?: readonly (keyof RowOf<S, K> & string)[];
  readonly signal?: AbortSignal;
  readonly timeout?: Duration;
  /** `false` skips validation for this call. Codecs still run. */
  readonly validate?: boolean;
};

/** Options for `delete`. `allow` and `validate` belong to insert and update. */
type DeleteOptions<S extends QuerySchema, K extends keyof S["~byName"]> = {
  /** `true` returns every row, `false` returns `{ count }`, a list returns those fields. */
  readonly returning?: true | false | readonly (keyof RowOf<S, K> & string)[];
  readonly signal?: AbortSignal;
  readonly timeout?: Duration;
};

/** `{ count }` from an update or delete without `returning`. */
type WriteCount = { readonly count: number };

/** Who asked for a column reported by {@link Write.describe}. */
type WriteColumnLabel = "caller" | "observer";

/** One column {@link Write.describe} reports. */
type WriteColumn = {
  readonly name: string;
  readonly label: WriteColumnLabel;
};

/** What {@link Write.describe} returns. */
type WriteDescription = {
  readonly statements: readonly {
    readonly text: string;
    readonly columns: readonly WriteColumn[];
  }[];
};

/** What {@link Write.inspect} returns. The SQL includes observer `RETURNING`. */
type WriteInspection = {
  readonly statements: readonly {
    readonly text: string;
    readonly params?: readonly (string | null)[];
  }[];
  readonly rules: readonly AppliedRule[];
};

/** A write handle. Await it, or read its SQL before it runs. */
type Write<T> = Promise<T> & {
  /** Statement text and parameters, one entry per chunk. */
  sql(): Promise<{
    readonly statements: readonly {
      readonly text: string;
      readonly params?: readonly (string | null)[];
    }[];
  }>;
  /** Statements and the rules that shaped them, including observer `RETURNING`. */
  inspect(): Promise<WriteInspection>;
  /** Returned columns. Observer primary-key columns are labeled `"observer"`. */
  describe(): Promise<WriteDescription>;
  /**
   * Throws `not_found` when the changed-row count is not `count`.
   *
   * The write is already committed when this throws. Inside `tx()`, the throw
   * rolls the transaction back, so the count is a condition of the write.
   */
  expect(count: number): Write<T>;
  /** Allows `update` or `delete` without `where`. */
  all(reason: string): Write<T>;
};

/** `set` plus guarded fields named in `{ allow }`. */
type AllowedSet<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  Allow extends readonly (keyof RowOf<S, K> & string)[],
> = UpdateSet<S, K> & Partial<Pick<RowOf<S, K>, Allow[number]>>;

/** One update, or a per-row list, when `{ allow }` opens guarded fields. */
type AllowedUpdate<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  Allow extends readonly (keyof RowOf<S, K> & string)[],
> =
  | {
      readonly where?: WriteWhereOf<S, K>;
      readonly set: AllowedSet<S, K, Allow>;
    }
  | readonly {
      readonly id?: unknown;
      readonly where?: WriteWhereOf<S, K>;
      readonly set: AllowedSet<S, K, Allow>;
    }[];

/** Allowed update with `version` required (versioned tables, D305). */
type AllowedUpdateVersioned<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  Allow extends readonly (keyof RowOf<S, K> & string)[],
> =
  | {
      readonly where?: WriteWhereOf<S, K>;
      readonly set: AllowedSet<S, K, Allow>;
      readonly version: number;
    }
  | readonly {
      readonly id?: unknown;
      readonly where?: WriteWhereOf<S, K>;
      readonly set: AllowedSet<S, K, Allow>;
      readonly version: number;
    }[];

/**
 * One update, or a per-row list in one statement.
 *
 * `wait: Wait.skip` with `limit` claims that many matching rows and leaves rows
 * another transaction already holds. It is not valid on a list.
 *
 * A non-versioned table has no `version` key (OKM1120). {@link TableApi.update}
 * picks the required-version form when any named table is `versioned()`.
 * `version: Version.any` is accepted only with `wait: Wait.skip` and `limit`.
 */
type UpdateTarget<S extends QuerySchema, K extends keyof S["~byName"]> =
  | {
      readonly where?: WriteWhereOf<S, K>;
      readonly set: UpdateSet<S, K>;
      readonly limit?: number;
      readonly wait?: WaitMode;
    }
  | readonly {
      readonly id?: unknown;
      readonly where?: WriteWhereOf<S, K>;
      readonly set: UpdateSet<S, K>;
    }[];

/**
 * `version: "any"` claim.
 *
 * `wait: Wait.skip` and `limit` are required. The call returns the claimed rows.
 * A miss is an empty array (O-5). Kept off {@link UpdateTargetVersioned} so
 * `Omit` on that union cannot treat `lock` and `limit` as optional.
 *
 * `where` is closed the same way as an integer update, so an unknown field
 * is refused. A hidden filterable column stays. A later `update` overload
 * accepts the claim. An earlier overload is built for every update and
 * pushes the query-200-validate type ceiling over.
 */
type VersionAnyArg<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  W,
  Set,
> = S["~byName"][K] extends {
  readonly "~versioned": true;
}
  ? {
      readonly where?: WriteFilterWhereOf<S, K, W>;
      readonly set: ClosedWhere<Set, UpdateSet<S, K>>;
      readonly limit: number;
      readonly wait: { readonly "~wait": "skip" };
      readonly version: VersionAny;
    }
  : never;

/**
 * `version: Version.any` when `{ allow }` sets a guarded column.
 *
 * Same claim as {@link VersionAnyArg}. `set` also accepts the columns named
 * in `allow`. A key outside that set stays `never`, including a typo.
 * This stays on a later overload: an earlier one is built for every update.
 */
type VersionAnyAllowArg<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  W,
  Set,
  Allow extends readonly (keyof RowOf<S, K> & string)[],
> = S["~byName"][K] extends {
  readonly "~versioned": true;
}
  ? {
      readonly where?: WriteFilterWhereOf<S, K, W>;
      readonly set: ClosedWhere<Set, AllowedSet<S, K, Allow>>;
      readonly limit: number;
      readonly wait: { readonly "~wait": "skip" };
      readonly version: VersionAny;
    }
  : never;

/** Update target with `version` required (versioned tables, D305). */
type UpdateTargetVersioned<S extends QuerySchema, K extends keyof S["~byName"]> =
  | {
      readonly where?: WriteWhereOf<S, K>;
      readonly set: UpdateSet<S, K>;
      readonly limit?: number;
      readonly wait?: WaitMode;
      /** Version read from the row. */
      readonly version: number;
    }
  | readonly {
      readonly id?: unknown;
      readonly where?: WriteWhereOf<S, K>;
      readonly set: UpdateSet<S, K>;
      /** Version read from the row. */
      readonly version: number;
    }[];

/** `true` when `T` has more than one constituent. A single name is `false`. */
type IsUnion<T> = (T extends unknown ? (argument: T) => void : never) extends (
  argument: infer U,
) => void
  ? [T] extends [U]
    ? false
    : true
  : false;

/**
 * `{ version: number }` when a union names any versioned table.
 *
 * One table name skips this. The object form already branches on that table.
 */
type UnionVersion<S extends QuerySchema, K> =
  IsUnion<K> extends true
    ? [
        K extends keyof S["~byName"]
          ? S["~byName"][K] extends { readonly "~versioned": true }
            ? true
            : false
          : false,
      ] extends [false]
      ? unknown
      : { readonly version: number }
    : unknown;

/** `update` result. A versioned table, or a union that includes one, has no `.all()`. */
type UpdateWrite<S extends QuerySchema, K extends keyof S["~byName"], T> = S["~byName"][K] extends {
  readonly "~versioned": true;
}
  ? Omit<Write<T>, "all">
  : UnionVersion<S, K> extends { readonly version: number }
    ? Omit<Write<T>, "all">
    : Write<T>;

/** One object `update`. `where` is not a union, so a fresh object rejects an unknown key. */
type UpdateObject<S extends QuerySchema, K extends keyof S["~byName"]> = {
  readonly where?: Untagged<Defined<FiltersOf<S, K>>>;
  readonly set: UpdateSet<S, K>;
  readonly limit?: number;
  readonly wait?: WaitMode;
} & (S["~byName"][K] extends { readonly "~versioned": true }
  ? { readonly version: number }
  : unknown) &
  UnionVersion<S, K>;

/** A list `update`. `where` includes a filterable hidden column. */
type UpdateList<S extends QuerySchema, K extends keyof S["~byName"]> = S["~byName"][K] extends {
  readonly "~versioned": true;
}
  ? readonly {
      readonly id?: unknown;
      readonly where?: Defined<FilterFiltersOf<S, K>> | Or<Defined<FilterFiltersOf<S, K>>>;
      readonly set: UpdateSet<S, K>;
      readonly version: number;
    }[]
  : readonly ({
      readonly id?: unknown;
      readonly where?: Defined<FilterFiltersOf<S, K>> | Or<Defined<FilterFiltersOf<S, K>>>;
      readonly set: UpdateSet<S, K>;
    } & UnionVersion<S, K>)[];

/** `update` target: required `version` when any named table is versioned, else {@link UpdateTarget}. */
/**
 * Object or list when a union names a versioned table.
 *
 * Built only for that union, so a single table keeps {@link UpdateTarget}.
 */
type UpdateTargetMixed<S extends QuerySchema, K extends keyof S["~byName"]> =
  | {
      readonly where?: WriteWhereOf<S, K>;
      readonly set: UpdateSet<S, K>;
      readonly limit?: number;
      readonly wait?: WaitMode;
      readonly version: number;
    }
  | readonly {
      readonly id?: unknown;
      readonly where?: WriteWhereOf<S, K>;
      readonly set: UpdateSet<S, K>;
      readonly version: number;
    }[];

/** `update` target: required `version` when any named table is versioned, else {@link UpdateTarget}. */
type UpdateArg<S extends QuerySchema, K extends keyof S["~byName"]> = S["~byName"][K] extends {
  readonly "~versioned": true;
}
  ? UpdateTargetVersioned<S, K>
  : UnionVersion<S, K> extends { readonly version: number }
    ? UpdateTargetMixed<S, K>
    : UpdateTarget<S, K>;

/** `{ allow }` update target: required `version` when any named table is versioned. */
type AllowedUpdateArg<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  Allow extends readonly (keyof RowOf<S, K> & string)[],
> = S["~byName"][K] extends { readonly "~versioned": true }
  ? AllowedUpdateVersioned<S, K, Allow>
  : AllowedUpdate<S, K, Allow>;

/** `{ count, archiveId }` from one `archive()` call. */
type ArchiveCount = {
  readonly count: number;
  readonly archiveId: string;
};

/** `archive`, `restore`, and the visibility modifiers. Present only on archivable tables. */
type ArchiveOps<S extends QuerySchema, K extends keyof S["~byName"] & string, L> = {
  /**
   * Archives the active rows that match.
   *
   * One new `archiveId` is shared by the row and its cascaded children.
   * `expect` matches {@link TableApi.update}.
   */
  archive(
    target: { readonly where?: WriteWhereOf<S, K> },
    options?: ArchiveOptions,
  ): Write<ArchiveCount>;
  /**
   * Restores archived rows.
   *
   * `where` restores those rows and the children that carry their `archiveId`.
   * `archiveId` restores that whole operation. An archived parent fails.
   */
  restore(
    target: { readonly where?: WriteWhereOf<S, K> } | { readonly archiveId: string },
    options?: ArchiveOptions,
  ): Write<WriteCount>;
  /** Reads, updates, and deletes include archived rows. */
  withArchived(): TableApi<S, K, L>;
  /** Reads, updates, and deletes target only archived rows. */
  onlyArchived(): TableApi<S, K, L>;
};

/**
 * What a call that states no limit returns: the read when `connect({ limits })`
 * set `Key`, and otherwise a handle that only offers `.all(reason)`.
 */
type Unbounded<S, Key extends keyof Limits, R> =
  Defaults<S, Key> extends true ? R : { all(reason: string): R };

/** A tree walk. `.all(reason)` reads past `limits.max`. */
type TreeQuery<T> = Query<T> & {
  all(reason: string): Query<T>;
};

/** `page` options with no `limit`, for a client with `limits.page`. Otherwise `never`. */
type DefaultPage<
  S extends QuerySchema,
  K extends keyof S["~byName"],
  Filter extends boolean = false,
> =
  Defaults<S, "page"> extends true
    ? Filter extends true
      ? Omit<PageOptions<S, K>, "where" | "orderBy" | "limit"> &
          ReadFilterOptions<S, K> & { readonly limit?: number }
      : Omit<PageOptions<S, K>, "limit"> & { readonly limit?: number }
    : never;

/**
 * Methods an opt-in feature adds to a table handle.
 *
 * The interface is empty here, so an application that imports no feature
 * pays one empty instantiation per table. A feature's entry point merges its
 * members in with a module augmentation, and its types appear only when that
 * entry point is part of the program.
 *
 * @typeParam S - Connected schema
 * @typeParam K - Table name
 */
// oxlint-disable-next-line typescript/no-empty-object-type, no-unused-vars
export interface TableExtras<S extends QuerySchema, K extends keyof S["~byName"] & string> {}

/** Methods on one table. */
/** `watch` connection mode. `poll` is the floor; `push` means the self-test delivered. */
export type WatchState = "push" | "poll" | "stopped";

/** Counts for one subscription. */
export type WatchStats = {
  readonly runs: number;
  readonly errors: number;
  readonly wakes: number;
  readonly queries: number;
  /** Floor runs skipped because the database had not moved since the last completed run. */
  readonly skips: number;
};

/**
 * Why a wake handler runs: the first run, a notification, a listen connection that came back, or
 * the `maxLag` floor. A run that covers several reports the first of `notify`, `reconnect`,
 * `start`, `floor`. A run `run()` starts with none of these pending reports `floor`.
 */
export type WakeCause = "start" | "notify" | "reconnect" | "floor";

/** What a wake handler is given. A live read is given its rows instead. */
export type WatchWake = {
  readonly cause: WakeCause;
};

/**
 * A running `watch`.
 *
 * `await using` calls `stop`. `run` waits for the current pass, including the
 * first one. `state` is `poll` until a delivery self-test succeeds.
 * `stop` from outside waits for the handler already running. `stop` from that
 * handler or its `onError` returns once the watch is marked stopped.
 */
export type WatchSubscription = {
  readonly state: WatchState;
  readonly stats: WatchStats;
  run(): Promise<void>;
  /** Stops the watch. From outside, waits for the current handler. */
  stop(): Promise<void>;
} & IfAsyncDisposable<typeof Symbol>;

/** Limits and failure policy for one subscription. `maxLag` cannot be disabled. */
export type WatchOptions = {
  /**
   * Poll floor: the longest gap between two checks. A check that finds the database unmoved is
   * skipped, and any other runs the handler. Default 30s. Minimum 1s.
   */
  readonly maxLag?: Duration;
  /** Minimum gap between runs. Default 0. A {@link Duration}. */
  readonly throttle?: Duration;
  /** Stops the subscription when it aborts. */
  readonly signal?: AbortSignal;
  /** Receives handler failures. They do not escape the subscription. */
  readonly onError?: (error: unknown) => void;
  /** Fail instead of polling when this URL cannot deliver notifications. */
  readonly requirePush?: true;
};

/** A tenant scope by its key fields: what `for()` takes. */
export type FeedTenant = Readonly<Record<string, string | number>>;

/** One durable change. `key` uses the table's field names. `truncate` has an empty key. */
export type FeedChange<Tenant = FeedTenant> = {
  readonly op: "insert" | "update" | "delete" | "truncate";
  readonly key: Readonly<Record<string, unknown>>;
  /**
   * The row's tenant, as `db.for()` takes it: `db.for(change.tenant!)`. On a `via()` table it is
   * the tenant the path ends at. Absent on a truncate and on a table with no tenant.
   */
  readonly tenant?: Tenant;
};

/** The tenant of one table's changes: `never` without tenancy and on a `global()` table. */
type TenantOf<S extends QuerySchema, K extends keyof S["~byName"]> =
  TenantKeyOf<S> extends never
    ? never
    : S["~byName"][K] extends { readonly "~global": string }
      ? never
      : { readonly [Key in TenantKeyOf<S>]: TenantValueOf<S> };

/** What a row handler is given about the tenant. A `truncate` handler has none. */
type NamedTenant<S extends QuerySchema, K extends keyof S["~byName"]> = {
  /** The tenant of the key's last change in the batch. See {@link FeedChange.tenant}. */
  readonly tenant?: TenantOf<S, K>;
};

/**
 * Why a feed cursor can no longer read the changes it skipped.
 *
 * `cursor` and `floor` are the sequence half of the `(xid, seq)` pair.
 * The handler does not receive the transaction id.
 */
export type FeedResync = {
  readonly table: string;
  readonly feed: string;
  readonly cursor: string;
  readonly floor: string;
};

/** What a named subscription reads, and how it starts. */
type NamedWatchOptions<S extends QuerySchema, K extends keyof S["~byName"]> = WatchOptions & {
  /** Membership: a row that is not in `where` now is a `delete`. The same `where` as `find`. */
  readonly where?: WhereOf<S, K>;
  /** The fields the row read returns. A list of field names, as `find` takes. */
  readonly select?: readonly (keyof SelectableOf<S, K> & string)[];
  /** Where a consumer with no cursor starts: `From.now` (default), `From.start`, `From.snapshot`. */
  readonly from?: WatchFrom;
  /** Runs the handler and the cursor update in one transaction. The handler then gets `{ tx }`. */
  readonly transaction?: boolean;
  /** `false` ignores a truncate. With no `truncate` handler and no `false`, a truncate stops the subscription. */
  readonly truncate?: false;
  /** Runs when the cursor is behind the oldest retained change. `Resync.restart` continues from the retained floor. */
  readonly onResync?: ResyncMode | ((info: FeedResync) => unknown);
};

/** A function-form subscription also takes `ops`: which changes it sees. */
type NamedFnOptions<S extends QuerySchema, K extends keyof S["~byName"]> = NamedWatchOptions<
  S,
  K
> & {
  /** The changes the function receives. The cursor still moves over every change. Default: all four. */
  readonly ops?: readonly FeedChange["op"][];
};

/** The row a named handler receives: `select` shapes it like `find`. */
type NamedRow<S extends QuerySchema, K extends keyof S["~byName"], O> = ResultRow<S, K, O>;

/** What a handler is given beside the row: the transaction, when `transaction: true`. */
type NamedCtx<S extends QuerySchema, O> = O extends {
  readonly transaction: true;
}
  ? { readonly tx: Connected<S> }
  : unknown;

/** The keys that were not found: a `delete`. The key uses the table's field names. */
type NamedKey = Readonly<Record<string, unknown>>;

/**
 * Per-row handlers of a named subscription. At least one key. `upsert` is not combined with
 * `insert` or `update`. Delivery is at least once: a handler must tolerate a repeat.
 */
type RowHandlers<S extends QuerySchema, K extends keyof S["~byName"], O> = (
  | {
      /** A row that was inserted, as it is now. */
      readonly insert?: (
        row: NamedRow<S, K, O>,
        ctx: NamedCtx<S, O> & NamedTenant<S, K>,
      ) => unknown;
      /** A row that was updated, as it is now. */
      readonly update?: (
        row: NamedRow<S, K, O>,
        ctx: NamedCtx<S, O> & NamedTenant<S, K>,
      ) => unknown;
      readonly upsert?: never;
    }
  | {
      /** A row that was inserted or updated, as it is now. */
      readonly upsert?: (
        row: NamedRow<S, K, O>,
        ctx: NamedCtx<S, O> & NamedTenant<S, K>,
      ) => unknown;
      readonly insert?: never;
      readonly update?: never;
    }
) & {
  /** A key that is not found now. On a scoped or RLS client: not visible to this client. */
  readonly delete?: (key: NamedKey, ctx: NamedCtx<S, O> & NamedTenant<S, K>) => unknown;
  /** The table was truncated. Runs before the rows of the same batch. */
  readonly truncate?: (ctx: NamedCtx<S, O>) => unknown;
};

/** What `read()` returns for one batch. */
type WatchRead<Row> = {
  /** The rows that exist now, for the distinct keys after the last truncate. */
  readonly rows: readonly Row[];
  /** The keys that were not found: deleted, outside `where`, or not visible to this client. */
  readonly gone: readonly NamedKey[];
  /** True when the batch holds a truncate. */
  readonly truncated: boolean;
};

/** The second argument of a function-form handler. `read` is lazy: a handler that never calls it pays nothing. */
type NamedFnCtx<S extends QuerySchema, K extends keyof S["~byName"], O> = {
  /** Reads the batch's keys with `find`, in chunks of 200. `{ select }` overrides `select` for this call. */
  readonly read: {
    (): Promise<WatchRead<NamedRow<S, K, O>>>;
    <
      const R extends {
        readonly select: readonly (keyof SelectableOf<S, K> & string)[];
      },
    >(
      options: R,
    ): Promise<WatchRead<NamedRow<S, K, R>>>;
  };
} & NamedCtx<S, O>;

/** `watch` and `until` on a table that sets `watch`. */
type WatchOps<S extends QuerySchema, K extends keyof S["~byName"] & string> = {
  /**
   * A named subscription with per-row handlers. `name` is the cursor, per table.
   *
   * The handler gets the row as it is now, not the change. A key that is not found now is a
   * `delete`. Delivery is at least once.
   */
  watch(name: string, handlers: RowHandlers<S, K, unknown>): WatchSubscription;
  watch<const O extends NamedWatchOptions<S, K>>(
    name: string,
    options: O,
    handlers: RowHandlers<S, K, O>,
  ): WatchSubscription;
  /**
   * A named subscription with a function, for batches and transactions.
   *
   * `changes` are the raw `{ op, key }` items. `read()` returns the rows for their keys.
   */
  watch(
    name: string,
    handler: (
      changes: readonly FeedChange<TenantOf<S, K>>[],
      ctx: NamedFnCtx<S, K, unknown>,
    ) => unknown,
  ): WatchSubscription;
  watch<const O extends NamedFnOptions<S, K>>(
    name: string,
    options: O,
    handler: (changes: readonly FeedChange<TenantOf<S, K>>[], ctx: NamedFnCtx<S, K, O>) => unknown,
  ): WatchSubscription;
  /**
   * Runs `handler` at start, on wake, after reconnect, and at least every `maxLag` when the
   * database moved. `wake.cause` says which.
   */
  watch(handler: (wake: WatchWake) => unknown): WatchSubscription;
  /** The same, with {@link WatchOptions}. The options come first and the handler is last. */
  watch(options: WatchOptions, handler: (wake: WatchWake) => unknown): WatchSubscription;
  /**
   * A live query: runs `find(query)` and calls `handler` with the rows when they change.
   *
   * `query` takes what `find` takes, and the rows are typed from it. The other keys are the
   * {@link WatchOptions}. Identical queries in one process share one read per wake.
   */
  watch<const O extends FindOptions<S, K>>(
    options: WatchOptions & { readonly query: O & ReadSeal<S, K, O, false> & Top<O, FindKey> },
    handler: (rows: readonly ResultRow<S, K, O>[]) => unknown,
  ): WatchSubscription;
  /**
   * Resolves with the first row `find(query)` returns.
   *
   * `timeout` is required. The error kind is `timeout`.
   */
  until<const O extends FindOptions<S, K>>(options: {
    readonly query: O & ReadSeal<S, K, O, false> & Top<O, FindKey>;
    readonly timeout: Duration;
    readonly signal?: AbortSignal;
  }): Promise<ResultRow<S, K, O>>;
};

export type TableApi<S extends QuerySchema, K extends keyof S["~byName"] & string, L = unknown> = {
  /**
   * Reads with `computed`: aggregates of a `many` or `manyThrough` relation,
   * in the same statement. Each name is a new key on the row, and `where`
   * and `orderBy` may name it.
   */
  find<const O extends FindOptions<S, K> & L & { readonly limit: number }>(
    options: O & ReadSeal<S, K, O, false> & Top<O, FindKey>,
  ): FindRead<readonly ResultRow<S, K, O>[]>;
  find<const O extends RelationFind<S, K, false, L> & { readonly limit: number }>(
    options: O & RelationSeal<S, K, O, false> & Top<O, FindKey>,
  ): FindRead<readonly ResultRow<S, K, O>[]>;
  find<const O extends FindFilterOptions<S, K, L> & { readonly limit: number }>(
    options: O & ReadSeal<S, K, O, true> & Top<O, FindKey>,
  ): FindRead<readonly ResultRow<S, K, O>[]>;
  find<const O extends RelationFind<S, K, true, L> & { readonly limit: number }>(
    options: O & RelationSeal<S, K, O, true> & Top<O, FindKey>,
  ): FindRead<readonly ResultRow<S, K, O>[]>;
  find<const O extends FindFilterOptions<S, K, L>>(
    options: O & ReadSeal<S, K, O, true> & Top<O, FindKey>,
  ): Unbounded<S, "find", FindRead<readonly ResultRow<S, K, O>[]>>;
  find<const O extends FindOptions<S, K> & L>(
    options: O & ReadSeal<S, K, O, false> & Top<O, FindKey>,
  ): Unbounded<S, "find", FindRead<readonly ResultRow<S, K, O>[]>>;
  find<const O extends RelationFind<S, K, false, L>>(
    options: O & RelationSeal<S, K, O, false> & Top<O, FindKey>,
  ): Unbounded<S, "find", FindRead<readonly ResultRow<S, K, O>[]>>;
  /**
   * No argument when `limits.find` is set. The read uses that default.
   *
   * Not first: a call that passes options, including `as never`, matches an
   * earlier overload. Not last: `Parameters` and excess-property errors stay
   * on the options object. Without `limits.find` this signature takes one
   * argument and the bare call stays an error.
   */
  find(
    ...args: BareArgs<S, "find">
  ): Defaults<S, "find"> extends true
    ? FindRead<readonly ResultRow<S, K, Record<string, never>>[]>
    : never;
  /**
   * Reads with `computed`: aggregates of a `many` or `manyThrough` relation,
   * in the same statement. Each name is a new key on the row, and `where`
   * and `orderBy` may name it.
   */
  find<const O extends ComputedFind<S, K, L> & { readonly limit: number }>(
    options: O & ComputedSeal<S, K, O> & Top<O, FindKey | "computed">,
  ): FindRead<readonly ComputedResult<S, K, O>[]>;
  find<const O extends ComputedFind<S, K, L>>(
    options: O & ComputedSeal<S, K, O> & Top<O, FindKey | "computed">,
  ): Unbounded<S, "find", FindRead<readonly ComputedResult<S, K, O>[]>>;
  /**
   * `select` may name a dotted path (`"home.city"`, `"project.name"`).
   *
   * Later than the column overloads, so a call they accept does not build the path row.
   */
  find<const O extends PathFind<S, K, L> & { readonly limit: number } & SomeDot<O>>(
    options: O &
      ReadSeal<S, K, O, false> &
      SelectField<S, K, O> &
      KnownWhere<S, K, O> &
      Top<O, FindKey>,
  ): FindRead<readonly PathRow<S, K, O>[]>;
  find<const O extends PathFind<S, K, L> & SomeDot<O>>(
    options: O &
      ReadSeal<S, K, O, false> &
      SelectField<S, K, O> &
      KnownWhere<S, K, O> &
      Top<O, FindKey>,
  ): Unbounded<S, "find", FindRead<readonly PathRow<S, K, O>[]>>;
  /**
   * `select` may be an object: `true` keeps a column, and `distance`,
   * `similarity`, or `headline` projects a value under that key.
   *
   * Later than the list overloads, so `select: ["id"]` does not build this row.
   */
  find<const O extends ValueFind<S, K, L> & { readonly limit: number }>(
    options: [O["select"]] extends [readonly unknown[]]
      ? never
      : O & ReadSeal<S, K, O, true> & SelectValueField<S, K, O> & Top<O, FindKey>,
  ): FindRead<readonly ValueRow<S, K, O>[]>;
  find<const O extends ValueFind<S, K, L>>(
    options: [O["select"]] extends [readonly unknown[]]
      ? never
      : O & ReadSeal<S, K, O, true> & SelectValueField<S, K, O> & Top<O, FindKey>,
  ): Unbounded<S, "find", FindRead<readonly ValueRow<S, K, O>[]>>;
  find<const O extends RelationFind<S, K, true, L>>(
    options: O & RelationSeal<S, K, O, true> & Top<O, FindKey>,
  ): Unbounded<S, "find", FindRead<readonly ResultRow<S, K, O>[]>>;
  one<const O extends ReadOptions<S, K>>(
    options?: O & ReadSeal<S, K, O, false> & Top<O, OneKey>,
  ): OneRead<ResultRow<S, K, O> | null>;
  one<const O extends RelationOne<S, K, false>>(
    options?: O & RelationSeal<S, K, O, false> & Top<O, OneKey>,
  ): OneRead<ResultRow<S, K, O> | null>;
  one<const O extends ReadFilterOptions<S, K>>(
    options?: O & ReadSeal<S, K, O, true> & Top<O, OneKey>,
  ): OneRead<ResultRow<S, K, O> | null>;
  one<const O extends ComputedOne<S, K>>(
    options: O & ComputedSeal<S, K, O> & Top<O, OneKey | "computed">,
  ): OneRead<ComputedResult<S, K, O> | null>;
  one<const O extends PathOne<S, K> & SomeDot<O>>(
    options?: O &
      ReadSeal<S, K, O, false> &
      SelectField<S, K, O> &
      KnownWhere<S, K, O> &
      Top<O, OneKey>,
  ): OneRead<PathRow<S, K, O> | null>;
  /**
   * `select` may be an object: `true` keeps a column, and `distance`,
   * `similarity`, or `headline` projects a value under that key.
   */
  one<const O extends ValueOne<S, K>>(
    options: [O["select"]] extends [readonly unknown[]]
      ? never
      : O & ReadSeal<S, K, O, true> & SelectValueField<S, K, O> & Top<O, OneKey>,
  ): OneRead<ValueRow<S, K, O> | null>;
  one<const O extends RelationOne<S, K, true>>(
    options?: O & RelationSeal<S, K, O, true> & Top<O, OneKey>,
  ): OneRead<ResultRow<S, K, O> | null>;
  /**
   * One page of rows and the cursor for the next.
   *
   * Keyset on `orderBy` plus the primary key, so a page is stable while rows
   * are inserted. Pass `next` back as `after` with the same `orderBy`.
   */
  page<const O extends PageOptions<S, K>>(
    options: O & NoRank<O> & PageSeal<S, K, O, false>,
  ): Query<Page<ResultRow<S, K, O>>>;
  page<const O extends RelationPage<S, K, false>>(
    options: O & NoRank<O> & PageTop<O> & RelationSeal<S, K, O, false>,
  ): Query<Page<ResultRow<S, K, O>>>;
  page<
    const O extends Omit<PageOptions<S, K>, "where" | "orderBy" | "include"> &
      ReadFilterOptions<S, K>,
  >(
    options: O & NoRank<O> & PageSeal<S, K, O, true>,
  ): Query<Page<ResultRow<S, K, O>>>;
  page<const O extends RelationPage<S, K, true>>(
    options: O & NoRank<O> & PageTop<O> & RelationSeal<S, K, O, true>,
  ): Query<Page<ResultRow<S, K, O>>>;
  page<const O extends DefaultPage<S, K>>(
    options: O & NoRank<O> & PageSeal<S, K, O, false>,
  ): Query<Page<ResultRow<S, K, O>>>;
  page<const O extends DefaultPage<S, K, true>>(
    options: O & NoRank<O> & PageSeal<S, K, O, true>,
  ): Query<Page<ResultRow<S, K, O>>>;
  page<const O extends RelationDefaultPage<S, K, false>>(
    options: O & NoRank<O> & PageTop<O> & RelationSeal<S, K, O, false>,
  ): Query<Page<ResultRow<S, K, O>>>;
  /**
   * No argument when `limits.page` is set.
   *
   * Same placement as the bare `find`. Without `limits.page` the bare call
   * stays an error.
   */
  page(
    ...args: BareArgs<S, "page">
  ): Defaults<S, "page"> extends true ? Query<Page<ResultRow<S, K, Record<string, never>>>> : never;
  page<const O extends ComputedPage<S, K>>(
    options: O & ComputedSeal<S, K, O, false> & Top<O, PageKey | "computed">,
  ): Query<Page<ComputedResult<S, K, O>>>;
  page<
    const O extends Omit<PageOptions<S, K>, "select" | "where" | "orderBy"> & {
      readonly select?: readonly (string | Window<string, string | number>)[];
      readonly where?: object;
      readonly orderBy?: object;
    } & SomeDot<O>,
  >(
    options: O & NoRank<O> & PageSeal<S, K, O, false> & SelectField<S, K, O> & KnownWhere<S, K, O>,
  ): Query<Page<PathRow<S, K, O>>>;
  page<const O extends RelationDefaultPage<S, K, true>>(
    options: O & NoRank<O> & PageTop<O> & RelationSeal<S, K, O, true>,
  ): Query<Page<ResultRow<S, K, O>>>;
  /**
   * Counts, sums, averages, and finds extremes, per group.
   *
   * The tenant and active-set rules apply as in `find`.
   */
  aggregate<
    const O extends AggregateOptions<S, K> &
      (
        | { readonly limit: number; readonly select?: undefined; readonly having?: CountHaving }
        | {
            readonly groupBy?: undefined;
            readonly select?: undefined;
            readonly having?: undefined;
          }
      ),
  >(
    options: O & AggWhere<S, K, O>,
  ): Query<readonly AggregateRow<RowOf<S, K>, O>[]>;
  aggregate<
    const O extends AggregateOptions<S, K> & {
      readonly select?: undefined;
      readonly having?: CountHaving;
    },
  >(
    options: O & AggWhere<S, K, O>,
  ): Unbounded<S, "groupBy", Query<readonly AggregateRow<RowOf<S, K>, O>[]>>;
  aggregate<
    const O extends AggregateOptions<S, K> &
      NamedAggregateOptions<S, K> &
      ({ readonly limit: number } | { readonly groupBy?: undefined; readonly having?: undefined }),
  >(
    options: O & AggWhere<S, K, O> & HavingGuard<RowOf<S, K>, O>,
  ): Query<readonly AggregateRow<RowOf<S, K>, O>[]>;
  aggregate<const O extends AggregateOptions<S, K> & NamedAggregateOptions<S, K>>(
    options: O & AggWhere<S, K, O> & HavingGuard<RowOf<S, K>, O>,
  ): Unbounded<S, "groupBy", Query<readonly AggregateRow<RowOf<S, K>, O>[]>>;
  /**
   * `groupBy` may name a dotted path. A column `groupBy` matches an earlier overload.
   *
   * The parameter is `never` without a dotted entry, so this overload is skipped
   * and the error stays on the earlier or later signature.
   */
  aggregate<
    const O extends PathAggregate<S, K> & {
      readonly limit: number;
      readonly groupBy: readonly (string | Bucket<string, string, string>)[];
    },
  >(
    options: [Extract<O["groupBy"][number], `${string}.${string}`>] extends [never]
      ? never
      : O & WhereField<S, K, O, false> & GroupField<S, K, O> & HavingGuard<RowOf<S, K>, O>,
  ): Query<readonly (AggregateRow<RowOf<S, K>, O> & PathGroups<S, K, O>)[]>;
  aggregate<
    const O extends PathAggregate<S, K> & {
      readonly groupBy: readonly (string | Bucket<string, string, string>)[];
    },
  >(
    options: [Extract<O["groupBy"][number], `${string}.${string}`>] extends [never]
      ? never
      : O & WhereField<S, K, O, false> & GroupField<S, K, O> & HavingGuard<RowOf<S, K>, O>,
  ): Unbounded<
    S,
    "groupBy",
    Query<readonly (AggregateRow<RowOf<S, K>, O> & PathGroups<S, K, O>)[]>
  >;
  aggregate<
    const O extends ExactConstraint<
      O,
      AggregateFilterOptions<S, K, WhereOfTarget<O>> &
        (
          | { readonly limit: number; readonly select?: undefined; readonly having?: CountHaving }
          | {
              readonly groupBy?: undefined;
              readonly select?: undefined;
              readonly having?: undefined;
            }
        )
    >,
  >(
    options: O,
  ): Query<readonly AggregateRow<RowOf<S, K>, O>[]>;
  aggregate<
    const O extends ExactConstraint<
      O,
      AggregateFilterOptions<S, K, WhereOfTarget<O>> & {
        readonly select?: undefined;
        readonly having?: CountHaving;
      }
    >,
  >(
    options: O,
  ): Unbounded<S, "groupBy", Query<readonly AggregateRow<RowOf<S, K>, O>[]>>;
  aggregate<
    const O extends ExactConstraint<
      O,
      AggregateFilterOptions<S, K, WhereOfTarget<O>> &
        NamedAggregateOptions<S, K> &
        ({ readonly limit: number } | { readonly groupBy?: undefined; readonly having?: undefined })
    >,
  >(
    options: O & HavingGuard<RowOf<S, K>, O>,
  ): Query<readonly AggregateRow<RowOf<S, K>, O>[]>;
  aggregate<
    const O extends ExactConstraint<
      O,
      AggregateFilterOptions<S, K, WhereOfTarget<O>> & NamedAggregateOptions<S, K>
    >,
  >(
    options: O & HavingGuard<RowOf<S, K>, O>,
  ): Unbounded<S, "groupBy", Query<readonly AggregateRow<RowOf<S, K>, O>[]>>;
  count(
    options?: CallOptions & {
      readonly where?: Untagged<FiltersOf<S, K>>;
      readonly search?: TextSearch<RowOf<S, K>>;
      /** `true` counts distinct rows. A list counts distinct values of those fields. */
      readonly distinct?: true | readonly (keyof RowOf<S, K> & string)[];
    },
  ): Query<number>;
  count<const O extends ComputedCount<S, K>>(
    options: O & ComputedSeal<S, K, O, false> & Top<O, CountKey | "computed">,
  ): Query<number>;
  count<
    const Path extends `${string}.${string}`,
    const O extends CallOptions & {
      readonly where: { readonly [P in Path]: unknown };
      readonly search?: TextSearch<RowOf<S, K>>;
    },
  >(
    options?: O &
      WhereField<S, K, O, false> &
      KnownWhere<S, K, O> &
      Top<O, CountKey | "search" | "distinct">,
  ): Query<number>;
  count<const O extends ExactConstraint<O, CountFilterTarget<S, K, WhereOfTarget<O>>>>(
    options?: O,
  ): Query<number>;
  exists(options?: CallOptions & { readonly where?: Untagged<FiltersOf<S, K>> }): Query<boolean>;
  exists<const O extends ComputedCount<S, K>>(
    options: O & ComputedSeal<S, K, O, false> & Top<O, CountKey | "computed">,
  ): Query<boolean>;
  exists<
    const Path extends `${string}.${string}`,
    const O extends CallOptions & { readonly where: { readonly [P in Path]: unknown } },
  >(
    options?: O & WhereField<S, K, O, false> & KnownWhere<S, K, O> & Top<O, CountKey>,
  ): Query<boolean>;
  exists<const O extends ExactConstraint<O, ExistsFilterTarget<S, K, WhereOfTarget<O>>>>(
    options?: O,
  ): Query<boolean>;
  /**
   * Inserts one row and returns `{ count }`. The row is not read back.
   *
   * `onConflict: "ignore"` counts rows that were inserted. A list sums every chunk.
   */
  insert<const Allow extends readonly (keyof RowOf<S, K> & string)[]>(
    data: RequiredInsert<InsertOf<S, K>> &
      OptionalInsert<InsertOf<S, K>> &
      Partial<Pick<RowOf<S, K>, Allow[number]>>,
    options: InsertCountOptions<S, K> & { readonly allow: Allow },
  ): Write<WriteCount>;
  /**
   * Inserts one row and returns `{ count }`. The row is not read back.
   *
   * @param data - The row
   * @param options - `returning: false` drops the row
   * @returns How many rows were inserted
   */
  insert(
    data: RequiredInsert<InsertOf<S, K>> & OptionalInsert<InsertOf<S, K>>,
    options: InsertCountOptions<S, K>,
  ): Write<WriteCount>;
  /**
   * Inserts a list and returns `{ count }`. Chunks are one transaction.
   *
   * `{ allow: ["id"] }` may set `id` on a client-generator primary key.
   */
  insert(
    data: readonly (RequiredInsert<InsertOf<S, K>> &
      OptionalInsert<InsertOf<S, K>> &
      Partial<Pick<RowOf<S, K>, "id" & keyof RowOf<S, K>>>)[],
    options: InsertCountOptions<S, K> & { readonly allow: readonly ["id"] },
  ): Write<WriteCount>;
  /**
   * Inserts a list and returns `{ count }`. Chunks are one transaction.
   *
   * `onConflict: "ignore"` counts rows that were inserted. The chunks are summed.
   *
   * @param data - Rows
   * @param options - `returning: false` drops the rows
   * @returns How many rows were inserted
   */
  insert(
    data: readonly (RequiredInsert<InsertOf<S, K>> & OptionalInsert<InsertOf<S, K>>)[],
    options: InsertCountOptions<S, K>,
  ): Write<WriteCount>;
  /**
   * Inserts one row. A conflict with `onConflict: "ignore"` returns `null`.
   *
   * The row type includes `null` because the statement resolves to no row when
   * the key is already there. `returning: false` stays on the count overloads.
   */
  insert<const Allow extends readonly (keyof RowOf<S, K> & string)[]>(
    data: RequiredInsert<InsertOf<S, K>> &
      OptionalInsert<InsertOf<S, K>> &
      Partial<Pick<RowOf<S, K>, Allow[number]>>,
    options: TableInsertOptions<S, K> & { readonly allow: Allow; readonly onConflict: "ignore" },
  ): Write<Show<RowOf<S, K>> | null>;
  insert(
    data: RequiredInsert<InsertOf<S, K>> & OptionalInsert<InsertOf<S, K>>,
    options: TableInsertOptions<S, K> & { readonly onConflict: "ignore" },
  ): Write<Show<RowOf<S, K>> | null>;
  /**
   * Inserts one row. An unknown key is OKM1120. `{ allow }` may set guarded fields.
   *
   * Optional columns are optional keys, so completion lists the ones not yet written.
   */
  insert<const Allow extends readonly (keyof RowOf<S, K> & string)[]>(
    data: RequiredInsert<InsertOf<S, K>> &
      OptionalInsert<InsertOf<S, K>> &
      Partial<Pick<RowOf<S, K>, Allow[number]>>,
    options: TableInsertOptions<S, K> & { readonly allow: Allow },
  ): Write<Show<RowOf<S, K>>>;
  insert(
    data: RequiredInsert<InsertOf<S, K>> & OptionalInsert<InsertOf<S, K>>,
    options?: TableInsertOptions<S, K>,
  ): Write<Show<RowOf<S, K>>>;
  /**
   * Inserts a list in one transaction. An unknown key is OKM1120.
   *
   * `{ allow: ["id"] }` may set `id` on a client-generator primary key.
   * A row that omits `id` still takes the generator. A longer `allow` list
   * does not open `id` in this type.
   *
   * @param data - Rows. `id` is optional when `allow` is exactly `["id"]`
   * @param options - Must set `allow` to `["id"]`
   * @returns The inserted rows
   */
  insert(
    data: readonly (RequiredInsert<InsertOf<S, K>> &
      OptionalInsert<InsertOf<S, K>> &
      Partial<Pick<RowOf<S, K>, "id" & keyof RowOf<S, K>>>)[],
    options: TableInsertOptions<S, K> & { readonly allow: readonly ["id"] },
  ): Write<readonly Show<RowOf<S, K>>[]>;
  /**
   * Inserts a list in one transaction. An unknown key is OKM1120.
   *
   * Rows may carry different keys. An omitted key or an explicit `undefined` takes the
   * database default for that row; `null` stays NULL.
   */
  insert(
    data: readonly (RequiredInsert<InsertOf<S, K>> & OptionalInsert<InsertOf<S, K>>)[],
    options?: TableInsertOptions<S, K>,
  ): Write<readonly Show<RowOf<S, K>>[]>;
  /**
   * Updates matching rows, or a per-row list in one statement. `where` is required.
   *
   * `{ allow, returning: true }` returns the written rows. `{ allow }` without
   * `returning: true` returns `{ count }`. On a `versioned()` table, `version`
   * is required (D305), except `version: Version.any` with `wait: Wait.skip` and `limit`,
   * which returns the claimed rows. A miss is an empty array.
   */
  update<
    const Allow extends readonly (keyof RowOf<S, K> & string)[],
    const Opt extends WriteOptions<S, K> & { readonly allow: Allow },
  >(
    target: AllowedUpdateArg<S, K, Allow>,
    options: Opt,
  ): [Opt["returning"]] extends [true]
    ? UpdateWrite<S, K, readonly Show<RowOf<S, K>>[]>
    : [Opt["returning"]] extends [readonly (infer F)[]]
      ? [F] extends [keyof RowOf<S, K> & string]
        ? UpdateWrite<S, K, readonly Show<Pick<RowOf<S, K>, F & keyof RowOf<S, K>>>[]>
        : UpdateWrite<S, K, WriteCount>
      : UpdateWrite<S, K, WriteCount>;
  update(
    target: UpdateObject<S, K>,
    options: WriteOptions<S, K> & { readonly returning: true },
  ): UpdateWrite<S, K, readonly Show<RowOf<S, K>>[]>;
  update<const R extends readonly (keyof RowOf<S, K> & string)[]>(
    target: UpdateObject<S, K>,
    options: WriteOptions<S, K> & { readonly returning: R },
  ): UpdateWrite<S, K, readonly Show<Pick<RowOf<S, K>, R[number]>>[]>;
  update(target: UpdateObject<S, K>, options?: WriteOptions<S, K>): UpdateWrite<S, K, WriteCount>;
  update(
    target: UpdateList<S, K>,
    options: WriteOptions<S, K> & { readonly returning: true },
  ): UpdateWrite<S, K, readonly Show<RowOf<S, K>>[]>;
  update<const R extends readonly (keyof RowOf<S, K> & string)[]>(
    target: UpdateList<S, K>,
    options: WriteOptions<S, K> & { readonly returning: R },
  ): UpdateWrite<S, K, readonly Show<Pick<RowOf<S, K>, R[number]>>[]>;
  update(target: UpdateList<S, K>, options?: WriteOptions<S, K>): UpdateWrite<S, K, WriteCount>;
  update<
    const T extends ExactConstraint<
      T,
      | UpdateFilterTarget<S, K, WhereOfTarget<T>, SetOfTarget<T>>
      | VersionAnyArg<S, K, WhereOfTarget<T>, SetOfTarget<T>>
    >,
    const Opt extends WriteOptions<S, K> | undefined = undefined,
  >(
    target: T & OneVersion<T>,
    options?: Opt,
  ): [T] extends [{ readonly version: VersionAny }]
    ? UpdateWrite<S, K, readonly ClaimedRow<S, K, Opt>[]>
    : [Opt] extends [{ readonly returning: true }]
      ? UpdateWrite<S, K, readonly Show<RowOf<S, K>>[]>
      : UpdateWrite<S, K, WriteCount>;
  /**
   * `version: "any"` with `{ allow }` naming a guarded column.
   *
   * Later than the integer `{ allow }` overload, so a numeric version does
   * not build this constraint.
   */
  update<
    const Allow extends readonly (keyof RowOf<S, K> & string)[],
    const T extends ExactConstraint<
      T,
      VersionAnyAllowArg<S, K, WhereOfTarget<T>, SetOfTarget<T>, Allow>
    >,
    const Opt extends WriteOptions<S, K> & { readonly allow: Allow },
  >(
    target: T & OneVersion<T>,
    options: Opt,
  ): UpdateWrite<S, K, readonly ClaimedRow<S, K, Opt>[]>;
  /**
   * Last signature, so `Parameters` reads {@link UpdateObject}.
   *
   * The third argument is required, so a call matches an earlier overload.
   * That object is the same type an earlier overload accepts, so a helper
   * can pass it back, including through a generic table name. The list form
   * stays on {@link UpdateList}. A generic exact constraint collapses to
   * `Record<string, never>` and a helper then rejects a valid update.
   */
  update(
    target: UpdateObject<S, K>,
    options: WriteOptions<S, K> | undefined,
    _parameters: 0,
  ): UpdateWrite<S, K, WriteCount>;
  /**
   * Deletes matching rows. `where` is required unless `.all(reason)` is used.
   *
   * The result is `{ count }`. `{ returning: true }` returns every deleted row, and
   * `{ returning: ["id", "title"] }` returns those fields, as `update` does.
   * `limit` deletes at most that many matching rows, with no order.
   */
  delete(
    target: DeleteTarget<S, K>,
    options: DeleteOptions<S, K> & { readonly returning: true },
  ): Write<readonly Show<RowOf<S, K>>[]>;
  delete<const R extends readonly (keyof RowOf<S, K> & string)[]>(
    target: DeleteTarget<S, K>,
    options: DeleteOptions<S, K> & { readonly returning: R },
  ): Write<readonly Show<Pick<RowOf<S, K>, R[number]>>[]>;
  delete(
    target: DeleteTarget<S, K>,
    options?: DeleteOptions<S, K> & { readonly returning?: false },
  ): Write<WriteCount>;
  delete<const T extends ExactConstraint<T, DeleteFilterTarget<S, K, WhereOfTarget<T>>>>(
    target: T,
    options: DeleteOptions<S, K> & { readonly returning: true },
  ): Write<readonly Show<RowOf<S, K>>[]>;
  delete<
    const T extends ExactConstraint<T, DeleteFilterTarget<S, K, WhereOfTarget<T>>>,
    const R extends readonly (keyof RowOf<S, K> & string)[],
  >(
    target: T,
    options: DeleteOptions<S, K> & { readonly returning: R },
  ): Write<readonly Show<Pick<RowOf<S, K>, R[number]>>[]>;
  delete<const T extends ExactConstraint<T, DeleteFilterTarget<S, K, WhereOfTarget<T>>>>(
    target: T,
    options?: DeleteOptions<S, K> & { readonly returning?: false },
  ): Write<WriteCount>;
  /**
   * Rows below `id`, walking the table's self-relation.
   *
   * One statement. A row already seen is not entered again, so a cycle in the
   * data returns. A missing id returns no rows. `where` and a preset filter
   * the rows that come back. Tenancy and the active set apply at every step.
   */
  descendants<
    const O extends TreePlainOptions<S, K, WhereOfTarget<O>, OrderOfTarget<O>> & {
      readonly limit: number;
    },
  >(
    id: unknown,
    options: O,
  ): TreeQuery<readonly ResultRow<S, K, O>[]>;
  descendants<
    const O extends ExactConstraint<
      O,
      TreeFilterOptions<S, K, WhereOfTarget<O>, OrderOfTarget<O>> & { readonly limit: number }
    >,
  >(
    id: unknown,
    options: O,
  ): TreeQuery<readonly ResultRow<S, K, O>[]>;
  descendants<const O extends TreePlainOptions<S, K, WhereOfTarget<O>, OrderOfTarget<O>>>(
    id: unknown,
    options: O,
  ): Unbounded<S, "find", TreeQuery<readonly ResultRow<S, K, O>[]>>;
  /**
   * `id` alone when `limits.find` is set. The walk uses that default.
   *
   * Not first: a call that passes options, including `as never`, matches an
   * earlier overload. Not last: excess-property errors stay on the options
   * object. Without `limits.find` this signature takes a second argument of
   * `never`, so a bare `descendants(id)` stays an error (same shape as find).
   */
  descendants(
    id: unknown,
    ...args: BareArgs<S, "find">
  ): Defaults<S, "find"> extends true
    ? TreeQuery<readonly ResultRow<S, K, Record<string, never>>[]>
    : never;
  descendants<
    const O extends ExactConstraint<O, TreeFilterOptions<S, K, WhereOfTarget<O>, OrderOfTarget<O>>>,
  >(
    id: unknown,
    options: O,
  ): Unbounded<S, "find", TreeQuery<readonly ResultRow<S, K, O>[]>>;
  /** Rows above `id`. The options match {@link TableApi.descendants}. */
  ancestors<
    const O extends TreePlainOptions<S, K, WhereOfTarget<O>, OrderOfTarget<O>> & {
      readonly limit: number;
    },
  >(
    id: unknown,
    options: O,
  ): TreeQuery<readonly ResultRow<S, K, O>[]>;
  ancestors<
    const O extends ExactConstraint<
      O,
      TreeFilterOptions<S, K, WhereOfTarget<O>, OrderOfTarget<O>> & { readonly limit: number }
    >,
  >(
    id: unknown,
    options: O,
  ): TreeQuery<readonly ResultRow<S, K, O>[]>;
  ancestors<const O extends TreePlainOptions<S, K, WhereOfTarget<O>, OrderOfTarget<O>>>(
    id: unknown,
    options: O,
  ): Unbounded<S, "find", TreeQuery<readonly ResultRow<S, K, O>[]>>;
  /**
   * `id` alone when `limits.find` is set. Matches {@link TableApi.descendants}.
   */
  ancestors(
    id: unknown,
    ...args: BareArgs<S, "find">
  ): Defaults<S, "find"> extends true
    ? TreeQuery<readonly ResultRow<S, K, Record<string, never>>[]>
    : never;
  ancestors<
    const O extends ExactConstraint<O, TreeFilterOptions<S, K, WhereOfTarget<O>, OrderOfTarget<O>>>,
  >(
    id: unknown,
    options: O,
  ): Unbounded<S, "find", TreeQuery<readonly ResultRow<S, K, O>[]>>;
  /**
   * Sets a to-many relation to exactly `ids`.
   *
   * Two statements in one transaction: a lock on the parent, then the write.
   * A join table gains and loses link rows. A nullable foreign
   * key is set or cleared, and the related row stays. A link that would have
   * to delete a row is refused. Duplicate ids count once. An id that is not
   * in the related table is `not_found`, and nothing is written.
   */
  sync(
    id: unknown,
    relation: ToManyName<S, K>,
    ids: readonly unknown[],
    options?: SyncOptions,
  ): SyncHandle;
} & (S["~byName"][K] extends { readonly "~watch": true } ? WatchOps<S, K> : unknown) &
  (S["~byName"][K] extends { readonly "~archive": true } ? ArchiveOps<S, K, L> : unknown) &
  PresetApi<S, K, L> &
  TableExtras<S, K>;

/**
 * One method per preset the table or its traits declare.
 *
 * Each takes the preset's own arguments and returns the table handle with the
 * preset applied, so calls chain: `tasks.pending().ownedBy(userId).find({})`.
 * A table without presets adds nothing.
 */
type PresetApi<
  S extends QuerySchema,
  K extends keyof S["~byName"] & string,
  L,
> = S["~byName"][K] extends { readonly "~presets": infer P }
  ? {
      readonly [N in keyof P & string]: P[N] extends (...all: infer All) => unknown
        ? All extends readonly [unknown, ...infer A]
          ? (...args: A) => TableApi<S, K, L>
          : never
        : never;
    }
  : unknown;

/**
 * `[Symbol.asyncDispose]` when `Symbol` defines it.
 *
 * The check stays in the built declaration. A consumer `lib` without
 * `asyncDispose` does not see the method, including with `skipLibCheck` off.
 */
type IfAsyncDisposable<S> = S extends { readonly asyncDispose: infer D }
  ? D extends symbol
    ? { [K in D]: () => Promise<void> }
    : object
  : object;

/** Tenant key, when the schema set column tenancy. */
type TenantKeyOf<S> = S extends { readonly tenancy: { readonly key: infer K extends string } }
  ? K
  : never;

/** What `for()` takes for a tenant key: a number for `int`, a string for the other key types. */
type TenantValueOf<S> = S extends { readonly tenancy: { readonly type: "integer" } }
  ? number
  : string;

/** Tables that stay off the root client because they carry the tenant key. */
type ScopedName<S extends QuerySchema> =
  TenantKeyOf<S> extends never
    ? never
    : {
        readonly [K in keyof S["~byName"] & string]: S["~byName"][K] extends {
          readonly "~global": string;
        }
          ? never
          : K;
      }[keyof S["~byName"] & string];

/** Tables on the root client. Global tables stay. Tenant tables need `for()`. */
type RootName<S extends QuerySchema> = Exclude<keyof S["~byName"] & string, ScopedName<S>>;

/** Options of `tx()` (spec §15). */
export type TxOptions = {
  /** Isolation level. The database default when omitted. Only the outermost `tx()` takes it. */
  readonly isolation?: "read committed" | "repeatable read" | "serializable";
  /**
   * How many times to run the callback again after a serialization failure or a
   * deadlock. Each run is a fresh transaction. Other errors, `cancelled` and
   * `outcome_unknown` are never retried. Only the outermost `tx()` takes it.
   */
  readonly retry?: number;
  /** A {@link Duration} for the whole transaction, retries included. The call fails as `timeout`. */
  readonly timeout?: Duration;
  /** Aborts the transaction and rolls it back. The call fails as `cancelled`. */
  readonly signal?: AbortSignal;
  /**
   * What to do when the connection is lost after COMMIT was sent. Only the outermost `tx()` takes it.
   *
   * Omitted throws `outcome_unknown` (OKM1401). `LostCommit.resolve` asks the primary on a
   * connection of its own, at the cost of one extra round trip per transaction that wrote something:
   * `committed` returns the callback's result, `rolled_back` throws the failure the lost connection was,
   * and a transaction the server cannot settle is still `outcome_unknown`. `LostCommit.unknown` turns
   * a connect default off for this call.
   */
  readonly onLostCommit?: LostCommitMode;
};

/** What the callback of a batch gets back: one result per operation, in order. */
type BatchResults<Ops extends readonly unknown[]> = {
  -readonly [I in keyof Ops]: Awaited<Ops[I]>;
};

/**
 * Tables of a client: the root client leaves tenant tables out. A flag, not a name list,
 * because a name list as a type argument costs one instantiation per table on every
 * use of the client (D176).
 */
type TxNames<S extends QuerySchema, Root extends boolean> = Root extends true
  ? RootName<S>
  : keyof S["~byName"] & string;

/**
 * `tx` and `batch`, on the root client, a scoped client, and the client a transaction hands out.
 *
 * @typeParam S - Connected schema
 * @typeParam Root - True on the root client, whose tenant tables need `for()` first
 */
type TxApi<S extends QuerySchema, Root extends boolean> = {
  /**
   * Runs `fn` in a transaction on one reserved connection of the primary.
   *
   * The callback gets a client with the same tables, presets, tenancy and archive
   * handling. It commits when `fn` resolves and rolls back when it throws. Inside a
   * transaction this is a savepoint on the same connection.
   */
  tx<T>(fn: (t: TxClient<S, Root>) => Promise<T>): Promise<T>;
  tx<T>(options: TxOptions, fn: (t: TxClient<S, Root>) => Promise<T>): Promise<T>;
  /**
   * Runs writes as one atomic unit on the primary. Results come back in order.
   *
   * A failure rolls everything back and the error carries `batchIndex`. Inside a
   * transaction it runs on a savepoint, so the transaction survives a failure.
   */
  batch<const Ops extends readonly Omit<Write<unknown>, "all">[]>(
    ops: Ops,
    options?: CallOptions,
  ): Promise<BatchResults<Ops>>;
};

/**
 * The client the callback of `tx()` gets.
 *
 * Its tables take row locks on `find`. It has no `close` and no `for()`: scope the
 * client before calling `tx()`.
 *
 * @typeParam S - Connected schema
 * @typeParam Root - True on the root client, whose tenant tables need `for()` first
 */
export type TxClient<S extends QuerySchema, Root extends boolean = false> = {
  readonly [K in TxNames<S, Root>]: TableApi<S, K, LockOptions>;
} & {
  /** Looks up a table by name. An unknown name is OKM1120. */
  table<K extends TxNames<S, Root>>(name: K): TableApi<S, K, LockOptions>;
  /**
   * Runs `fn` after the outermost transaction commits.
   *
   * It never runs on rollback. Callbacks run in order. An error in one is reported to
   * an observer's `onError` and never changes the commit result.
   */
  afterCommit(fn: () => void | Promise<void>): void;
  /**
   * Takes a transaction-level advisory lock. It is released at commit or rollback.
   *
   * A string is hashed; a number or bigint is the key itself. With `wait: Wait.skip` the call
   * does not wait: it resolves `true` when it took the lock and `false` when another session
   * holds it. There is no session-level lock: it would outlive the transaction on a pooled connection.
   */
  advisoryLock(
    key: string | number | bigint,
    options: CallOptions & { readonly wait: { readonly "~wait": "skip" } },
  ): Promise<boolean>;
  /**
   * Takes a transaction-level advisory lock. It is released at commit or rollback.
   *
   * A string is hashed; a number or bigint is the key itself. `timeout` bounds the wait.
   * `wait: Wait.nowait` does not wait: it fails at once, kind `lock_timeout`, when another session holds the lock.
   */
  advisoryLock(
    key: string | number | bigint,
    options?: CallOptions & { readonly wait?: { readonly "~wait": "nowait" } },
  ): Promise<void>;
  /**
   * `pg_notify` on this transaction.
   *
   * The payload is empty. A rollback sends nothing. The channel is a string
   * of at most 63 bytes.
   */
  notify(channel: string): Promise<void>;
  /** Like `use()` on the root client. It returns a transaction client on the same connection. */
  use(feature: ClientFeature): TxClient<S, Root>;
} & TxApi<S, Root>;

/** A view field: its column name in camel case, as the client publishes it. */
type CamelName<N extends string> = N extends `_${infer Rest}`
  ? CamelName<Rest>
  : N extends `${infer Head}_${infer Tail}`
    ? `${Head}${Capitalize<CamelName<Tail>>}`
    : N;

/** One view column's TypeScript value. A column with no declared type stays text. */
type ViewField<Col> = Col extends { readonly value: infer V; readonly nullable: infer N }
  ? [N] extends [false]
    ? V
    : V | null
  : string | null;

/** One view row. Nullability comes from the declaration. PostgreSQL does not store it. */
type ViewRow<D> = D extends {
  readonly "~columns"?: infer C extends readonly { readonly name: string }[];
}
  ? { readonly [Col in C[number] as CamelName<Col["name"]>]: ViewField<Col> }
  : never;

/** Options `find` and `one` take on a view. */
type ViewReadOptions<Row> = CallOptions & {
  readonly where?: FieldWhere<Row>;
  readonly select?: readonly (keyof Row & string)[];
  readonly orderBy?: OrderBy<Row>;
  readonly limit?: number;
};

/** The read-only handle `db.views` holds for one view. */
type ViewApi<Row> = {
  find<const O extends ViewReadOptions<Row> & { readonly limit: number }>(
    options: O,
  ): FindRead<
    readonly Show<Selected<Row, O extends { readonly select: infer Sel } ? Sel : undefined>>[]
  >;
  find<const O extends ViewReadOptions<Row>>(
    options: O,
  ): {
    all(
      reason: string,
    ): FindRead<
      readonly Show<Selected<Row, O extends { readonly select: infer Sel } ? Sel : undefined>>[]
    >;
  };
  one<const O extends ViewReadOptions<Row>>(
    options?: O,
  ): OneRead<Show<
    Selected<Row, O extends { readonly select: infer Sel } ? Sel : undefined>
  > | null>;
  count(options?: CallOptions & { readonly where?: FieldWhere<Row> }): Query<number>;
  exists(options?: CallOptions & { readonly where?: FieldWhere<Row> }): Query<boolean>;
};

/**
 * `refresh()` on a materialized view.
 *
 * No arguments. It runs `REFRESH MATERIALIZED VIEW`, with `CONCURRENTLY` when
 * the view declares `refresh: "concurrently"`. It is a write, so it uses the
 * primary. It is not tenant-scoped: a scoped client still refreshes the whole view.
 */
type MaterializedViewApi<Row> = ViewApi<Row> & {
  refresh(): Promise<void>;
};

/** `db.views`, typed from `schema({ views })`. Absent when the schema declares none. */
type ViewsClient<S> = S extends { readonly "~views": infer V extends readonly unknown[] }
  ? {
      readonly views: {
        readonly [
          D in V[number] as D extends { readonly name: infer N extends string }
            ? CamelName<N>
            : never
        ]: D extends { readonly "~kind": "materialized" }
          ? MaterializedViewApi<Show<ViewRow<D>>>
          : ViewApi<Show<ViewRow<D>>>;
      };
    }
  : unknown;

/**
 * `with()` on a client opened with `connect({ session })`.
 *
 * Absent when the connection declared no session settings.
 *
 * @typeParam C - The `sessionSettings()` value, or `undefined`
 * @typeParam S - Connected schema
 * @typeParam Root - True on the root client. `with()` returns the same kind of client
 */
type SettingsOf<C> = C extends SessionContext<infer M> ? M : SettingMap;

/**
 * The session type `schema({ session })` carries, or `undefined`. It is the default session of
 * `connect` and `testing()`.
 *
 * @typeParam S - Schema
 */
export type SchemaSessionOf<S> = S extends { readonly "~session": infer C extends SessionContext }
  ? C
  : undefined;

type SessionMethods<C, S extends QuerySchema, Root extends boolean> = {
  /**
   * Opens a client that sets these values before each unit of work.
   *
   * One `set_config(..., true)` statement is the first statement of the
   * transaction. Every required key is required here. Later calls add to
   * the earlier ones. It composes with `for()` and `unscoped()` in any order.
   *
   * @param values - Setting key to value
   */
  with(
    values: SessionValues<SettingsOf<C>>,
  ): Root extends true ? Connected<S, C> : ScopedClient<S, C>;
  /**
   * Runs one read statement the operator typed, on a client opened with `connect({ readOnly })`.
   *
   * It runs `READ ONLY`, as the session role with the client's tenant and settings, and is rolled
   * back. A second statement, and anything that writes, is OKM1713. Cells are the driver's text.
   * `.sensitive()` is not applied to them. A client without `readOnly` is OKM1120.
   *
   * A column or composite tenancy cannot filter the text, so there it runs only on
   * `unscoped(reason)` and reads every tenant. The root client and `for()` are OKM1702.
   *
   * @param text - One `SELECT`, `WITH`, `VALUES`, or `TABLE` statement
   * @param options - `limit` is the most rows returned, 1000 when absent
   */
  readSql(text: string, options?: { readonly limit?: number }): Promise<ReadSqlResult>;
  /**
   * Runs one write the operator typed, on a client opened with `connect({ writeSql: true })`.
   *
   * It runs as the session role with the client's tenant and settings, in a transaction of its own.
   * The text is not checked against the schema: `onWrite` gets no keys, a trait does not act, and
   * nothing is validated. Triggers and policies run. Any other statement, a second one, a `WITH`
   * that writes, and a call that could change the role or the tenant are OKM1714.
   *
   * Under `rlsTenancy` it runs on `for()` only. A column or composite tenancy cannot filter the
   * text, so there it runs only on `unscoped(reason)` and writes every tenant.
   *
   * @param text - One `INSERT`, `UPDATE`, `DELETE`, or `MERGE` (PostgreSQL 17 and later)
   * @param options - `reason` is required. `preview` rolls back. `expect` is the count to commit
   */
  writeSql(text: string, options: WriteSqlOptions): Promise<WriteSqlResult>;
};

/** Options of `writeSql()`. */
export type WriteSqlOptions = {
  /**
   * Why this write runs. It goes where the reason of `trusted()` goes: `hatches.trusted`, a call
   * guard, the safety rules, and the write observer's `tag`.
   */
  readonly reason: string;
  /** Run the statement, report what it did, and roll it back. */
  readonly preview?: boolean;
  /** The most rows returned, 1000 when absent. The write is not limited by it. */
  readonly limit?: number;
  /**
   * The count the write has to change, a whole number from 0 up, as a preview gave it in
   * `affected`. Another count is OKM1714 with reason `expect`, and the write is rolled back before
   * the commit. `.expect(n)` on a table write differs: outside `tx()` it throws after the commit.
   *
   * An equal count does not prove that they are the same rows. Not with `preview: true`.
   */
  readonly expect?: number;
};

/** What `writeSql()` returns. */
export type WriteSqlResult = {
  readonly command: "insert" | "update" | "delete" | "merge";
  /** Rows the statement changed, past the limit too. */
  readonly affected: number;
  /** False for a preview, which was rolled back. */
  readonly committed: boolean;
  /** Names of the `RETURNING` columns. Empty when the statement has none. */
  readonly columns: readonly string[];
  /** Each returned row in column order, as driver text. SQL `NULL` is `null`. */
  readonly rows: readonly (readonly (string | null)[])[];
  /** True when the statement returned more rows than the limit. */
  readonly truncated: boolean;
};

/** What `readSql()` returns. */
export type ReadSqlResult = {
  readonly columns: readonly string[];
  /** Each row in column order, as driver text. SQL `NULL` is `null`. */
  readonly rows: readonly (readonly (string | null)[])[];
  /** True when the statement had more rows than the limit. */
  readonly truncated: boolean;
};

/** A client whose tables are already inside one tenant or an unscoped reason. */
type ScopedClient<S extends QuerySchema, C = undefined> = {
  readonly [K in keyof S["~byName"] & string]: TableApi<S, K>;
} & {
  /** Looks up a table by name. An unknown name is OKM1120. */
  table<K extends keyof S["~byName"] & string>(name: K): TableApi<S, K>;
  /** Closes the pool when this client opened it. */
  close(): Promise<void>;
  /** Resolves when the dialect and `requires` checks have finished. */
  readonly connected: Promise<void>;
  /** The adapter's frozen capability flags. */
  readonly capabilities: DriverCapabilities;
  /** Like `use()` on the root client. It keeps the tenant or the unscoped reason. */
  use(feature: ClientFeature): ScopedClient<S, C>;
  /**
   * What the pool's named statements did. Experimental.
   *
   * Counters only. A pool without `prepared: named()` reports mode `unnamed` and zeros.
   */
  statements(): Promise<StatementsReport>;
} & TxApi<S, false> &
  ViewsClient<S> &
  (C extends undefined ? unknown : SessionMethods<C, S, false>) &
  IfAsyncDisposable<typeof Symbol>;

/** `for` and `unscoped` on a schema that set tenancy. */
type ScopeMethods<S extends QuerySchema, C> =
  TenantKeyOf<S> extends never
    ? object
    : {
        /**
         * Opens a client bound to one tenant.
         *
         * The value is the scope. Insert fills it. Reads and writes filter on it.
         * Input cannot set it.
         *
         * @param input - The tenant key and its value
         */
        for(input: { readonly [K in TenantKeyOf<S>]: TenantValueOf<S> }): ScopedClient<S, C>;
        /**
         * Opens a client with no tenant predicate.
         *
         * The reason is stored and shown by `inspect()`. Insert still needs `for()`.
         *
         * @param reason - Why this client leaves the tenant scope
         */
        unscoped(reason: string): ScopedClient<S, C>;
      };

/**
 * A client typed by its own schema.
 *
 * @typeParam S - Connected schema
 * @typeParam C - The `connect({ session })` value, which adds `with()`
 */
export type Connected<S extends QuerySchema, C = undefined> = {
  readonly [K in RootName<S>]: TableApi<S, K>;
} & {
  /** Looks up a table by name. A tenant table on the root client is OKM1701. */
  table<K extends RootName<S>>(name: K): TableApi<S, K>;
  /**
   * Closes the pool when this client opened it.
   *
   * A second call waits on the same close. A client that adopted a pool
   * resolves without closing it.
   */
  close(): Promise<void>;
  /** Resolves when the dialect and `requires` checks have finished. */
  readonly connected: Promise<void>;
  /** The adapter's frozen capability flags. */
  readonly capabilities: DriverCapabilities;
  /**
   * Derives a client from a feature value. The original client is unchanged.
   *
   * `db.use(guarded(fn))` opens a client that asks `fn` before each call builds a
   * statement. `fn` gets `{ kind, method, table, scope }` and refuses by throwing.
   * `scope` is present when the client has a tenant, an unscoped reason, or, for
   * typed raw, a trusted reason. It runs when the method is called, so a refused
   * write never reaches validation, planning, or the pool. What it throws reaches
   * the caller unchanged. A guard that returns a promise is OKM1121. `for()`,
   * `unscoped()`, `with()`, `tx()`, presets, and a second `use(guarded(...))` keep
   * it, and each shows its own scope. It does not guard handles taken from the
   * client it came from. `onQuery`, `onWrite`, and `observe` still only observe.
   *
   * @param feature - The value a feature function returns, for example `guarded(fn)` from `okmodel/calls`
   */
  use(feature: ClientFeature): Connected<S, C>;
  /**
   * What the pool's named statements did. Experimental.
   *
   * Counters only. A pool without `prepared: named()` reports mode `unnamed` and zeros.
   */
  statements(): Promise<StatementsReport>;
} & TxApi<S, true> &
  ScopeMethods<S, C> &
  ViewsClient<S> &
  (C extends undefined ? unknown : SessionMethods<C, S, true>) &
  IfAsyncDisposable<typeof Symbol>;

/**
 * A catalog `okm build` wrote.
 *
 * `connect` trusts it through `loadTrustedCatalog` when the database hash differs.
 */
export type CatalogArtifact = {
  readonly text: string;
  readonly hash: string;
};

/** `connect` options shared by the Postgres drivers. */
export type ConnectOptions<S extends QuerySchema, C = undefined, D extends Limits = Limits> = {
  readonly schema: S;
  /**
   * Direct or session URL for `LISTEN` when the pool connects through a pooler.
   *
   * A string is the URL. `{ url, ssl }` sets TLS for that socket alone.
   * Absent, `watch` uses the URL passed to `connect` when that target is a string.
   * For a Neon pooled host it drops `-pooler`, and for a Supabase pooler it turns
   * port 6543 into 5432. Any other transaction pooler needs this option to push.
   */
  readonly listen?:
    | string
    | {
        readonly url: string;
        readonly ssl?: import("./connect-options.js").SslOption;
      };
  /**
   * Transaction-local session settings from `okmodel/session`.
   *
   * Adds `db.with()`. Postgres only.
   */
  readonly session?: C;
  /**
   * Opens a client that only reads. Needs `session`.
   *
   * Every unit is one `READ ONLY` transaction, and writes, raw SQL, `call()`, `listen`, and
   * `watch` are refused before SQL (OKM1711). `true` is for a login that row-level security
   * already binds. `{ role }` names the reporting role in SQL: this client uses it in place of the
   * session's role, so the login may have `BYPASSRLS`. `readSql()` is its one SQL path.
   */
  readonly readOnly?: boolean | { readonly role: string };
  /**
   * Lets this client call `writeSql()`, which runs one write an operator typed. Needs `session`, and
   * does not go with `readOnly`.
   */
  readonly writeSql?: boolean;
  /**
   * Build artifact. When set, its hash is the code's catalog hash.
   * The JSON is checked only when the database hash differs.
   */
  readonly catalog?: CatalogArtifact;
  /**
   * Directory of `catalog.hash` and `catalog.json`.
   *
   * When omitted, `connect` reads `.okm` under the process cwd if that hash file exists.
   * The hash file is the fast path. A mismatch then reads `catalog.json` once
   * per process and does not rebuild the catalog from the schema.
   */
  readonly catalogDir?: string;
  readonly logger?: {
    error?(entry: { readonly code: string; readonly summary: string }): void;
  };
  readonly errors?: {
    /**
     * Statuses for {@link OkmError.toHttp}.
     *
     * `toHttp()` uses these when the caller does not pass statuses.
     * `toHttp(statuses)` replaces them for that call.
     */
    readonly http?: import("../contracts/error.js").ErrorStatuses;
    /**
     * When `true`, a mapped error keeps bound parameters on `cause` and
     * stores row values for `values()`. Off unless set. A `.sensitive()`
     * column stays redacted either way.
     */
    readonly includeValues?: boolean;
  };
  /**
   * Fail `connect` when `okm_meta` has no catalog hash (OKM1520).
   *
   * Omitted, a database with no recorded hash skips the drift check so an
   * existing database can adopt OKModel. Set this on a production connection.
   * The target name and `NODE_ENV` do not turn it on.
   */
  readonly requireMeta?: boolean;
  /**
   * Replaces a built-in client generator by name.
   *
   * `uuidv4`, `uuidv7`, and `okid` are the names. A custom function passed to
   * `.default()` is not replaced. Tests use this for deterministic ids.
   */
  readonly generators?: import("../contracts/generator.js").IdGenerators;
  readonly signal?: AbortSignal;
  /**
   * Bounds only the startup check: the first read-only probe `connect` runs before the client is
   * used. It does not bound later calls. A call's deadline is `timeout` on that call, or
   * `timeouts.statement`. A {@link Duration}.
   */
  readonly timeout?: Duration;
  /**
   * How long a pool connection may sit idle. A {@link Duration}. `0` keeps idle connections until
   * the pool closes. Omitted means the driver default.
   */
  readonly idleTimeout?: Duration;
  /** Ceilings. Each value is a {@link Duration}. See {@link Timeouts}. */
  readonly timeouts?: TimeoutInput;
  /** Observers of notices, transactions and errors. They cannot change a query (spec §18). */
  readonly observe?: readonly Hookm[];
  /**
   * Defaults for every `tx()`.
   *
   * `onLostCommit: LostCommit.resolve` settles a transaction whose connection was lost after COMMIT
   * was sent by asking the primary (see {@link TxOptions.onLostCommit}). A driver that cannot ask
   * refuses it here (OKM1131).
   */
  readonly tx?: { readonly onLostCommit?: LostCommitMode };
  /** Low-level write observer from `writeObserver()` (`okm.observe/1`). See `docs/observer-events.md`. */
  readonly onWrite?: import("./observe.js").WriteObserver;
  /**
   * Plan-time warning slot from `okmodel/warnings`.
   *
   * Absent, a read does not report OKM2xxx advice.
   */
  readonly warnings?: (
    schema: QuerySchema,
    call: ReadCall,
    stack?: string,
    done?: ReadDone,
  ) => void;
  /** Per-statement observer from `queryObserver()` (`okm.observe/1`). See `docs/observer-events.md`. */
  readonly onQuery?: import("./observe.js").QueryObserver;
  /**
   * Default limits for reads that state neither `limit` nor `.all(reason)`.
   *
   * Absent, nothing changes. See {@link Limits}.
   */
  readonly limits?: D;
};

/** The `limits` of a client that set none. */
export type NoLimits = Record<never, never>;

/**
 * The schema type of a client whose `connect({ limits })` names keys. A client
 * with no keys keeps `S`, so its types are the ones the schema alone gives.
 *
 * @typeParam S - Schema
 * @typeParam D - The `limits` literal
 */
export type Bounded<S extends QuerySchema, D extends Limits> = NoLimits extends D
  ? S
  : S & { readonly "~limits": D };

/**
 * What `connect({ timeouts })` accepts. Each value is a {@link Duration}.
 *
 * Parsed to milliseconds before a pool opens. {@link Timeouts} is that parsed form.
 */
export type TimeoutInput = {
  readonly acquire?: Duration;
  readonly statement?: Duration;
  readonly transaction?: Duration;
  readonly idleInTransaction?: Duration;
};

/** Ceilings from `connect({ timeouts })`, in milliseconds, after parsing. Each key is optional. */
export type Timeouts = DriverTimeouts;

/** What an observer's `onTransaction` hears. `depth` is 0 for the transaction and 1 and up for savepoints. */
export type TransactionEvent = {
  readonly phase: "start" | "commit" | "rolled_back";
  readonly depth: number;
  /**
   * Set when the connection was lost after COMMIT was sent and the server settled it
   * (`onLostCommit: LostCommit.resolve`): `committed` on a `commit` phase, `rolled_back` on a
   * `rolled_back` phase. Absent on every other event, including one whose outcome stayed unknown.
   */
  readonly resolved?: "committed" | "rolled_back";
};

/**
 * A read-only observer (spec §18).
 *
 * Events only. An error a hook throws is dropped and never reaches the call.
 */
export type Hookm = {
  /** A server notice, such as `RAISE NOTICE`. */
  onNotice?(notice: Notice): void;
  /** A transaction or batch starts, commits, or rolls back. */
  onTransaction?(event: TransactionEvent): void;
  /** An error the runtime could not give to a caller, such as one from an `afterCommit` callback. */
  onError?(error: unknown): void;
};
