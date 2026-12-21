/**
 * Trait values `schema()` applies.
 *
 * The timestamp columns and their clock live in `okmodel/traits`. This module
 * only reads the object a schema passes in, so an application that never
 * imports a trait does not load that code.
 */

import { definition } from "./misuse.js";

/**
 * Columns an archivable trait asks `schema()` to keep.
 *
 * `at` and `id` are field names. `cascade` names child tables archived and
 * restored with the row. The trait's rewrite makes uniques partial and checks
 * the cascade. Absent means the table is not archivable.
 */
type ArchiveRequest = {
  readonly at: string;
  readonly id: string;
  readonly cascade: readonly string[];
};

/**
 * Columns `schema()` passes to {@link Trait.apply}.
 *
 * `columns` starts as the table's own fields. `apply` adds the trait's fields
 * or throws OKM1012 when a name is already there. `archive` is set by
 * `archivable()` and read once, after every trait has applied.
 */
export type TraitModel = {
  columns: Record<string, object>;
  archive?: ArchiveRequest;
  /**
   * Presets collected so far: the table's own first, then each trait's.
   *
   * Starts as the table's own object. A trait copies it before adding, so the
   * author's object is never changed.
   */
  presets?: Readonly<Record<string, unknown>> | undefined;
  /** Trait that added each preset. A name missing here is the table's own. */
  presetFrom?: Record<string, string>;
};

/**
 * The table `apply` is adding columns to.
 */
export type TraitContext = {
  readonly table: string;
};

/**
 * Columns and write rules a trait contributes.
 *
 * `fields` are real columns. `touch` columns are set to `now()` on update.
 * `sealed` columns cannot be set from input, including `{ allow }`.
 * A touched column is sealed. `apply` is the trait's own merge. `schema()`
 * only calls it.
 */
export type Trait = {
  readonly name: string;
  readonly fields: Readonly<Record<string, object>>;
  readonly touch?: readonly string[];
  readonly sealed?: readonly string[];
  /**
   * Builds the trait's indexes from the table's column handles.
   *
   * Compiled with the same code as the table's `indexes`, with this trait as provenance.
   */
  readonly indexes?: (columns: never) => unknown;
  /** Library data read through `schemaTables(app).<table>.traits[name]`. Never in the catalog. */
  readonly meta?: unknown;
  /** Presets the trait adds to every table it applies to. */
  readonly presets?: Readonly<Record<string, unknown>>;
  /**
   * Adds this trait's columns to one table.
   *
   * @param model - Columns collected so far
   * @param ctx - Table name, for OKM1012
   */
  apply(model: TraitModel, ctx: TraitContext): void;
};

/**
 * Field maps of every trait in a list, as one object.
 *
 * An empty list contributes no fields. The field types stay on the value
 * `trait()` returned; this reads them back.
 *
 * @typeParam TTraits - Trait list
 */
export type FieldsOfList<TTraits> = TTraits extends readonly []
  ? Record<never, never>
  : TTraits extends readonly (infer TItem)[]
    ? UnionToIntersection<
        TItem extends { readonly fields: infer TFields } ? TFields : Record<never, never>
      >
    : Record<never, never>;

/**
 * `{ "~archive": true }` when a trait list includes `archivable()`.
 *
 * An empty match contributes `unknown`, so a table without the trait does
 * not gain the key.
 *
 * @typeParam TTraits - Trait list, or a single trait object
 */
export type HasArchive<TTraits> = [
  Extract<
    TTraits extends readonly (infer TItem)[] ? TItem : TTraits,
    { readonly "~archive": true }
  >,
] extends [never]
  ? unknown
  : { readonly "~archive": true };

/**
 * `{ "~versioned": true }` when a trait list includes `versioned()`.
 *
 * An empty match contributes `unknown`, so a table without the trait does
 * not gain the key. `UpdateTarget` reads this flag to require `version`.
 *
 * @typeParam TTraits - Trait list, or a single trait object
 */
export type HasVersioned<TTraits> = [
  Extract<
    TTraits extends readonly (infer TItem)[] ? TItem : TTraits,
    { readonly "~versioned": true }
  >,
] extends [never]
  ? unknown
  : { readonly "~versioned": true };

/** The `presets` maps of a trait list, as a union. Empty when no trait has any. */
type TraitPresetUnion<TTraits> = TTraits extends readonly (infer TItem)[]
  ? TItem extends { readonly presets: infer TPresets }
    ? TPresets
    : never
  : never;

/**
 * `{ "~presets": ... }` when a trait list adds presets, joined into one map.
 *
 * Nothing is added otherwise, so a table without trait presets keeps its type.
 *
 * @typeParam TTraits - Trait list
 */
export type PresetsOfList<TTraits> = [TraitPresetUnion<TTraits>] extends [never]
  ? unknown
  : { readonly "~presets": UnionToIntersection<TraitPresetUnion<TTraits>> };

/**
 * Field names the traits of a list seal, as a union. Empty when none does.
 *
 * Insert and update types omit them. A `sealed` list typed as plain `string[]` seals no
 * name at the type level, and the write path still refuses it.
 *
 * @typeParam TTraits - Trait list
 */
