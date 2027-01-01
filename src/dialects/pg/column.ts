/**
 * Column builder shared by every Postgres type.
 *
 * Modifiers allocate a new builder when called. Importing this module does
 * not build a codec table. `.validate()` stores rules and does not run them.
 */

import { referentialAction, type ReferentialAction } from "../../contracts/catalog/action.js";
import type {
  CatalogObject,
  Namespace,
  Provenance,
  SeriesDefinition,
} from "../../contracts/catalog/types.js";
import { readClientGenerator, type ClientFill } from "../../contracts/generator.js";
import type { ValidateFeature } from "../../contracts/feature.js";
import { printedIdentifier } from "../../contracts/catalog/identifier.js";
import { readArray, writeArray } from "./array-literal.js";
import { closedKeys, readTag, refuseValue } from "../../contracts/option.js";
import { compositeMark, rangeMark, tagComposite } from "./column-mark.js";
import type { Cond, ImmutableExpr } from "./expr/index.js";
import { callMark } from "./fn/call-mark.js";
import { definition, rejected } from "./misuse.js";
import { quoteLiteral } from "./quote.js";
import type { SeriesDraft } from "./series-counter.js";
import { filled, isSqlText } from "./sql-text.js";
import type { ColumnHandle, SqlText } from "./table.js";
import type { TimeCodec, TimeMode, TimeSpec } from "./time.js";

/** What `.generated()` accepts. A stable or volatile helper is a compile error. */
type GeneratedSource = ImmutableExpr | SqlText | Cond;

/**
 * `onDelete` as an action, or a column list for `set null` and `set default`.
 *
 * The column list is PostgreSQL 15 and is accepted on delete only.
 */
export type DeleteAction =
  | ReferentialAction
  | { readonly action: "set null" | "set default"; readonly columns: readonly string[] };

/** Flags that decide the row, insert, and update shapes of one column. */
export type ColumnFlags = {
  readonly nullable: boolean;
  readonly hasDefault: boolean;
  readonly generated: boolean;
  readonly guarded: boolean;
  readonly hidden: boolean;
  readonly omitWrite: boolean;
  /** Absent from update. Insert still follows {@link InsertKind}. */
  readonly omitUpdate: boolean;
};

/** Flags for a required column with no default. */
export type PlainFlags = {
  readonly nullable: false;
  readonly hasDefault: false;
  readonly generated: false;
  readonly guarded: false;
  readonly hidden: false;
  readonly omitWrite: false;
  readonly omitUpdate: false;
};

/** Flags for {@link id} when the database fills the value. Insert and update omit it. */
export type IdFlags = {
  readonly nullable: false;
  readonly hasDefault: true;
  readonly generated: false;
  readonly guarded: true;
  readonly hidden: false;
  readonly omitWrite: true;
  readonly omitUpdate: true;
};

/**
 * Flags for {@link id} with `supplied: true`.
 *
 * Insert requires the value. Update omits it.
 */
export type IdSuppliedFlags = {
  readonly nullable: false;
  readonly hasDefault: false;
  readonly generated: false;
  readonly guarded: false;
  readonly hidden: false;
  readonly omitWrite: false;
  readonly omitUpdate: true;
};

/** Flags for {@link identity}. The database fills the value. */
export type IdentityFlags = {
  readonly nullable: false;
  readonly hasDefault: true;
  readonly generated: false;
  readonly guarded: false;
  readonly hidden: false;
  readonly omitWrite: true;
  readonly omitUpdate: true;
};

/** Flags for `generated: "byDefault"`. Insert may pass the value. */
export type ByDefaultIdentityFlags = {
  readonly nullable: false;
  readonly hasDefault: true;
  readonly generated: false;
  readonly guarded: false;
  readonly hidden: false;
  readonly omitWrite: false;
  readonly omitUpdate: true;
};

/** Flags for a sequence column. Insert may omit it. Update never writes it. */
export type SequenceFlags = {
  readonly nullable: false;
  readonly hasDefault: true;
  readonly generated: false;
  readonly guarded: false;
  readonly hidden: false;
  readonly omitWrite: false;
  readonly omitUpdate: true;
};

/** Flags for a sequence column that stays null until `when` is true. */
export type SequenceWhenFlags = {
  readonly nullable: true;
  readonly hasDefault: true;
  readonly generated: false;
  readonly guarded: false;
  readonly hidden: false;
  readonly omitWrite: false;
  readonly omitUpdate: true;
};

/** Identity stored on the builder. `grants` is not part of the catalog. */
export type IdentityMark = {
  readonly always: boolean;
  readonly comment?: string;
  readonly start?: string;
  readonly increment?: string;
  readonly min?: string;
  readonly max?: string;
  readonly cache?: string;
  readonly cycle?: boolean;
  readonly grants?: unknown;
};

/**
 * Turns one flag on.
 *
 * @typeParam TFlags - Current flags
 * @typeParam K - Flag to set
 */
export type FlagTrue<TFlags extends ColumnFlags, K extends keyof ColumnFlags> = {
  readonly [P in keyof TFlags]: P extends K ? true : TFlags[P];
};

/**
 * Marks a column generated, which also counts as having a default.
 *
 * @typeParam TFlags - Current flags
 */
export type WithGenerated<TFlags extends ColumnFlags> = {
  readonly [P in keyof TFlags]: P extends "generated" | "hasDefault" ? true : TFlags[P];
};

/**
 * Flags of a `tsvector()` column: a plain column that remembers it is a text-search vector.
 *
 * The marker is a type only. `.generated()` reads it to hide the column.
 */
export type TsvectorFlags = PlainFlags & { readonly "~tsvector": true };

/**
 * Flags after `.generated()`.
 *
 * A generated `tsvector` is `hidden({ filterable: true })` unless it was already hidden: the
 * vector is an index aid, not a value a row carries, and `where` and `orderBy` still reach it.
 *
 * @typeParam TFlags - Current flags
 */
export type GeneratedFlags<TFlags extends ColumnFlags> = TFlags extends {
  readonly "~tsvector": true;
}
  ? TFlags["hidden"] extends true
    ? WithGenerated<TFlags>
    : WithGenerated<FlagTrue<TFlags, "hidden">> & { readonly "~filter": true }
  : WithGenerated<TFlags>;

/**
 * Omits a column from update and leaves insert unchanged.
 *
 * @typeParam TFlags - Current flags
 */
type WithUpdateGuard<TFlags extends ColumnFlags> = {
  readonly [P in keyof TFlags]: P extends "omitUpdate" ? true : TFlags[P];
};

