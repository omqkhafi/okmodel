/**
 * A live table that shares its name with a declared table of another schema
 * (`decision:a-namesake-table-in-another-schema-is-left-in-place`).
 *
 * The planner looks a table up by its name, so it would read the two as one: move the live one,
 * or merge their columns. A namesake okm did not declare is not okm's, so a comparison leaves it,
 * and what hangs on it, out before it plans.
 */

import type { DeclaredRename } from "../../contracts/catalog/rename.js";
import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { OkmError } from "../../contracts/error.js";

/** One table that would move, though nothing shows okm declared it. */
export type UnprovenMove = {
  /** `schema.table` in the database. */
  readonly from: string;
  /** `schema.table` the schema declares. */
  readonly to: string;
};

/** The catalog without its namesakes, and those as `schema.table`, in name order. */
export type Namesakes = {
  readonly live: Catalog;
  readonly left: readonly string[];
  /** Tables kept in `live`, so a plan would move them, with no proof they are okm's. */
  readonly unproven: readonly UnprovenMove[];
};

/**
 * Takes the namesakes out of a catalog read from a database.
 *
 * A table recorded as declared in its schema is the one a `namespace` change moves, so it stays
 * while the schema it moves to has no table of that name. One that nothing can answer for stays
 * too, and is listed in `unproven`, which the caller refuses or was told to move.
 *
 * @param live - Catalog read from the database, each table in its own schema
 * @param declared - Catalog the schema declares
 * @param wasDeclared - Whether okm has declared the table in that schema on this database, or
 * `undefined` when nothing records it
 * @param renames - Declared renames
 * @returns `live` itself when it holds no namesake
 */
export function omitNamesakes(
  live: Catalog,
  declared: Catalog,
  wasDeclared: (schema: string, name: string) => boolean | undefined,
  renames: readonly DeclaredRename[] = [],
): Namesakes {
  const homes = new Map<string, Set<string>>();
  for (const [schema, name] of tablesOf(declared)) {
    const held = homes.get(name);
    if (held === undefined) homes.set(name, new Set([schema]));
    else held.add(schema);
  }
  const renamedTo = new Map<string, string>();
  for (const rename of renames) if (rename.kind === "table") renamedTo.set(rename.from, rename.to);
  const present = new Set(tablesOf(live).map(([schema, name]) => `${schema}.${name}`));
  const left = new Set<string>();
  const unproven: UnprovenMove[] = [];
  for (const [schema, name] of tablesOf(live)) {
    const next = renamedTo.get(name) ?? name;
    const declaredIn = homes.get(next);
    if (declaredIn === undefined || declaredIn.has(schema)) continue;
    const taken = [...declaredIn].some(
      (other) => present.has(`${other}.${next}`) || present.has(`${other}.${name}`),
    );
    const held = taken ? false : wasDeclared(schema, name);
    if (held === false) left.add(`${schema}.${name}`);
    if (held !== undefined) continue;
    for (const home of declaredIn) {
      unproven.push({ from: `${schema}.${name}`, to: `${home}.${next}` });
    }
  }
  if (left.size === 0) return { live, left: [], unproven };
  return { live: without(live, declared, left), left: [...left].sort(), unproven };
}

/**
 * Refuses to move a table that nothing shows okm declared (OKM1827).
 *
 * @param unproven - What {@link omitNamesakes} could not answer for
 */
export function refuseUnprovenMoves(unproven: readonly UnprovenMove[]): void {
  if (unproven.length === 0) return;
  const moves = unproven
    .map(({ from, to }) => `table ${from} would move to ${to}`)
    .sort()
    .join(", ");
  throw new OkmError(
    "OKM1827",
    `Nothing shows that OKModel declared these tables: ${moves}. If a table is okm's, run okm push --allow-table-move. If it is not, rename it, or give the declared table another sqlName.`,
    {
      fix: {
        summary:
          "Pass --allow-table-move to okm push to move it, or rename it, or give the declared table another sqlName.",
      },
    },
  );
}

/** The line that reports one table {@link omitNamesakes} left out. */
export function namesakeNotice(table: string): string {
  return `OKM2107 table ${table} is not in the schema. okm leaves it in place.`;
}

function tablesOf(source: Catalog): readonly (readonly [string, string])[] {
  return source.objects.flatMap((object) =>
    object.kind === "table" && object.identity.namespace.form === "static"
      ? [[object.identity.namespace.name, object.identity.name] as const]
      : [],
  );
}

/** The `schema.table` an object hangs on: its parent, its grant target, or a sequence's owner. */
function ownerOf(object: CatalogObject): string | undefined {
  const identity = object.identity;
  const ref =
    identity.kind === "table"
      ? identity
      : "parent" in identity
        ? identity.parent
        : identity.kind === "grant" && identity.object.kind === "table"
          ? identity.object
          : object.kind === "sequence"
            ? object.dependencies.find((edge) => edge.target.kind === "table")?.target
            : undefined;
  if (ref === undefined || !("namespace" in ref) || ref.namespace.form !== "static") {
    return undefined;
  }
  return `${ref.namespace.name}.${(ref as { readonly name: string }).name}`;
}

/**
 * The catalog without the tables in `left`, what hangs on them, and every undeclared type,
 * sequence, function, or extension that only they use. Dropping one of those would fail on the
 * table that stays.
 */
function without(live: Catalog, declared: Catalog, left: ReadonlySet<string>): Catalog {
  const wanted = new Set(declared.objects.map((object) => identityKey(object.identity)));
  const gone = new Set<string>();
  const used = new Set<string>();
  let kept: CatalogObject[] = [];
  const drop = (object: CatalogObject): void => {
    gone.add(identityKey(object.identity));
    for (const edge of object.dependencies) used.add(identityKey(edge.target));
  };
  for (const object of live.objects) {
    const owner = ownerOf(object);
    if (owner !== undefined && left.has(owner)) drop(object);
    else kept.push(object);
  }
  for (let size = -1; size !== gone.size;) {
    size = gone.size;
    const needed = new Set(
      kept.flatMap((object) => object.dependencies.map((edge) => identityKey(edge.target))),
    );
    kept = kept.filter((object) => {
      const identity = object.identity;
      const key = identityKey(identity);
      // A grant on a sequence that went. One on a table went with its owner.
      const onGone =
        identity.kind === "grant" &&
        identity.object.kind === "sequence" &&
        gone.has(identityKey({ ...identity.object, kind: "sequence" }));
      const orphan =
        (identity.kind === "type" ||
          identity.kind === "sequence" ||
          identity.kind === "function" ||
          identity.kind === "extension") &&
        used.has(key) &&
        !needed.has(key) &&
        !wanted.has(key);
      if (!onGone && !orphan) return true;
      drop(object);
      return false;
    });
  }
  return { version: live.version, objects: kept };
}
