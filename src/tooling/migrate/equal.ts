/**
 * Structural equality for two catalogs.
 *
 * Introspection stamps the same provenance on every object, so the canonical
 * document is the comparison. Authoring text is not compared to a reprint.
 */

import { alignExtensionVersions } from "../../contracts/catalog/extension.js";
import { serializeCatalog, structureOf } from "../../contracts/catalog/document.js";
import type { Catalog } from "../../contracts/catalog/types.js";

/**
 * Reports whether two catalogs serialise to the same bytes, without what {@link structureOf}
 * leaves out.
 *
 * @param first - First catalog
 * @param second - Second catalog
 * @returns `true` when the canonical documents match
 */
export function catalogsEqual(first: Catalog, second: Catalog): boolean {
  const left = structureOf(first);
  const right = structureOf(second);
  if (!hasExtension(left) && !hasExtension(right)) {
    return serializeCatalog(left) === serializeCatalog(right);
  }
  return (
    serializeCatalog(alignExtensionVersions(left, right)) ===
    serializeCatalog(alignExtensionVersions(right, left))
  );
}

function hasExtension(catalog: Catalog): boolean {
  return catalog.objects.some((object) => object.kind === "extension");
}