/** How a default expression is spelled in the catalog. */
export type SqlForm = "raw" | "quote" | "json" | "jsonb" | "cast";

/**
 * `DEFERRABLE` on a foreign key or an exclusion.
 *
 * Omitting the option is `NOT DEFERRABLE`. `initiallyImmediate` is
 * `DEFERRABLE INITIALLY IMMEDIATE`: the check can be deferred, and it runs at
 * the end of the statement until `SET CONSTRAINTS` changes it. It is not "not deferrable".
 */
export const Deferrable = Object.freeze({
  /**
   * `DEFERRABLE INITIALLY IMMEDIATE`. The check can be deferred inside a transaction.
   * Until `SET CONSTRAINTS`, it runs at the end of the statement. This is not `NOT DEFERRABLE`.
   */
  initiallyImmediate: Object.freeze({ "~defer": "immediate" }) as {
    readonly "~defer": "immediate";
  },
  /**
   * `DEFERRABLE INITIALLY DEFERRED`. The check runs at the end of the transaction.
   */
  initiallyDeferred: Object.freeze({ "~defer": "deferred" }) as {
    readonly "~defer": "deferred";
  },
});

/** One {@link Deferrable} member. */
export type DeferrableSetting =
  | (typeof Deferrable)["initiallyImmediate"]
  | (typeof Deferrable)["initiallyDeferred"];

/**
 * The catalog fields for `deferrable`, or `undefined` when the option is omitted.
 *
 * A string is OKM1120. Omitted means `NOT DEFERRABLE`.
 *
 * @param value - What the caller passed
 * @param where - The call, such as `references()`
 * @returns `deferrable` and `initially`, or `undefined`
 */
export function deferFields(
  value: unknown,
  where: string,
): { readonly deferrable: true; readonly initially: "deferred" | "immediate" } | undefined {
  if (value === undefined) return undefined;
  const word = readTag(value, "~defer", ["immediate", "deferred"] as const);
  if (word === undefined) {
    refuseValue(
      where,
      "the option `deferrable`",
      value,
      'Pass Deferrable.initiallyImmediate or Deferrable.initiallyDeferred from "okmodel/pg". Omitting deferrable is NOT DEFERRABLE.',
    );
  }
  return { deferrable: true, initially: word };
}

/**
 * A foreign key declared on a column.
 *
 * `columns` names the target columns. When it is omitted, `schema()` uses
 * that table's primary key.
 */
export type ReferenceModifier = {
  readonly table: string;
  readonly onDelete?: DeleteAction;
  readonly onUpdate?: ReferentialAction;
  /** Target columns. Several columns make a composite foreign key. */
  readonly columns?: readonly string[];
  /**
   * Other local columns in the foreign key, after this column.
   *
   * Set when the key is composite. Absent on a single-column reference.
   */
  readonly along?: readonly string[];
  /** `full` emits `MATCH FULL`. Absent is `MATCH SIMPLE`. */
  readonly match?: "full";
  /** {@link Deferrable}. Absent is `NOT DEFERRABLE`. */
  readonly deferrable?: DeferrableSetting;
  /**
   * Columns `ON DELETE SET NULL` or `SET DEFAULT` clears.
   *
   * Absent when the action names no column list. PostgreSQL accepts the
   * list only on delete.
   */
  readonly onDeleteColumns?: readonly string[];
  /** Comment on the foreign key. Absent means unmanaged. */
  readonly comment?: string;
};

/**
 * One named foreign key on a table.
 *
 * `columns` and `references.columns` are field names or SQL names. The key
 * of the `foreignKeys` object is the stored constraint name.
 */
export type ForeignKeySpec = {
  readonly columns: readonly string[];
  readonly references: {
    readonly table: string;
    readonly columns: readonly string[];
  };
  readonly onDelete?: DeleteAction;
  readonly onUpdate?: ReferentialAction;
  readonly match?: "full";
  readonly deferrable?: DeferrableSetting;
  readonly comment?: string;
  /**
   * PostgreSQL 18 `PERIOD` on the last column of each side.
   *
   * The last column is a range. An older server is refused before SQL.
   */
  readonly period?: true;
};

/**
 * Actions, match, deferrable, and the comment accepted by a column `references` call.
 */
export type ReferenceOptions = {
  readonly onDelete?: DeleteAction;
  readonly onUpdate?: ReferentialAction;
  readonly columns?: readonly string[];
  /** `full` emits `MATCH FULL`. Absent is `MATCH SIMPLE`. */
  readonly match?: "full";
  /** {@link Deferrable}. Absent is `NOT DEFERRABLE`. */
  readonly deferrable?: DeferrableSetting;
  /** Comment on the foreign key. Absent means unmanaged. */
  readonly comment?: string;
};

/**
 * Validation rules stored on the column. Nothing here interprets them.
 */
export type ValidateModifier = {
  readonly rules: readonly ValidateFeature[];
};

/** Nested readonly arrays of rank `D`. Ranks above 3 stay `unknown[]`. */
export type ArrayOf<T, D extends number> = D extends 0
  ? T
  : D extends 1
    ? readonly T[]
    : D extends 2
      ? readonly (readonly T[])[]
      : D extends 3
        ? readonly (readonly (readonly T[])[])[]
        : readonly unknown[];

/**
 * Value stored on a column, including null when the column is nullable.
 *
 * Hidden columns are absent from the default row (`never`).
 *
 * @typeParam TFlags - Column flags
 * @typeParam TValue - Scalar or array value
 */
export type ColumnRow<TFlags extends ColumnFlags, TValue> = TFlags["hidden"] extends true
  ? never
  : TFlags["nullable"] extends true
    ? TValue | null
    : TValue;

/** Whether insert requires the value, allows it to be omitted, or drops it. */
type InsertKind<TFlags extends ColumnFlags> = TFlags["omitWrite"] extends true
  ? "omit"
  : TFlags["generated"] extends true
    ? "omit"
    : TFlags["guarded"] extends true
      ? "omit"
      : TFlags["hasDefault"] extends true
        ? "optional"
        : TFlags["nullable"] extends true
          ? "optional"
          : "required";

/**
 * Insert shape of one column.
 *
 * `undefined` means the field is omitted. `never` means it is not writable.
 *
 * @typeParam TFlags - Column flags
 * @typeParam TValue - Scalar or array value
 */
export type ColumnInsert<TFlags extends ColumnFlags, TValue> =
  InsertKind<TFlags> extends "omit"
    ? never
    : InsertKind<TFlags> extends "optional"
      ? TFlags["nullable"] extends true
        ? RangeWrite<TValue> | null | undefined
        : RangeWrite<TValue> | undefined
      : RangeWrite<TValue>;

