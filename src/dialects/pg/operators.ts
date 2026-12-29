/**
 * Tagged filter operators (spec §10.1, D125).
 *
 * The brand is a symbol. JSON cannot create one, so request data cannot add
 * an operator or traverse a relation. A plain object stays OKM1121.
 */

declare const brand: unique symbol;

const RUNTIME = Symbol("okmodel.operator");

/** Operator names the read path compiles. */
export type OperatorName =
  | "eq"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "between"
  | "startsWith"
  | "contains"
  | "endsWith"
  | "like"
  | "ilike"
  | "inList"
  | "notIn"
  | "not"
  | "or"
  | "and"
  | "has"
  | "none"
  | "every"
  | "inc"
  | "containedBy"
  | "overlaps"
  | "adjacent"
  | "before"
  | "after"
  | "isEmpty"
  | "hasKey"
  | "hasAnyKey"
  | "path"
  | "matches"
  | "relevance"
  | "similar"
  | "wordSimilar"
  | "distance"
  | "similarity"
  | "headline"
  | "within"
  | "nearest"
  | "sql"
  | "json.set"
  | "arr.append"
  | "arr.remove";

/** Distance metric for `vector` and `halfvec`. There is no default. */
export type VectorMetric = "cosine" | "l2" | "ip";

/**
 * An encoded vector query.
 *
 * `text` is the pgvector literal. `dims` is the query length, checked against
 * the column before SQL is sent.
 */
export type VectorQuery = {
  readonly text: string;
  readonly metric: VectorMetric;
  readonly schema: string;
  readonly dims: number;
};

/** A tagged operator. `value` is the operand the helper stored. */
export type Tagged<Name extends OperatorName, V> = {
  readonly [brand]: Name;
  readonly value: V;
};

/** Equality, including json and jsonb (D125). */
export type Eq<V> = Tagged<"eq", V>;

/** One-sided comparison. */
export type Compare<Name extends "lt" | "lte" | "gt" | "gte", V> = Tagged<Name, V>;

/** Inclusive range. */
export type Between<V> = Tagged<"between", readonly [V, V]>;

/** A literal pattern. `%`, `_`, and `\` in the value are escaped. */
export type Pattern<Name extends "startsWith" | "contains" | "endsWith"> = Tagged<Name, string>;

/** Array, jsonb, or range containment (`@>` or `<@`). */
export type Containment<Name extends "contains" | "containedBy", V> = Tagged<Name, V>;

/** Array or range overlap (`&&`). */
export type Overlaps<V> = Tagged<"overlaps", V>;

/** Range adjacency (`-|-`). */
export type Adjacent<V> = Tagged<"adjacent", V>;

/** Range strictly before (`<<`). */
export type Before<V> = Tagged<"before", V>;

/** Range strictly after (`>>`). */
export type After<V> = Tagged<"after", V>;

/** `isempty`. `true` keeps empty ranges. `false` keeps the rest. */
export type IsEmpty = Tagged<"isEmpty", boolean>;

/** One jsonb key (`?`). */
export type HasKey = Tagged<"hasKey", string>;

/** Any of these jsonb keys (`?|`). */
export type HasAnyKey = Tagged<"hasAnyKey", readonly string[]>;

/** A comparison applied to a json path (`->>` for one key, `#>>` otherwise). */
export type PathCompare<V> = Eq<V> | Compare<"lt" | "lte" | "gt" | "gte", V>;

/** Path segments and the comparison applied to the extracted text. */
type PathValue<V> = {
  readonly segments: readonly string[];
  readonly op: PathCompare<V>;
};

/** `col ->> key` or `col #>> segments` compared with `op`. */
export type Path<V extends string | number | boolean> = Tagged<"path", PathValue<V>>;

/**
 * How search text is matched.
 *
 * `natural` is web-search style. `any-word` requires at least one word, and
 * `all-words` requires every word. `phrase` keeps the words in order.
 * `advanced` is PostgreSQL query syntax.
 */
export type SearchMatch = "natural" | "any-word" | "all-words" | "phrase" | "advanced";

/** A `searchLanguage()` value of `okmodel/pg/search`, where a configuration is named. */
export type TextSearchLanguage = {
  readonly kind: "searchLanguage";
  /** The configuration's name. */
  readonly name: string;
};

/** Text to look for, how to match it, and the text search language when one was passed. */
export type MatchValue = {
  readonly query: string;
  readonly match: SearchMatch;
  readonly language: string | TextSearchLanguage | undefined;
  /**
   * Set only on `relevance`. `"cover"` is `ts_rank_cd`. Absent is `ts_rank`.
   */
  readonly rank?: "cover";
};

/** `@@` against a search column. */
export type Matches = Tagged<"matches", MatchValue>;

/** Order by how well a search column matches. Most relevant first. */
export type Relevance = Tagged<"relevance", MatchValue>;

/** Distance at most `max`. It belongs in `where`. */
export type Within = Tagged<"within", VectorQuery & { readonly max: number }>;

