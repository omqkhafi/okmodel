/**
 * Public entry for `okmodel/pg`.
 *
 * Column types, codecs, picklists, `table()`, and `schema()`.
 * Each builder is a separate export so a bundle can keep only the ones it calls.
 */

export { type PostgresMajor } from "./floor.js";
export {
  schema,
  type BuiltSchema,
  type SchemaCodecs,
  type SchemaDefaults,
  type SchemaInput,
  type SchemaRequires,
} from "./schema.js";
export { withOwner, type DeclaredOwner } from "./owner.js";
export { external } from "./external.js";
export {
  index,
  sql,
  table,
  type AnyTable,
  type ColumnHandle,
  type IndexCall,
  type SqlText,
  type SqlValue,
  type FilterOperator,
  type Table,
  type TableAutovacuumOptions,
  type TableOptions,
  type TableStorageOptions,
} from "./table.js";

export type { PresetQuery } from "./preset.js";
export { ColumnBuilder, Deferrable, type DeferrableSetting } from "./column.js";
export type {
  ArrayOf,
  ColumnFlags,
  ColumnInsert,
  ColumnInsertOf,
  ColumnRow,
  ColumnRowOf,
  ColumnUpdate,
  ColumnUpdateOf,
  FlagTrue,
  IdFlags,
  IdentityFlags,
  PlainFlags,
  ReferenceModifier,
  ReferenceOptions,
  SqlForm,
  ValidateModifier,
  WithGenerated,
} from "./column.js";
export { type BigintAs, type BigintText, type BigintValue } from "./integer.js";
export { type NumericAs, type NumericText, type NumericValue } from "./decimal.js";
export { jsonReplacer } from "./json.js";
export {
  loadTimeCodecs,
  type IntervalOptions,
  type TimeMode,
  type TimeOptions,
  type TimeText,
} from "./time.js";
export { type TimeWithOffset } from "./temporal.js";
export { type Range } from "./range.js";
export { type Line, type Point } from "./geometry.js";
/** Column builders, as `t.text()` and the rest of the column namespace. */
export * as t from "./namespace.js";
/** Array operators, as `arr.contains` and the rest of that namespace. */
export * as arr from "./ops/arr-ns.js";
/** JSON operators, as `json.contains` and the rest of that namespace. */
export * as json from "./ops/json-ns.js";
export { bucket, type Bucket, type BucketUnit, type WeekStart } from "./ops/bucket.js";
export {
  denseRank,
  rank,
  rowNumber,
  runningTotal,
  type Window,
  type WindowOrder,
} from "./ops/window.js";
export { between } from "./ops/between.js";
export { containedBy } from "./ops/containedBy.js";
export { contains } from "./ops/contains.js";
export { endsWith } from "./ops/endsWith.js";
export { eq } from "./ops/eq.js";
export { every } from "./ops/every.js";
export { gt } from "./ops/gt.js";
export { inc } from "./ops/inc.js";
export { gte } from "./ops/gte.js";
export { has } from "./ops/has.js";
export { hasAnyKey } from "./ops/hasAnyKey.js";
export { hasKey } from "./ops/hasKey.js";
export { ilike } from "./ops/ilike.js";
export { inList } from "./ops/inList.js";
export { like } from "./ops/like.js";
export { matches } from "./ops/matches.js";
export { relevance } from "./ops/relevance.js";
export { headline } from "./ops/headline.js";
export type { SearchMatch } from "./operators.js";
export { lt } from "./ops/lt.js";
export { lte } from "./ops/lte.js";
export { none } from "./ops/none.js";
export { not } from "./ops/not.js";
export { notIn } from "./ops/notIn.js";
export { and } from "./ops/and.js";
export { or } from "./ops/or.js";
export { overlaps } from "./ops/overlaps.js";
export { adjacent } from "./ops/adjacent.js";
export { before } from "./ops/before.js";
export { after } from "./ops/after.js";
export { isEmpty } from "./ops/isEmpty.js";
export { path } from "./ops/path.js";
export { startsWith } from "./ops/startsWith.js";
export { fragment, ident, type Fragment } from "./ops/fragment.js";
export {
  countOnly,
  explain,
  raw,
  trusted,
  type CountOnly,
  type CountRows,
  type ExplainResult,
  type RawStatements,
} from "./ops/lane.js";
export { registerRawLock } from "./raw-lock.js";
export {
  many,
  manyThrough,
  morph,
  morphMany,
  morphTo,
  one,
  type ManyRelation,
  type ManyThroughRelation,
  type MorphManyRelation,
  type MorphRelation,
  type OneRelation,
  type RelationCall,
} from "./relations.js";