/**
 * Update shape of one column. Writable values are optional.
 *
 * @typeParam TFlags - Column flags
 * @typeParam TValue - Scalar or array value
 */
export type ColumnUpdate<TFlags extends ColumnFlags, TValue> = TFlags["omitUpdate"] extends true
  ? never
  : InsertKind<TFlags> extends "omit"
    ? never
    : TFlags["nullable"] extends true
      ? RangeWrite<TValue> | null | undefined
      : RangeWrite<TValue> | undefined;

/**
 * A range write also accepts a `[lower, upper)` tuple and an object without the inclusive
 * flags. Other columns do not.
 *
 * @typeParam TValue - Column value
 */
type RangeWrite<TValue> = [RangeTupleOf<TValue>] extends [never]
  ? TValue
  : TValue | RangeTupleOf<TValue>;

/**
 * What a range column accepts beside its own value: `[lower, upper)`, and the object form with
 * the flags left out. `[)` and an unbounded side are the defaults, as at run time.
 * A list of ranges gives a list of these. Otherwise `never`.
 *
 * @typeParam TValue - Column value or filter operand
 */
export type RangeTupleOf<TValue> = TValue extends readonly (infer E)[]
  ? [RangeLeaf<E>] extends [never]
    ? never
    : readonly (E | RangeLeaf<E>)[]
  : RangeLeaf<TValue>;

type RangeLeaf<TValue> = TValue extends { readonly empty: false; readonly lower: infer L }
  ?
      | readonly [L | null, L | null]
      | {
          readonly empty: false;
          readonly lower?: L | null;
          readonly upper?: L | null;
          readonly lowerInclusive?: boolean;
          readonly upperInclusive?: boolean;
        }
  : never;

/**
 * Row shape of a builder.
 *
 * @typeParam TBuilder - Column builder
 */
export type ColumnRowOf<TBuilder> =
  TBuilder extends ColumnBuilder<infer TValue, infer TFlags> ? ColumnRow<TFlags, TValue> : never;

/**
 * Insert shape of a builder.
 *
 * @typeParam TBuilder - Column builder
 */
export type ColumnInsertOf<TBuilder> =
  TBuilder extends ColumnBuilder<infer TValue, infer TFlags> ? ColumnInsert<TFlags, TValue> : never;

/**
 * Update shape of a builder.
 *
 * @typeParam TBuilder - Column builder
 */
export type ColumnUpdateOf<TBuilder> =
  TBuilder extends ColumnBuilder<infer TValue, infer TFlags> ? ColumnUpdate<TFlags, TValue> : never;

/** Runtime definition a modifier updates and compile reads. */
export type ColumnState<TValue> = {
  readonly baseType: string;
  readonly dims: number;
  readonly nullable: boolean;
  readonly hasDefault: boolean;
  readonly defaultSql: string | undefined;
  /** The `sql` fragment behind `defaultSql`. It names the functions the default calls. */
  readonly defaultFrom?: SqlText | undefined;
  readonly defaultValue: unknown;
  /**
   * Client generator. Absent from the catalog and its hash.
   *
   * The catalog output labels it `client`. Insert fills the column when the
   * caller omits it.
   */
  readonly clientDefault: ClientFill | undefined;
  /** Column collation. Omitted from the catalog when unset. */
  readonly collation: string | undefined;
  /**
   * `implicit` is a bare `t.id()`. `schema({ defaults: { id } })` may replace
   * it. `column` is a choice on that column and wins.
   */
  readonly idSource: "implicit" | "column" | undefined;
  readonly identity: IdentityMark | undefined;
  /** Counter series. Set while the catalog is built. Absent on every other column. */
  readonly series: SeriesDefinition | undefined;
  /** Series options from `sequence()`. Absent on every other column. Not a catalog field. */
  readonly seriesDraft: SeriesDraft | undefined;
  readonly generated:
    | {
        readonly stored: boolean;
        readonly expression?: string;
        readonly build?: (columns: Readonly<Record<string, ColumnHandle>>) => GeneratedSource;
      }
    | undefined;
  readonly unique:
    | { readonly reason: string | undefined; readonly global: boolean | undefined }
    | undefined;
  readonly picklist: { readonly values: readonly string[]; readonly check: boolean } | undefined;
  readonly guarded: boolean;
  readonly hidden: boolean;
  /**
   * Hidden, and allowed in `where` and `orderBy`.
   *
   * Absent otherwise. Not part of the catalog or its hash.
   */
  readonly filterable?: true;
  /** `.generated()` hid this vector. Cleared when the author calls `.hidden()`. */
  readonly hiddenByDefault?: boolean;
  /** Redacted in logs, errors, `inspect()`, and `explain()`. Not part of the catalog hash. */
  readonly sensitive: boolean;
  readonly omitWrite: boolean;
  readonly omitUpdate: boolean;
  readonly renamedFrom: string | undefined;
  readonly sqlName: string | undefined;
  readonly comment: string | undefined;
  readonly extension: string | undefined;
  readonly typeDependency: string | undefined;
  /** Ordered enum labels. Absent on every column that is not an enum. */
  readonly enumLabels: readonly string[] | undefined;
  /** Comment on the enum type. Absent when the enum comment is unmanaged. */
  readonly enumComment: string | undefined;
  /** Usage grants on the enum type. Absent when the enum has no grants option. */
  readonly enumGrants?: unknown;
  readonly domain:
    | {
        readonly base: string;
        readonly check: string;
        readonly emit?: (
          namespace: Namespace,
          provenance: Provenance,
          objects: CatalogObject[],
        ) => void;
      }
    | undefined;
  readonly primaryKey: boolean;
  readonly typeLabel: string | undefined;
  readonly references: ReferenceModifier | undefined;
  readonly validate: ValidateModifier | undefined;
  readonly sqlForm: SqlForm;
  readonly encode: (value: TValue) => string;
  readonly decode: (wire: string) => TValue;
  readonly elementEncode: (value: unknown) => string;
  readonly elementDecode: (wire: string) => unknown;
  /**
   * Object kinds the codec takes as input, named by `Object.prototype.toString`
   * (`"Array"`, `"Temporal.Instant"`). Absent when the codec takes only scalars.
   */
  readonly accepts: readonly string[] | undefined;
  /** Date and time mode and codecs. Absent on other columns. Not part of the catalog. */
  readonly time?: TimeSpec;
  /**
   * Remaps a bare bigint or numeric column from `schema({ defaults })`.
   *
   * The column builder installs it. Absent on every other column, and not part of the catalog.
   */
  readonly applyDefaultCodec?: (codecs: { readonly bigint: string; readonly numeric: string }) =>
    | {
        readonly encode: (value: never) => string;
        readonly decode: (wire: string) => unknown;
        readonly typeLabel: string;
      }
    | undefined;
  /**
   * Encode that names `table.field` in the message of a value it refuses.
   * `schema()` uses it for a scalar column. Not part of the catalog.
   */
  readonly named?: (label: string) => (value: never) => string;
};

