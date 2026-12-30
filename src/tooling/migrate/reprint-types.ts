/**
 * The types and extensions a catalog declares, in the shape a scratch table needs.
 *
 * Kept apart from `drift.ts` so a caller that only builds a scratch table does
 * not load the database client.
 */

import { isComposite } from "../../contracts/catalog/composite.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { isRange } from "../../contracts/catalog/range.js";
import type { Catalog } from "../../contracts/catalog/types.js";
import {
  splitTypeName,
  type ExtensionHome,
  type ExtensionTypes,
  type ReprintType,
} from "../../dialects/pg/introspect.js";

/**
 * Schema of each extension type a scratch column must name.
 *
 * An enum or domain is a temporary stand-in and is not in this map. `citext`
 * installed in `extensions` is `"extensions"."citext"`, so a session whose
 * `search_path` is another schema still sees it.
 *
 * @param source - Catalog being reprinted
 * @returns Type name to install schema
 */
export function extensionTypeSchemas(source: Catalog): ExtensionTypes {
  const homes = new Map<string, string>();
  for (const object of source.objects) {
    if (object.kind === "extension") homes.set(object.identity.name, object.definition.schema);
  }
  const types = new Map<string, ExtensionHome>();
  const note = (dataType: string, extension: string): void => {
    const schema = homes.get(extension);
    if (schema === undefined) return;
    const { name } = splitTypeName(dataType);
    if (name.length > 0) types.set(name, { schema, extension });
  };
  for (const object of source.objects) {
    if (object.kind === "column") {
      for (const edge of object.dependencies) {
        if (edge.target.kind === "extension") note(object.definition.dataType, edge.target.name);
      }
    }
    if (object.kind === "type" && isDomain(object.definition)) {
      for (const edge of object.dependencies) {
        if (edge.target.kind === "extension") note(object.definition.base, edge.target.name);
      }
    }
  }
  return types;
}

export function reprintTypes(source: Catalog): readonly ReprintType[] {
  const types: ReprintType[] = [];
  for (const object of source.objects) {
    if (object.kind !== "type") continue;
    // A type okm manages has a schema the text may name. Another keeps it: nothing requalifies it.
    const { namespace } = object.identity;
    const placed =
      object.owner === "external" || object.owner === "ignored" || namespace.form !== "static"
        ? {}
        : { schema: namespace.name };
    if (isRange(object.definition)) {
      types.push({
        ...placed,
        name: object.identity.name,
        subtype: object.definition.subtype,
        multirange: object.definition.multirange,
        ...(object.definition.subtypeDiff !== undefined
          ? { subtypeDiff: object.definition.subtypeDiff }
          : {}),
      });
      continue;
    }
    if (isComposite(object.definition)) {
      types.push({
        ...placed,
        name: object.identity.name,
        fields: object.definition.fields.map((field) => ({
          name: field.name,
          dataType: field.dataType,
        })),
      });
      continue;
    }
    types.push(
      isDomain(object.definition)
        ? { ...placed, name: object.identity.name, base: object.definition.base }
        : { ...placed, name: object.identity.name, labels: object.definition.labels },
    );
  }
  return types;
}
