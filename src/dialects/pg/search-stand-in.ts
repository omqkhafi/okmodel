/**
 * Lets a scratch check or a reprint read SQL that names a configuration the server may not have.
 *
 * Both run on temporary objects before the first push, and `pg_temp` is not searched for a
 * text search configuration. Each declared name is swapped for a shipped one that no text of
 * the catalog uses, and swapped back in what comes out.
 */

import {
  holdsSearchLanguageLiteral,
  searchLanguageLiteral,
  searchLanguageUses,
} from "../../contracts/catalog/search-language.js";
import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";

/** Configurations every supported major ships. */
const SHIPPED = ["french", "german", "italian", "spanish", "dutch", "swedish", "danish", "finnish"];

/** One swap: the declared name and the shipped name that stands for it. */
type Swap = readonly [declared: string, shipped: string];

function swapsOf(source: Catalog): readonly Swap[] {
  const declared = source.objects.flatMap((object) =>
    object.kind === "searchLanguage" ? [object.identity.name] : [],
  );
  if (declared.length === 0) return [];
  const free = SHIPPED.filter(
    (name) => !source.objects.some((object) => holdsSearchLanguageLiteral(object.definition, name)),
  );
  return declared.flatMap((name, index) => {
    const shipped = free[index];
    return shipped === undefined ? [] : [[name, shipped] as const];
  });
}

/** Every string under `value`, rewritten. The same object comes back when none changed. */
function rewrite<T>(value: T, text: (source: string) => string): T {
  if (typeof value === "string") return text(value) as T;
  if (typeof value !== "object" || value === null) return value;
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    const next = rewrite(item as unknown, text);
    changed ||= next !== item;
    return [key, next] as const;
  });
  if (!changed) return value;
  return (
    Array.isArray(value) ? entries.map(([, item]) => item) : Object.fromEntries(entries)
  ) as T;
}

/**
 * A literal with a schema comes back without it, so it is swapped only where it is used as a
 * configuration. A bare one is swapped anywhere, since it comes back as it was.
 */
function swapText(swaps: readonly Swap[]): (source: string) => string {
  return (source) =>
    swaps.reduce((text, [declared, shipped]) => {
      const stand = `'${shipped}'`;
      return text
        .replace(searchLanguageUses(declared), (use) =>
          use.replace(searchLanguageLiteral(declared), stand),
        )
        .replaceAll(`'${declared}'`, stand);
    }, source);
}

function restoreText(swaps: readonly Swap[]): (source: string) => string {
  return (source) =>
    swaps.reduce(
      (text, [declared, shipped]) => text.replace(searchLanguageLiteral(shipped), `'${declared}'`),
      source,
    );
}

function definitions(source: Catalog, text: (value: string) => string): Catalog {
  return {
    version: source.version,
    objects: source.objects.map((object) => {
      const definition = rewrite(object.definition, text);
      return definition === object.definition
        ? object
        : ({ ...object, definition } as CatalogObject);
    }),
  };
}

/**
 * Runs a reprint with each declared configuration stood in for.
 *
 * An object the reprint leaves alone comes back as it was given.
 *
 * @param source - Catalog to reprint
 * @param reprint - The reprint
 * @returns What it returned, with the declared names back
 */
export async function withSearchStandIns(
  source: Catalog,
  reprint: (catalog: Catalog) => Promise<Catalog>,
): Promise<Catalog> {
  const swaps = swapsOf(source);
  if (swaps.length === 0) return reprint(source);
  const swapped = definitions(source, swapText(swaps));
  const originals = new Map(
    swapped.objects.map((object, index) => [object, source.objects[index]]),
  );
  const printed = await reprint(swapped);
  const restore = restoreText(swaps);
  return {
    version: printed.version,
    objects: printed.objects.map(
      (object) =>
        originals.get(object) ??
        definitions({ version: printed.version, objects: [object] }, restore).objects[0] ??
        object,
    ),
  };
}

/**
 * The statements of a scratch check with each declared configuration stood in for.
 *
 * @param source - Catalog the statements were written from
 * @param statements - Scratch statements
 * @returns The statements a server without the configurations can run
 */
export function standInStatements(
  source: Catalog,
  statements: readonly string[],
): readonly string[] {
  const swaps = swapsOf(source);
  return swaps.length === 0 ? statements : statements.map(swapText(swaps));
}