/** Fields a scalar builder sets. Flags are passed beside the codec. */
type OpenColumn<TValue> = {
  readonly baseType: string;
  readonly nullable: boolean;
  readonly hasDefault: boolean;
  readonly generated: boolean;
  readonly guarded: boolean;
  readonly hidden: boolean;
  readonly omitWrite: boolean;
  readonly omitUpdate?: boolean;
  readonly encode: (value: TValue) => string;
  readonly decode: (wire: string) => TValue;
  readonly accepts?: readonly string[];
  readonly sqlForm: SqlForm;
  readonly defaultSql?: string;
  readonly clientDefault?: ClientFill;
  readonly collation?: string;
  readonly idSource?: "implicit" | "column";
  readonly identity?: IdentityMark;
  readonly seriesDraft?: SeriesDraft;
  readonly extension?: string;
  readonly typeDependency?: string;
  readonly enumLabels?: readonly string[];
  /** Comment on the enum type this column introduces. */
  readonly enumComment?: string;
  /** Usage grants on the enum type this column introduces. */
  readonly enumGrants?: unknown;
  readonly domain?: {
    readonly base: string;
    readonly check: string;
    readonly emit?: (
      namespace: Namespace,
      provenance: Provenance,
      objects: CatalogObject[],
    ) => void;
  };
  readonly primaryKey?: boolean;
  readonly typeLabel?: string;
  readonly time?: TimeSpec;
  readonly applyDefaultCodec?: ColumnState<TValue>["applyDefaultCodec"];
  readonly named?: (label: string) => (value: never) => string;
};

/** The state every default, client default, and generated expression starts from. */
const DEFAULTED = {
  hasDefault: true,
  defaultSql: undefined,
  defaultFrom: undefined,
  defaultValue: undefined,
  clientDefault: undefined,
  generated: undefined,
} as const;

/**
 * Chainable column definition.
 *
 * Call {@link ColumnBuilder.encode} and {@link ColumnBuilder.decode} for the
 * codec. Catalog compilation lives in `compileColumn` so a caller that only
 * encodes does not load it.
 *
 * @typeParam TValue - TypeScript value
 * @typeParam TFlags - Nullability, defaults, generation, and exposure
 */
export class ColumnBuilder<TValue, TFlags extends ColumnFlags> {
  /** Phantom value, so the class carries `TValue`. */
  declare readonly "~value": TValue;
  /** Phantom flags. */
  declare readonly "~flags": TFlags;
  /** Definition. Modifiers replace the builder instead of mutating it. */
  readonly state: ColumnState<TValue>;

  /**
   * @param state - Definition
   */
  constructor(state: ColumnState<TValue>) {
    this.state = state;
  }

  /**
   * Encodes a value to the text the catalog and the driver store.
   *
   * @param value - Application value
   * @returns Wire text
   */
  encode(value: TValue): string {
    return this.state.encode(value);
  }

  /**
   * Decodes wire text to the application value.
   *
   * @param wire - Text from {@link encode}
   * @returns Application value
   */
  decode(wire: string): TValue {
    return this.state.decode(wire);
  }

  /**
   * Allows SQL NULL.
   *
   * @returns The same column, nullable
   */
  nullable(): ColumnBuilder<TValue, FlagTrue<TFlags, "nullable">> {
    if (arguments.length > 0) {
      refuseValue(
        ".nullable()",
        "an argument",
        arguments[0],
        "Call .nullable() with no arguments.",
      );
    }
    return rebuild<TValue, FlagTrue<TFlags, "nullable">>(this.state, { nullable: true });
  }

  /**
   * Stores a literal database default, or a client generator.
   *
   * A literal is written into the catalog as SQL. A function is a client
   * generator: insert fills the column when it is omitted, and the catalog
   * stores no default. Pass `uuidv4`, `uuidv7`, `okid(...)`, or any function.
   *
   * @param value - Literal default, or a function that returns one value
   * @returns The same column, with a default
   */
  default(
    value: (TFlags["nullable"] extends true ? TValue | null : TValue) | (() => TValue) | SqlText,
  ): ColumnBuilder<TValue, FlagTrue<TFlags, "hasDefault">> {
    if (this.state.idSource !== undefined && !isSqlText(value)) {
      definition(
        "t.id() takes its default in the call: t.id({ default: uuidv7 }) or t.id({ supplied: true }).",
        'Pass the generator to t.id({ default }). "none" is t.id({ supplied: true }). uuidv7 and uuidv4 come from "okmodel/ids". A database expression is .default(sql`...`).',
      );
    }
    refuseCallDefault(value);
    const clientDefault = readClientGenerator(value);
    const tag = {}.toString.call(value);
    if (tag === "[object Date]" || tag.startsWith("[object Temporal.")) {
      definition(
        "A Date or Temporal default is frozen at the time schema() runs. Use .defaultNow() for the database time or .default(() => ...) for a client value.",
      );
    }
    if (clientDefault !== undefined) {
      return rebuild<TValue, FlagTrue<TFlags, "hasDefault">>(this.state, {
        ...DEFAULTED,
        clientDefault,
      });
    }
    if (isSqlText(value)) {
      filled(value.text, "A sql default");
      return rebuild<TValue, FlagTrue<TFlags, "hasDefault">>(this.state, {
        ...DEFAULTED,
        defaultSql: value.text,
        defaultFrom: value,
      });
    }
    if (value === null && this.state.nullable === false) {
      definition("A null default is only accepted on a nullable column. Call .nullable() first.");
    }
    if (this.state.picklist !== undefined && value !== null) {
      const text = String(value);
      if (!this.state.picklist.values.includes(text)) {
        definition(
          `Default ${text} is not in the picklist ${this.state.picklist.values.join(", ")}.`,
        );
      }
    }
    return rebuild<TValue, FlagTrue<TFlags, "hasDefault">>(this.state, {
      ...DEFAULTED,
      // A null default is no clause: PostgreSQL stores none, so the catalog stores none.
      defaultSql: value === null ? undefined : sqlOf(this.state, value as TValue),
      defaultValue: value,
    });
  }

