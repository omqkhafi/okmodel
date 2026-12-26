/**
 * The names `searchLanguage()` values were declared with, and the check that a
 * schema which prints one lists it.
 *
 * A leaf the catalog compiler reads, so an app that never imports
 * `okmodel/pg/search` loads no configuration code.
 */

import { OkmError } from "../../contracts/error.js";
import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";

/** Every name a `searchLanguage()` value of this process has. */
export const declaredSearchLanguages: Set<string> = new Set();

/**
 * Refuses a catalog whose SQL reads a `searchLanguage()` value it does not list.
 *
 * @param source - Catalog with its expressions printed
 */
export function refuseUnlistedLanguages(source: Catalog): void {
  if (declaredSearchLanguages.size === 0) return;
  const listed = new Set<string>();
  for (const object of source.objects) {
    if (object.kind === "searchLanguage") listed.add(object.identity.name);
  }
  for (const name of declaredSearchLanguages) {
    if (listed.has(name)) continue;
    const reader = source.objects.find((object) => reads(object, name));
    if (reader === undefined) continue;
    throw new OkmError(
      "OKM1060",
      `${reader.identity.kind} ${reader.provenance.name} uses the text search configuration ${name}, which the schema does not list.`,
      { fix: { summary: `Add it to schema({ searchLanguages: [...] }).` } },
    );
  }
}

/** `to_tsvector('name', ...)` in any stored text of the object. */
function reads(object: CatalogObject, name: string): boolean {
  return JSON.stringify(object.definition).includes(`to_tsvector('${name}'`);
}