/** Nearest first. It belongs in `orderBy`, on the same arm as {@link Relevance}. */
export type Nearest = Tagged<"nearest", VectorQuery>;

/** Text stored on a `pg_trgm` operator. `schema` is the extension's install schema. */
type TrigramQuery = {
  readonly query: string;
  readonly schema: string;
};

/** `pg_trgm` `%` or `%>`. */
export type Trigram<Name extends "similar" | "wordSimilar"> = Tagged<Name, TrigramQuery>;

/** `<->` distance. Closest first. It belongs in `orderBy` or `select`. */
export type Distance = Tagged<"distance", TrigramQuery>;

/** `similarity(column, query)`, from 0 to 1. It belongs in `orderBy` or `select`. */
export type Similarity = Tagged<"similarity", TrigramQuery>;

/** Closed options `ts_headline` accepts from `headline`. */
export type HeadlineOptions = {
  /** Text inserted before a match. The server default is `<b>`. */
  readonly startSel?: string;
  /** Text inserted after a match. The server default is `</b>`. */
  readonly stopSel?: string;
  /** Most words in the snippet. The server default is 35. */
  readonly maxWords?: number;
  /** Fewest words in the snippet. The server default is 15. */
  readonly minWords?: number;
  /** Fragment count. The server default is 0, which is one cover. */
  readonly maxFragments?: number;
};

/** Column, the `matches` operand, and the headline options when any were passed. */
export type HeadlineValue = {
  readonly column: string;
  readonly match: MatchValue;
  readonly options?: HeadlineOptions;
};

/** `ts_headline` of a document column. It belongs in `select`. */
export type Headline = Tagged<"headline", HeadlineValue>;

/** `jsonb_set` path and the new value. */
type JsonSetValue<V> = {
  readonly path: readonly string[];
  readonly value: V;
};

/** Atomic JSON path write (`json.set`). */
export type JsonSet<V> = Tagged<"json.set", JsonSetValue<V>>;

/** `array_append` of one element. */
export type ArrAppend<V> = Tagged<"arr.append", V>;

/** `array_remove` of one element. */
export type ArrRemove<V> = Tagged<"arr.remove", V>;

/** A raw `LIKE` or `ILIKE` pattern. The caller owns the wildcards. */
export type RawPattern<Name extends "like" | "ilike"> = Tagged<Name, string>;

/** Membership. An empty list matches nothing. */
export type InList<V> = Tagged<"inList", readonly V[]>;

/** The complement of {@link InList}. An empty list matches everything. */
export type NotIn<V> = Tagged<"notIn", readonly V[]>;

/** Negation of null, a value, or another operator. */
export type Not<V> = Tagged<"not", V>;

/** Disjunction. Each branch is a where object. */
export type Or<V> = Tagged<"or", readonly V[]>;

/** Conjunction. Each branch is a where object or a boolean expression. */
export type And<V> = Tagged<"and", readonly V[]>;

/**
 * `T`, and not a tagged operator.
 *
 * `or()` carries {@link brand}. A plain where object does not, so an early
 * overload can refuse `or()` and leave the branch check to a later one.
 */
export type Untagged<T> = T & { readonly [brand]?: never };

/** A relation filter. The value is the related table's where. */
export type RelationFilter<Name extends "has" | "none" | "every", V> = Tagged<Name, V>;

export type AnyTagged = {
  readonly [RUNTIME]: OperatorName;
  readonly value: unknown;
};

/**
 * Reports whether `value` is a tagged operator.
 *
 * @param value - A where operand
 * @returns `true` when a helper created it
 */
export function isOperator(value: unknown): value is AnyTagged {
  return typeof value === "object" && value !== null && RUNTIME in value;
}

/**
 * Reads the operator name.
 *
 * @param value - A value {@link isOperator} accepted
 * @returns The helper that created it
 */
export function operatorName(value: AnyTagged): OperatorName {
  return value[RUNTIME];
}

/**
 * Reads the operand.
 *
 * @param value - A value {@link isOperator} accepted
 * @returns The operand the helper stored
 */
export function operatorValue(value: AnyTagged): unknown {
  return value.value;
}

/**
 * Tags an operator. Each helper lives in its own module so unused ones drop out.
 *
 * @typeParam Name - Operator name
 * @typeParam V - Operand
 * @param name - Operator name
 * @param value - Operand
 * @returns A tagged operator
 */
export function tag<Name extends OperatorName, V>(name: Name, value: V): Tagged<Name, V> {
  return { [RUNTIME]: name, value } as unknown as Tagged<Name, V>;
}

/**
 * A key operand the library wrote itself. It may name the tenant key, which a caller's filter may
 * not: the named watch reads rows by primary key across tenants.
 *
 * @param operand - The tagged operator
 * @returns The same operand, marked
 */
export function libraryKey<Operand extends object>(operand: Operand): Operand {
  return Object.assign(operand, { libraryKey: true });
}

/** Whether {@link libraryKey} made this value. The operator brand keeps request data out. */
export function isLibraryKey(value: unknown): boolean {
  return isOperator(value) && (value as { readonly libraryKey?: true }).libraryKey === true;
}