  /**
   * Refuses the removed string default.
   *
   * @param expression - The string that used to be SQL
   * @returns Never
   */
  defaultSql(expression: string): never {
    refuseValue(".defaultSql()", "a string", expression, "Pass .default(sql`...`).");
  }

  /**
   * Stores `now()` as the default. Same catalog as `.default(sql\`now()\`)`.
   * For `timestamptz`, `timestamp`, and `date`.
   *
   * @returns The same column, with a default
   */
  defaultNow(): ColumnBuilder<TValue, FlagTrue<TFlags, "hasDefault">> {
    if (this.state.dims > 0 || !/^(timestamp(tz)?|date)(\(|$)/.test(this.state.baseType)) {
      definition("defaultNow() is for date and timestamp columns, with or without a zone.");
    }
    return rebuild<TValue, FlagTrue<TFlags, "hasDefault">>(this.state, {
      ...DEFAULTED,
      defaultSql: "now()",
    });
  }

  /**
   * Makes this column the table's primary key.
   *
   * Insert still accepts the value. Update omits it. A composite key is the
   * `primaryKey` option on `table()`, not a second call.
   *
   * @returns The same column, as a primary key
   */
  primaryKey(): ColumnBuilder<TValue, WithUpdateGuard<TFlags>> {
    return rebuild<TValue, WithUpdateGuard<TFlags>>(this.state, {
      primaryKey: true,
      omitUpdate: true,
    });
  }

  /**
   * Records a unique constraint.
   *
   * On a tenant table the key is included, unless `global` names a reason.
   *
   * @param options - `global: "reason"` when this unique ignores the tenant key
   * @returns The same column
   */
  unique(options?: { readonly global?: string }): ColumnBuilder<TValue, TFlags> {
    if (options !== undefined) {
      optionObject(
        ".unique()",
        options,
        'Pass global: "reason", or call unique() with no argument.',
      );
      if ("reason" in options) {
        refuseValue(
          ".unique()",
          "the option `reason`",
          (options as { readonly reason?: unknown }).reason,
          'Pass global: "reason".',
        );
      }
      closedKeys(".unique()", options, ["global"], 'Pass global: "reason".');
      const marker = options.global;
      if (marker !== undefined && (typeof marker !== "string" || marker.trim().length === 0)) {
        refuseValue(
          ".unique()",
          "the option `global`",
          marker,
          'Pass global: "reason". The reason is why this unique ignores the tenant key.',
        );
      }
    }
    const reason = options?.global?.trim();
    return rebuild<TValue, TFlags>(this.state, {
      unique: { reason, global: reason !== undefined ? true : undefined },
    });
  }

  /**
   * Narrows a string column to a literal union.
   *
   * `{ check: false }` keeps the list in the type and skips the catalog CHECK.
   * An empty list or a repeated value is OKM1060.
   *
   * @param values - Allowed literals, in stored order
   * @param options - Whether the catalog gets a CHECK
   * @returns The column typed as that union
   */
  picklist<const TValues extends readonly (TValue & string)[]>(
    values: TValues,
    options?: { readonly check?: boolean },
  ): ColumnBuilder<TValues[number], TFlags> {
    if (options !== undefined) {
      optionObject(".picklist()", options, "Pass { check: false }, or leave the options out.");
      closedKeys(".picklist()", options, ["check"]);
      if (options.check !== undefined && typeof options.check !== "boolean") {
        refuseValue(".picklist()", "the option `check`", options.check, "Pass true or false.");
      }
    }
    if (!Array.isArray(values) || values.length === 0) {
      definition("A picklist must contain at least one value.");
    }
    const allowed = new Set<string>();
    for (const value of values) {
      if (value.length === 0) {
        definition("Picklist values must be non-empty strings.");
      }
      if (allowed.has(value)) {
        definition(`Picklist value ${value} is repeated. Each value is accepted once.`);
      }
      allowed.add(value);
    }
    if (typeof this.state.defaultValue === "string" && !allowed.has(this.state.defaultValue)) {
      definition(`Default ${this.state.defaultValue} is not in the picklist ${values.join(", ")}.`);
    }
    const previous = this.state.elementEncode;
    const elementEncode = (value: unknown): string => {
      if (typeof value !== "string" || !allowed.has(value)) {
        rejected(
          `Picklist rejected ${String(value)}. Accepted values: ${[...allowed].join(", ")}.`,
        );
      }
      return previous(value);
    };
    return rebuild<TValues[number], TFlags>(this.state as ColumnState<TValues[number]>, {
      picklist: { values: values.slice(), check: options?.check !== false },
      elementEncode,
      encode: elementEncode as (value: TValues[number]) => string,
    });
  }

  /**
   * Stores a generated expression. Insert and update omit the column.
   *
   * The callback receives column handles. An immutable expression, a where
   * object, or `sql` text is accepted. A stable or volatile helper is a
   * compile error. `sql` is judged by PostgreSQL. Stored is the default.
   * `{ stored: false }` is `VIRTUAL`. A generated `tsvector` is also
   * `hidden({ filterable: true })`: off the default row, named by `select`,
   * and still a `where` and `orderBy` key.
   *
   * No other mark carries over. A copy of a `.hidden()` or `.sensitive()` column needs the mark
   * too, or `okm check` warns (OKM2137).
   *
   * @param build - Expression for this column
   * @param options - `stored: false` emits `VIRTUAL`
   * @returns The same column, generated
   */
  generated(
    build: (columns: Readonly<Record<string, ColumnHandle>>) => GeneratedSource,
    options?: { readonly stored?: false },
  ): ColumnBuilder<TValue, GeneratedFlags<TFlags>> {
    if (typeof build !== "function") {
      refuseValue(
        ".generated()",
        "its expression",
        build,
        "Pass a function (columns) => expression.",
      );
    }
    if (options !== undefined) {
      if (typeof options !== "object" || options === null || Array.isArray(options)) {
        refuseValue(
          ".generated()",
          "its options",
          options,
          "Pass { stored: false }, or leave the options out.",
        );
      }
      closedKeys(".generated()", options, ["stored"]);
      if (options.stored !== undefined && options.stored !== false) {
        refuseValue(
          ".generated()",
          "the option `stored`",
          options.stored,
          "Pass false, or leave stored out. Stored is the default.",
        );
      }
    }
    const vector = this.state.baseType === "tsvector" && this.state.dims === 0;
    return rebuild<TValue, GeneratedFlags<TFlags>>(this.state, {
      ...DEFAULTED,
      generated: { stored: options?.stored !== false, build },
      ...(vector && !this.state.hidden
        ? { hidden: true, filterable: true as const, hiddenByDefault: true }
        : {}),
    });
  }

  /**
   * Omits the column from insert and update input.
   *
   * @returns The same column, guarded
   */
  guarded(): ColumnBuilder<TValue, FlagTrue<TFlags, "guarded">> {
    return rebuild<TValue, FlagTrue<TFlags, "guarded">>(this.state, { guarded: true });
  }

  /**
   * Excludes the column from the default row.
   *
   * A named `select` still returns it. Includes never do. `where` and
   * `orderBy` refuse it (OKM1120) unless `filterable` is set. `filters()`
   * still refuses it. `filterable: true` keeps the column in those two
   * clauses and off the row.
   *
   * @param options - `filterable: true` allows the column in `where` and `orderBy`. Only the literal `true` typechecks
   * @returns The same column, hidden
   */
  hidden(): ColumnBuilder<TValue, FlagTrue<TFlags, "hidden">>;
  hidden(options: {
    readonly filterable: true;
  }): ColumnBuilder<TValue, FlagTrue<TFlags, "hidden"> & { readonly "~filter": true }>;
  hidden(options?: {
    readonly filterable?: boolean;
  }): ColumnBuilder<TValue, FlagTrue<TFlags, "hidden">> {
    if (options !== undefined) {
      optionObject(".hidden()", options, "Pass { filterable: true }, or leave the options out.");
      closedKeys(".hidden()", options, ["filterable"]);
      if (options.filterable !== undefined && options.filterable !== true) {
        refuseValue(
          ".hidden()",
          "the option `filterable`",
          options.filterable,
          "Pass filterable: true, or omit it.",
        );
      }
    }
    return rebuild(this.state, {
      hidden: true,
      ...(options?.filterable === true ? { filterable: true as const } : {}),
      // The author's own mark, not the one `.generated()` put on a vector.
      hiddenByDefault: false,
    });
  }

  /**
   * Redacts the value in logs, errors, `inspect()`, and `explain()`.
   *
   * The stored value is unchanged. A read that selects the column still
   * returns it. The catalog hash does not include this flag.
   *
   * @returns The same column, sensitive
   */
  sensitive(): ColumnBuilder<TValue, TFlags> {
    return rebuild<TValue, TFlags>(this.state, { sensitive: true });
  }

  /**
   * Declares the rules of this field, in the order they run.
   *
   * The rules come from `v` in `okmodel/validate`. A table with a rule on any
   * field validates its writes, and the rules also state the request body of
   * `validators(app)`. A Standard Schema is wrapped with `v.standard(schema)`.
   *
   * @param rules - Rules from `v`
   * @returns The same column, with the rules stored
   */
  validate(rules: readonly ValidateFeature[]): ColumnBuilder<TValue, TFlags> {
    const answer =
      'Pass a list of rules from `v` in "okmodel/validate". Wrap a Standard Schema with v.standard(schema).';
    if (!Array.isArray(rules)) refuseValue(".validate()", "its rules", rules, answer);
    for (const rule of rules) {
      if ((rule as { readonly "~feature"?: unknown } | null)?.["~feature"] !== "validate") {
        refuseValue(".validate()", "a rule", rule, answer);
      }
    }
    return rebuild<TValue, TFlags>(this.state, { validate: { rules } });
  }

  /**
   * Points this column at another table.
   *
   * `schema()` checks that the table exists (OKM1020). The argument stays a
   * string so the column type does not cycle through `Register`.
   *
   * @param table - Target table name
   * @param options - Referential actions and target columns
   * @returns The same column, with the reference stored
   */
  references(table: string, options?: ReferenceOptions): ColumnBuilder<TValue, TFlags> {
    if (typeof table !== "string" || table.length === 0) {
      refuseValue("references()", "a table", table, "Pass the target table name.");
    }
    return rebuild<TValue, TFlags>(this.state, {
      references: readReference(table, options),
    });
  }

  /**
   * Records the previous SQL name. Migrations read it later.
   *
   * @param name - Previous column name
   * @returns The same column
   */
  renamedFrom(name: string): ColumnBuilder<TValue, TFlags> {
    if (name.length === 0) {
      definition("renamedFrom must be a non-empty previous column name.");
    }
    return rebuild<TValue, TFlags>(this.state, { renamedFrom: name });
  }

  /**
   * Sets the catalog column name when it differs from the field name.
   *
   * @param name - SQL identifier
   * @returns The same column
   */
  sqlName(name: string): ColumnBuilder<TValue, TFlags> {
    if (name.length === 0) {
      definition("sqlName must be a non-empty SQL identifier.");
    }
    return rebuild<TValue, TFlags>(this.state, { sqlName: name });
  }

  /**
   * Stores a comment on the catalog column.
   *
   * Absent means unmanaged. `schema()` copies the text onto the column.
   *
   * @param text - Comment text
   * @returns The same column
   */
  comment(text: string): ColumnBuilder<TValue, TFlags> {
    return rebuild<TValue, TFlags>(this.state, { comment: text });
  }

  /**
   * Wraps the value in an array. `dims` defaults to one more rank, starting at 1.
   *
   * @param options - Explicit rank from 1 to 6
   * @returns An array column
   */
  array<const D extends number = 1>(options?: {
    readonly dims?: D;
  }): ColumnBuilder<ArrayOf<TValue, D>, TFlags> {
    if (this.state.dims !== 0) {
      definition("array() accepts a scalar column. This column is already an array.");
    }
    if (options !== undefined) {
      optionObject(".array()", options, "Pass { dims: 1 }, or leave the options out.");
      closedKeys(".array()", options, ["dims"]);
    }
    const dims = options?.dims ?? 1;
    if (!Number.isInteger(dims) || dims < 1 || dims > 6) {
      definition(`Array dims ${String(dims)} must be an integer from 1 to 6.`);
    }
    const ranged = rangeMark(this.state.encode);
    if (ranged !== undefined) {
      const next = ranged.asArray(dims);
      return rebuild<ArrayOf<TValue, D>, TFlags>(this.state as ColumnState<ArrayOf<TValue, D>>, {
        dims,
        accepts: ["Array"],
        encode: next.encode,
        decode: next.decode as (wire: string) => ArrayOf<TValue, D>,
      });
    }
    const mark = compositeMark(this.state.encode);
    if (mark !== undefined && !mark.array) {
      const next = mark.asArray(dims);
      return rebuild<ArrayOf<TValue, D>, TFlags>(this.state as ColumnState<ArrayOf<TValue, D>>, {
        dims,
        accepts: ["Array"],
        encode: next.encode,
        decode: next.decode as (wire: string) => ArrayOf<TValue, D>,
      });
    }
    const elementEncode = this.state.elementEncode;
    const elementDecode = this.state.elementDecode;
    const raw = this.state.sqlForm === "raw";
    return rebuild<ArrayOf<TValue, D>, TFlags>(this.state as ColumnState<ArrayOf<TValue, D>>, {
      dims,
      accepts: ["Array"],
      encode: (value) => writeArray(value, dims, elementEncode, raw),
      decode: (wire) => readArray(wire, dims, elementDecode) as ArrayOf<TValue, D>,
    });
  }

  /**
   * The multirange of this range column.
   *
   * @returns A multirange column
   */
  multi(): ColumnBuilder<readonly TValue[], TFlags> {
    const mark = rangeMark(this.state.encode);
    if (mark === undefined || mark.kind !== "range") {
      definition("multi() needs a range column.");
    }
    const next = mark.multi();
    return rebuild<readonly TValue[], TFlags>(
      this.state as unknown as ColumnState<readonly TValue[]>,
      {
        baseType: next.baseType,
        accepts: ["Array"],
        encode: next.encode,
        decode: next.decode as (wire: string) => readonly TValue[],
      },
    );
  }
}

/** Codec and SQL type, without the flag booleans {@link required} fills in. */
type RequiredBody<TValue> = Omit<
  OpenColumn<TValue>,
  "nullable" | "hasDefault" | "generated" | "guarded" | "hidden" | "omitWrite"
>;

/**
 * Starts a required scalar column.
 *
 * @typeParam TValue - TypeScript value
 * @param body - Type and codec
 * @returns A builder with {@link PlainFlags}
 */
export function required<TValue>(body: RequiredBody<TValue>): ColumnBuilder<TValue, PlainFlags> {
  return openColumn({
    nullable: false,
    hasDefault: false,
    generated: false,
    guarded: false,
    hidden: false,
    omitWrite: false,
    ...body,
  });
}

/**
 * Starts a scalar column.
 *
 * @typeParam TValue - TypeScript value
 * @typeParam TFlags - Flags the caller names
 * @param input - Type, codec, and flags
 * @returns A builder
 */
export function openColumn<TValue, TFlags extends ColumnFlags>(
  input: OpenColumn<TValue>,
): ColumnBuilder<TValue, TFlags> {
  const elementEncode = input.encode as (value: unknown) => string;
  const elementDecode = input.decode as (wire: string) => unknown;
  return new ColumnBuilder({
    baseType: input.baseType,
    dims: 0,
    nullable: input.nullable,
    hasDefault: input.hasDefault,
    defaultSql: input.defaultSql,
    defaultValue: undefined,
    clientDefault: input.clientDefault,
    collation: input.collation,
    idSource: input.idSource,
    identity: input.identity,
    series: undefined,
    seriesDraft: input.seriesDraft,
    generated: undefined,
    unique: undefined,
    picklist: undefined,
    guarded: input.guarded,
    hidden: input.hidden,
    sensitive: false,
    omitWrite: input.omitWrite,
    omitUpdate: input.omitUpdate === true,
    renamedFrom: undefined,
    sqlName: undefined,
    comment: undefined,
    extension: input.extension,
    typeDependency: input.typeDependency,
    enumLabels: input.enumLabels,
    enumComment: input.enumComment,
    enumGrants: input.enumGrants,
    domain: input.domain,
    primaryKey: input.primaryKey === true,
    typeLabel: input.typeLabel,
    references: undefined,
    validate: undefined,
    sqlForm: input.sqlForm,
    encode: input.encode,
    decode: input.decode,
    elementEncode,
    elementDecode,
    accepts: input.accepts,
    ...(input.time !== undefined ? { time: input.time } : {}),
    ...(input.applyDefaultCodec !== undefined
      ? { applyDefaultCodec: input.applyDefaultCodec }
      : {}),
    ...(input.named !== undefined ? { named: input.named } : {}),
  });
}

/**
 * SQL type name, with `[]` repeated for each array rank.
 *
 * @param baseType - Scalar SQL type
 * @param dims - Array rank, 0 for a scalar
 * @returns Catalog `dataType`
 */
export function formatType(baseType: string, dims: number): string {
  if (dims === 0) {
    return baseType;
  }
  return baseType + "[]".repeat(dims);
}

/**
 * Refuses a declared function as a default, called or not. A default is `sql` text, and a call is
 * a value for a query: taken as one it has no column to encode it, and the handle alone would run
 * in the client.
 */
function refuseCallDefault(value: unknown): void {
  const call = callMark(value);
  const handle = typeof value === "function" && "contribute" in value ? value : undefined;
  const name = call?.name ?? handle?.name;
  if (name === undefined) return;
  const args = (call?.args.length ?? 0) > 0 ? "..." : "";
  definition(
    `.default() takes a value or sql, and ${name}${call === undefined ? "" : `(${args})`} is a declared function.`,
    `Write the call in sql: .default(sql\`\${${name}}(${args})\`).`,
  );
}

/**
 * SQL spelling of a default value.
 *
 * @param state - Column definition
 * @param value - Application value
 * @returns A default expression
 */
export function sqlOf<TValue>(state: ColumnState<TValue>, value: TValue): string {
  const mark = compositeMark(state.encode);
  if (mark !== undefined) return mark.rowSql(value);
  const encoded = state.encode(value);
  const typed = formatType(state.baseType, state.dims);
  if (state.sqlForm === "cast") {
    // A managed type's name is quoted when it needs it: `::Span` would cast to `span`.
    const named =
      state.typeDependency === undefined
        ? typed
        : formatType(printedIdentifier(state.baseType), state.dims);
    return `${quoteLiteral(encoded)}::${named}`;
  }
  if (state.sqlForm === "json") {
    return `${quoteLiteral(encoded)}::json`;
  }
  if (state.sqlForm === "jsonb") {
    return `${quoteLiteral(encoded)}::jsonb`;
  }
  if (state.dims > 0 || state.sqlForm === "quote") {
    return quoteLiteral(encoded);
  }
  return encoded;
}

const REFERENTIAL = "cascade, no action, restrict, set default, set null";

/** OKM1120 when a modifier's options are not an object. */
function optionObject(where: string, options: unknown, fix: string): void {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    refuseValue(where, "its options", options, fix);
  }
}

