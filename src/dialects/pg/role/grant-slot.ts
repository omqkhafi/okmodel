/**
 * Grants remembered on a view, function, or schema while `schema()` builds.
 *
 * The catalog object does not store the option. Tooling reads it when it
 * attaches roles. A later `schema()` call for the same name replaces the slot.
 */

import type { CatalogObject } from "../../../contracts/catalog/types.js";

const slots = new Map<string, unknown>();
const batches = new WeakSet<object>();

/**
 * Clears grants from an earlier schema the first time this schema contributes.
 *
 * @param scope - The schema object `contribute` receives
 */
export function beginGrantBatch(scope: object): void {
  if (batches.has(scope)) return;
  batches.add(scope);
  slots.clear();
}

/**
 * Remembers `grants` for one object.
 *
 * @param kind - `view`, `materializedView`, `function`, or `namespace`
 * @param schema - Schema name
 * @param name - Object name
 * @param grants - The option, stored as given
 */
export function rememberGrants(kind: string, schema: string, name: string, grants: unknown): void {
  if (grants === undefined) return;
  slots.set(`${kind}\0${schema}\0${name}`, grants);
}

/**
 * Reads the grants remembered for one object.
 *
 * @param kind - Object kind
 * @param schema - Schema name
 * @param name - Object name
 * @returns The option, or `undefined` when the builder did not set one
 */
export function readGrants(kind: string, schema: string, name: string): unknown {
  return slots.get(`${kind}\0${schema}\0${name}`);
}

/**
 * The slot kind an object's declared grants are remembered under.
 *
 * A sequence, view, materialized view, function, and procedure each have a
 * slot keyed by schema and name. Other kinds have none, or keep their grants
 * elsewhere.
 *
 * @param object - A catalog object
 * @returns The `kind` for {@link rememberGrants}, or `undefined` when the object has no slot
 */
export function grantSlotKind(object: CatalogObject): string | undefined {
  switch (object.kind) {
    case "sequence":
    case "view":
    case "materializedView":
      return object.kind;
    case "function":
      return object.definition.routine === "procedure" ? "procedure" : "function";
    default:
      return undefined;
  }
}

/**
 * Moves the grants remembered for one object from one schema to another.
 *
 * `placeCatalog` moves the object into the namespace from `defineConfig`. A
 * slot is not a catalog object, so the lookup after placement uses the new
 * schema. Without this move the declared grants stay under the schema
 * `schema()` compiled, and only the baseline privileges are attached.
 *
 * @param kind - Slot kind from {@link grantSlotKind}
 * @param name - Object name
 * @param from - Schema the grants were remembered under
 * @param to - Schema the object was placed in
 */
export function moveGrants(kind: string, name: string, from: string, to: string): void {
  if (from === to) return;
  const key = `${kind}\0${from}\0${name}`;
  const grants = slots.get(key);
  if (grants === undefined) return;
  slots.delete(key);
  slots.set(`${kind}\0${to}\0${name}`, grants);
}
