/**
 * Grants remembered on a view, function, or schema while `schema()` builds.
 *
 * The catalog object does not store the option. Tooling reads it when it
 * attaches roles. A later `schema()` call for the same name replaces the slot.
 */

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
 * Moves sequence grants remembered under one schema into another.
 *
 * `placeCatalog` moves the sequence object. The slot is not a catalog object,
 * so the lookup after placement uses the new schema. Without this move the
 * declared grants stay under the schema `schema()` compiled, and only the
 * baseline `USAGE` and `SELECT` are attached.
 *
 * @param name - Sequence name
 * @param from - Schema the grants were remembered under
 * @param to - Schema the sequence was placed in
 */
export function moveSequenceGrants(name: string, from: string, to: string): void {
  if (from === to) return;
  const key = `sequence\0${from}\0${name}`;
  const grants = slots.get(key);
  if (grants === undefined) return;
  slots.delete(key);
  slots.set(`sequence\0${to}\0${name}`, grants);
}