/**
 * Reads `references()` options into the form `schema()` stores.
 *
 * The target table is set after the options, so an option cannot replace it.
 * `onDelete` is a string, or `{ action, columns }` for a column list.
 *
 * @param table - Target table name
 * @param options - Actions, columns, match, and deferrable
 * @returns The reference stored on the column
 */
export function readReference(
  table: string,
  options: ReferenceOptions | undefined,
): ReferenceModifier {
  if (options !== undefined) {
    optionObject(
      "references()",
      options,
      "Pass { onDelete, onUpdate, columns }, or leave the options out.",
    );
    closedKeys(
      "references()",
      options,
      ["onDelete", "onUpdate", "columns", "along", "match", "deferrable", "comment"],
      'A column list is onDelete: { action: "set null", columns: ["authorId"] }.',
    );
  }
  const onDelete = readOnDelete("references()", options?.onDelete);
  const onUpdate = readAction("references()", "onUpdate", options?.onUpdate);
  if (options?.match !== undefined && options.match !== "full") {
    refuseValue("references()", "the option `match`", options.match, 'Pass "full", or omit match.');
  }
  deferFields(options?.deferrable, "references()");
  if (options?.columns !== undefined && !stringList(options.columns)) {
    refuseValue(
      "references()",
      "the option `columns`",
      options.columns,
      "Pass a list of target column names.",
    );
  }
  if (options?.comment !== undefined && typeof options.comment !== "string") {
    refuseValue("references()", "the option `comment`", options.comment, "Pass a string.");
  }
  return {
    table,
    ...(onDelete.onDelete !== undefined ? { onDelete: onDelete.onDelete } : {}),
    ...(onDelete.onDeleteColumns !== undefined
      ? { onDeleteColumns: [...onDelete.onDeleteColumns] }
      : {}),
    ...(onUpdate !== undefined ? { onUpdate } : {}),
    ...(options?.columns !== undefined ? { columns: options.columns } : {}),
    ...(options?.match === "full" ? { match: "full" as const } : {}),
    ...(options?.deferrable !== undefined ? { deferrable: options.deferrable } : {}),
    ...(options?.comment !== undefined ? { comment: options.comment } : {}),
  };
}

