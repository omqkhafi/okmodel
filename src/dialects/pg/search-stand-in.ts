/**
 * Lets a scratch check or a reprint read SQL that names a configuration the server may not have.
 *
 * Both run on temporary objects before the first push, and `pg_temp` is not searched for a
 * text search configuration. Each declared name is swapped for a shipped one that no text of
 * the catalog uses, and swapped back in what comes out.
 */

import {
  holdsSearchLanguageLiteral,
  rewriteSearchLanguageUses,
  searchLanguageLiteral,
} from "../../contracts/catalog/search-language.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";

/** Configurations every supported major ships. */
const SHIPPED = ["french", "german", "italian", "spanish", "dutch", "swedish", "danish", "finnish"];

/** The declared name, the shipped name that stands for it, and the schema it is declared in. */
type Swap = {
  readonly declared: string;
  readonly shipped: string;
  readonly schema: string | undefined;
};

function swapsOf(source: Catalog): readonly Swap[] {
  const declared = source.objects.flatMap((object) =>
    object.kind === "searchLanguage" ? [object.identity] : [],
  );
  if (declared.length === 0) return [];
  const free = SHIPPED.filter(
    (name) => !source.objects.some((object) => holdsSearchLanguageLiteral(object.definition, name)),
  );
  return declared.flatMap(({ name, namespace }, index) => {
    const shipped = free[index];
    const schema = namespace.form === "static" ? namespace.name : undefined;
    return shipped === undefined ? [] : [{ declared: name, shipped, schema }];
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
 * A use that names the catalog schema loses it, so both spellings reprint and compare the same.
 * One that names another schema is another configuration. A bare literal is swapped anywhere,
 * since it comes back as it was.
 */
function swapText(swaps: readonly Swap[]): (source: string) => string {
  return (source) =>
    swaps.reduce((text, { declared, shipped, schema }) => {
      const stand = `'${shipped}'`;
      return rewriteSearchLanguageUses(text, declared, (literal, named) =>
        named === undefined || named === schema ? stand : literal,
      ).replaceAll(`'${declared}'`, stand);
    }, source);
}

function restoreText(swaps: readonly Swap[]): (source: string) => string {
  return (source) =>
    swaps.reduce(
      (text, { declared, shipped }) =>
        text.replace(searchLanguageLiteral(shipped), `'${declared}'`),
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
 * A use that named the catalog schema comes back without it, whether or not the reprint changed
 * the text. A function the reprint leaves alone comes back as it was given: Postgres stores a
 * body as written, and a push creates the function from this text.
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
  // By identity: a reprint that rewrites an argument default returns a new object.
  const functions = new Map(
    swapped.objects.flatMap((object, index) => {
      const given = source.objects[index];
      return object.kind === "function" && given?.kind === "function"
        ? [[identityKey(object.identity), { swapped: object, given }] as const]
        : [];
    }),
  );
  const printed = await reprint(swapped);
  const restore = restoreText(swaps);
  const restored = (object: CatalogObject): CatalogObject =>
    definitions({ version: printed.version, objects: [object] }, restore).objects[0] ?? object;
  return {
    version: printed.version,
    objects: printed.objects.map((object) => {
      const held =
        object.kind === "function" ? functions.get(identityKey(object.identity)) : undefined;
      if (object.kind !== "function" || held === undefined) return restored(object);
      // A reprinted body is restored. One the reprint left alone comes back as it was given.
      if (object.definition.body !== held.swapped.definition.body) return restored(object);
      if (object === held.swapped) return held.given;
      const { arguments: list } = (restored(object) as typeof object).definition;
      return { ...held.given, definition: { ...held.given.definition, arguments: list } };
    }),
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
