/**
 * What a plan does with text search configurations beyond creating them.
 *
 * Postgres does not rebuild a stored vector or an index entry when a mapping
 * changes, so every stored expression that names the configuration is computed
 * again. A drop runs last, and is refused while a declared object still reads it.
 */

import {
  readsSearchLanguage,
  sameDictionaries,
  SEARCH_TOKENS,
} from "../../contracts/catalog/search-language.js";
import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  IndexObject,
  SearchLanguageObject,
} from "../../contracts/catalog/types.js";
import { OkmError } from "../../contracts/error.js";

/** A configuration whose mapping the plan alters. */
export type SearchLanguageChange = {
  readonly before: SearchLanguageObject;
  readonly after: SearchLanguageObject;
};

/**
 * Whether two configurations map every token to the same dictionaries.
 *
 * @param left - One side
 * @param right - The other
 */
export function sameSearchMapping(
  left: SearchLanguageObject,
  right: SearchLanguageObject,
): boolean {
  return SEARCH_TOKENS.every((token) =>
    sameDictionaries(left.definition.mapping[token], right.definition.mapping[token]),
  );
}

/** The plan's sets, which {@link rebuildSearchReaders} adds to. */
export type ReaderPlan = {
  readonly beforeBy: ReadonlyMap<string, CatalogObject>;
  readonly afterBy: ReadonlyMap<string, CatalogObject>;
  readonly dropKeys: Set<string>;
  readonly createKeys: Set<string>;
  /** Stored generated columns dropped and added again. */
  readonly rebuilds: { readonly before: ColumnObject; readonly after: ColumnObject }[];
  /** Indexes built under another name, then swapped. */
  readonly storageReplaces: { readonly before: IndexObject; readonly after: IndexObject }[];
  /** Server major, when known. `set expression` exists from 17. */
  readonly postgres: number | undefined;
};

/** Readers the plan handles with a statement of its own. */
export type SearchReaders = {
  /** Stored generated columns set to the expression they already have. */
  readonly recomputes: ColumnObject[];
  /** Materialized views to refresh, by identity key. */
  readonly refreshes: ReadonlySet<string>;
};

/**
 * Marks every stored expression that names an altered configuration.
 *
 * An object the plan creates again, or already changes in a way that computes it again, is
 * left as it is.
 *
 * @param changes - Altered configurations
 * @param plan - The plan's sets
 * @returns The columns to set again and the materialized views to refresh
 */
export function rebuildSearchReaders(
  changes: readonly SearchLanguageChange[],
  plan: ReaderPlan,
): SearchReaders {
  const recomputes: ColumnObject[] = [];
  const refreshes = new Set<string>();
  if (changes.length === 0) return { recomputes, refreshes };
  const names = changes.map((change) => change.after.identity.name);
  const reads = (value: unknown): boolean => names.some((name) => readsSearchLanguage(value, name));
  const { beforeBy, afterBy, dropKeys, createKeys } = plan;
  for (const [key, after] of afterBy) {
    const before = beforeBy.get(key);
    if (before === undefined || dropKeys.has(key) || createKeys.has(key)) continue;
    if (after.kind === "column" && before.kind === "column") {
      const generated = after.definition.generated;
      if (generated?.stored !== true || !reads(generated.expression)) continue;
      // A changed expression already computes the column again.
      if (before.definition.generated?.expression !== generated.expression) continue;
      if ((plan.postgres ?? 0) >= 17) recomputes.push(after);
      else {
        plan.rebuilds.push({ before, after });
        dropKeys.add(key);
        createKeys.add(key);
      }
    } else if (after.kind === "index" && before.kind === "index") {
      if (!reads(after.definition)) continue;
      if (plan.storageReplaces.some((item) => item.after === after)) continue;
      // A partitioned table takes no concurrent swap on its parent.
      if (partitioned(afterBy, after)) {
        dropKeys.add(key);
        createKeys.add(key);
      } else plan.storageReplaces.push({ before, after });
    } else if (after.kind === "constraint") {
      if (!reads(after.definition)) continue;
      dropKeys.add(key);
      createKeys.add(key);
    } else if (after.kind === "materializedView" && after.definition.populate !== "later") {
      if (reads(after.definition.query)) refreshes.add(key);
    }
  }
  return { recomputes, refreshes };
}

function partitioned(objects: ReadonlyMap<string, CatalogObject>, index: IndexObject): boolean {
  for (const object of objects.values()) {
    if (object.kind === "table" && object.identity.name === index.identity.parent.name) {
      return object.definition.partition !== undefined;
    }
  }
  return false;
}

/**
 * The line a plan prints when the app fills a `tsvector` column itself.
 *
 * @param changes - Altered configurations
 * @param after - Catalog the plan reaches
 * @returns One note, or none
 */
export function searchLanguageNotes(
  changes: readonly SearchLanguageChange[],
  after: Catalog,
): readonly { readonly summary: string }[] {
  if (changes.length === 0) return [];
  const filled = after.objects.flatMap((object) =>
    object.kind === "column" &&
    object.definition.dataType === "tsvector" &&
    object.definition.generated === undefined
      ? [`${object.identity.parent.name}.${object.identity.name}`]
      : [],
  );
  if (filled.length === 0) return [];
  return [
    {
      summary: `The plan does not know whether ${filled.join(", ")} was built with a changed text search configuration. Write it again if it was.`,
    },
  ];
}

/**
 * Refuses to drop a configuration a declared object still reads.
 *
 * @param dropped - Configurations the plan drops
 * @param after - Catalog the plan reaches
 * @throws OkmError OKM1060 naming the reader
 */
export function refuseReadDrops(dropped: readonly SearchLanguageObject[], after: Catalog): void {
  for (const language of dropped) {
    const name = language.identity.name;
    const reader = after.objects.find((object) => readsSearchLanguage(object.definition, name));
    if (reader === undefined) continue;
    const on = "parent" in reader.identity ? `${reader.identity.parent.name}.` : "";
    const named = "name" in reader.identity ? `${on}${reader.identity.name}` : on;
    throw new OkmError(
      "OKM1060",
      `Text search configuration ${name} cannot be dropped while ${reader.kind} ${named} reads it.`,
      {
        fix: {
          summary:
            "Keep it in schema({ searchLanguages }), or change what reads it and run okm generate and okm migrate apply first.",
        },
      },
    );
  }
}