/**
 * Reads an `onDelete` value.
 *
 * A string is the action. `{ action, columns }` is the column-list form.
 * `{ setNull }` is refused and the fix names the new form.
 *
 * @param where - The call, named in the error
 * @param onDelete - The value the caller passed
 * @returns The action and, when present, the columns it clears
 */
export function readOnDelete(
  where: string,
  onDelete: DeleteAction | undefined,
): { readonly onDelete?: ReferentialAction; readonly onDeleteColumns?: readonly string[] } {
  if (onDelete === undefined) return {};
  if (typeof onDelete === "string") {
    const action = readAction(where, "onDelete", onDelete);
    if (action === undefined) return {};
    return { onDelete: action };
  }
  optionObject(
    `${where} onDelete`,
    onDelete,
    'Pass an action, or { action: "set null", columns: ["authorId"] }.',
  );
  closedKeys(
    `${where} onDelete`,
    onDelete,
    ["action", "columns"],
    'Write { action: "set null", columns: ["authorId"] }.',
  );
  if (onDelete.action !== "set null" && onDelete.action !== "set default") {
    refuseValue(where, "the option `action`", onDelete.action, 'Pass "set null" or "set default".');
  }
  if (!stringList(onDelete.columns) || onDelete.columns.length === 0) {
    refuseValue(where, "the option `columns`", onDelete.columns, "Pass a list of column names.");
  }
  return { onDelete: onDelete.action, onDeleteColumns: onDelete.columns };
}