export type SealedOfList<TTraits> = TTraits extends readonly (infer TItem)[]
  ? TItem extends { readonly sealed?: readonly (infer TName)[] }
    ? TName & string
    : never
  : never;

type UnionToIntersection<TUnion> = (
  TUnion extends unknown ? (argument: TUnion) => void : never
) extends (argument: infer TIntersection) => void
  ? TIntersection
  : never;

/** A trait object before `trait()` attaches `apply`. */
type CheckedTrait = {
  readonly name: string;
  readonly fields: Readonly<Record<string, object>>;
  readonly touch?: readonly string[];
  readonly sealed?: readonly string[];
  readonly indexes?: (columns: never) => unknown;
  readonly meta?: unknown;
};

/**
 * Checks one trait object.
 *
 * @param value - One entry of a traits list
 * @param where - `schema()` or the table name, for the error
 * @returns The same object when it is a trait
 */
export function checkTrait(value: unknown, where: string): CheckedTrait {
  if (!isRecord(value)) definition(`${where} traits must be a list of traits.`);
  const name = value.name;
  if (typeof name !== "string" || name.length === 0) definition(`${where} trait needs a name.`);
  const fields = value.fields;
  if (!isRecord(fields)) definition(`Trait ${name} needs a fields object.`);
  const known = Object.keys(fields);
  readNames(value.touch, name, "touch", known);
  readNames(value.sealed, name, "sealed", known);
  if (value.indexes !== undefined && typeof value.indexes !== "function") {
    definition(`Trait ${name} indexes must be a function that returns index() calls.`);
  }
  if (value.meta !== undefined && !isJson(value.meta, new Set())) {
    definition(
      `Trait ${name} meta must survive a JSON round trip: strings, finite numbers, booleans, null, arrays, and plain objects.`,
      "Remove undefined, functions, dates, bigint, and non-finite numbers from meta.",
    );
  }
  return value as CheckedTrait;
}

/**
 * Whether `value` is the same after `JSON.stringify` and `JSON.parse`.
 *
 * @param value - Any value
 * @param path - Objects on the way down, to refuse a cycle
 * @returns `true` for JSON data
 */
function isJson(value: unknown, path: Set<object>): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || path.has(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return false;
  path.add(value);
  const items = Array.isArray(value) ? value : Object.values(value);
  if (!Array.isArray(value) && Object.getOwnPropertySymbols(value).length > 0) return false;
  const ok = items.every((item) => isJson(item, path));
  path.delete(value);
  return ok;
}

/**
 * Fields the traits that apply to a table seal.
 *
 * Insert and update types leave these out, as the write path already refuses them.
 *
 * @param schemaTraits - Traits stored on the built schema
 * @param options - This table's `traits` and `omitDefaults`
 * @returns Field names
 */
export function sealedFields(
  schemaTraits: readonly Trait[] | undefined,
  options: Parameters<typeof contributedFields>[1],
): ReadonlySet<string> {
  const chosen = choose(
    options?.omitDefaults === undefined ? schemaTraits : undefined,
    options?.traits,
  );
  const names = new Set<string>();
  for (const trait of chosen ?? []) for (const field of trait.sealed ?? []) names.add(field);
  return names;
}

/**
 * Trait field builders that apply to one table, in catalog order.
 *
 * `emitRowTypes` uses this. `schema()` has already rejected a conflict.
 *
 * @param schemaTraits - Traits stored on the built schema
 * @param options - This table's `traits` and `omitDefaults`
 * @returns Field name and builder pairs. Empty when the table has no traits
 */
export function contributedFields(
  schemaTraits: readonly Trait[] | undefined,
  options:
    | { readonly traits?: readonly Trait[]; readonly omitDefaults?: { readonly reason: string } }
    | undefined,
): readonly (readonly [string, object])[] {
  const chosen = choose(
    options?.omitDefaults === undefined ? schemaTraits : undefined,
    options?.traits,
  );
  if (chosen === undefined) return [];
  const pairs: (readonly [string, object])[] = [];
  const seen = new Set<string>();
  for (const trait of chosen) {
    for (const field of Object.keys(trait.fields)) {
      if (seen.has(field)) continue;
      const builder = trait.fields[field];
      if (builder === undefined) continue;
      seen.add(field);
      pairs.push([field, builder]);
    }
  }
  return pairs;
}

function choose(
  schemaTraits: readonly Trait[] | undefined,
  local: readonly Trait[] | undefined,
): readonly Trait[] | undefined {
  const shared = schemaTraits ?? [];
  const own = local ?? [];
  if (shared.length === 0 && own.length === 0) return undefined;
  if (own.length === 0) return shared;
  if (shared.length === 0) return own;
  return [...shared, ...own];
}

function readNames(
  value: unknown,
  traitName: string,
  label: string,
  known: readonly string[],
): void {
  if (value === undefined) return;
  if (!Array.isArray(value))
    definition(`Trait ${traitName} ${label} must be a list of field names.`);
  for (const field of value) {
    if (typeof field === "string" && known.includes(field)) continue;
    definition(
      `Trait ${traitName} ${label} names ${String(field)}, which is not one of its fields. Accepted fields: ${known.join(", ")}.`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