/**
 * Reads one referential action.
 *
 * @param where - The call
 * @param key - `onDelete` or `onUpdate`
 * @param action - The value the caller passed
 * @returns The action
 */
export function readAction(
  where: string,
  key: string,
  action: ReferentialAction | undefined,
): ReferentialAction | undefined {
  if (action === undefined) return undefined;
  const known = typeof action === "string" ? referentialAction(action) : undefined;
  if (known === undefined) {
    refuseValue(where, `the option \`${key}\``, action, `Pass one of: ${REFERENTIAL}.`);
  }
  return known;
}

/** Whether `value` is a list of strings. */
function stringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Returns a column with a cleared unique flag or a replaced reference.
 *
 * `okmodel/tenancy` uses this while rewriting tables. `schema()` then compiles
 * the result with the ordinary unique and foreign-key paths.
 *
 * @param column - Column to copy
 * @param patch - Unique or primary flag to drop, or the reference to store
 * @returns A new column builder
 */
export function retarget<TValue, TFlags extends ColumnFlags>(
  column: ColumnBuilder<TValue, TFlags>,
  patch: {
    readonly dropUnique?: boolean;
    readonly dropPrimary?: boolean;
    readonly references?: ReferenceModifier;
  },
): ColumnBuilder<TValue, TFlags> {
  return rebuild(column.state, {
    ...(patch.dropUnique === true ? { unique: undefined } : {}),
    ...(patch.dropPrimary === true ? { primaryKey: false } : {}),
    ...(patch.references !== undefined ? { references: patch.references } : {}),
  });
}

/**
 * Returns a time column in another mode. `schema()` applies `defaults.time`
 * with it. The catalog does not change.
 *
 * @param state - Column definition with a {@link TimeSpec}
 * @param mode - Mode to apply
 * @param codec - Codec of that mode
 * @returns A new column builder
 */
export function retimed(
  state: ColumnState<unknown>,
  mode: TimeMode,
  codec: TimeCodec,
): ColumnBuilder<unknown, ColumnFlags> {
  const encode = codec.encode as (value: unknown) => string;
  const scalar = rebuild<unknown, ColumnFlags>(state, {
    dims: 0,
    encode,
    decode: codec.decode,
    elementEncode: encode,
    elementDecode: codec.decode,
    accepts: codec.accepts,
    time: { mode, codec: (state.time as TimeSpec).codec },
  });
  return state.dims === 0
    ? scalar
    : (scalar.array({ dims: state.dims }) as ColumnBuilder<unknown, ColumnFlags>);
}

function rebuild<TValue, TFlags extends ColumnFlags>(
  state: ColumnState<TValue>,
  patch: Partial<ColumnState<TValue>>,
): ColumnBuilder<TValue, TFlags> {
  return new ColumnBuilder({ ...state, ...patch });
}

export { compositeMark, tagComposite };
