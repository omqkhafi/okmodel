/**
 * Which column owns each sequence.
 *
 * PostgreSQL drops an owned sequence with its column or its table, so a plan that
 * drops one of them writes no `drop sequence` for it. It refuses to take the sequence
 * of an identity column off that column, so that one always goes with it. A snapshot records the link
 * as `ownedBy` on the sequence. `okm push` reads it from the database. A snapshot
 * written before the record gets it from the statements of the migration files,
 * which are what the database was told (decision:the-snapshot-records-which-column-owns-a-sequence).
 */

import { decodeUnicodeNames } from "../../dialects/sql-scan.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import type { Catalog, ColumnObject, SequenceObject } from "../../contracts/catalog/types.js";
import { sequenceUsers } from "../../dialects/pg/sequence-home.js";

/** The column that owns a sequence. */
export type Owner = { readonly table: string; readonly column: string };

/** Owners by sequence name. A sequence that is not in the map has none. */
export type Owners = Map<string, Owner>;

/**
 * The column a new sequence is owned by: the first that reads it. None when a
 * reader is in another schema than the sequence, where PostgreSQL refuses a link.
 *
 * @param readers - Columns whose default reads the sequence, in catalog order
 * @param homeOf - Schema of a table or a sequence, by name
 * @param name - Sequence name
 */
export function firstReader(
  readers: readonly ColumnObject[] | undefined,
  homeOf: (name: string) => string,
  name: string,
): Owner | undefined {
  const first = readers?.[0];
  if (first === undefined) return undefined;
  const home = homeOf(name);
  if (readers?.some((column) => homeOf(column.identity.parent.name) !== home)) return undefined;
  return { table: first.identity.parent.name, column: first.identity.name };
}

/** What a plan does about the sequences whose owner or readers it changes. */
export type SequenceDrops = {
  /** Taken off their column first, so the drop of that column or table leaves them. */
  readonly release: readonly SequenceObject[];
  /** Identity keys of those PostgreSQL drops with the column or the table. */
  readonly taken: ReadonlySet<string>;
  /** Identity keys of those a default reads: they drop after every column and default. */
  readonly late: ReadonlySet<string>;
  /** A column that still reads a sequence whose owner goes and that the schema no longer has. */
  readonly stranded?: { readonly sequence: SequenceObject; readonly column: ColumnObject };
};

const CALLS = /\bnextval\(\s*'(?:(?:"(?:[^"]|"")*"|\w+)\.)?"?(\w+)"?'/gi;

/**
 * The columns whose default calls `nextval` on each sequence, however the default is
 * written. PostgreSQL holds the sequence for every one of them.
 */
function callers(source: Catalog): ReadonlyMap<string, readonly ColumnObject[]> {
  const found = new Map<string, ColumnObject[]>();
  for (const object of source.objects) {
    if (object.kind !== "column") continue;
    for (const [, name = ""] of (object.definition.defaultExpression ?? "").matchAll(CALLS)) {
      const held = found.get(name);
      if (held === undefined) found.set(name, [object]);
      else held.push(object);
    }
  }
  return found;
}

/**
 * Sorts the sequences of the old catalog by what dropping their owner does to them.
 *
 * @param request - The old catalog after renames, the new one, what the plan drops,
 * and the names of the sequences that are already off their column
 */
export function sequenceDrops(request: {
  readonly before: Catalog;
  readonly after: Catalog;
  readonly dropKeys: ReadonlySet<string>;
  readonly droppedTables: ReadonlySet<string>;
  readonly released: ReadonlySet<string>;
}): SequenceDrops {
  const { dropKeys, droppedTables } = request;
  const release: SequenceObject[] = [];
  const taken = new Set<string>();
  const late = new Set<string>();
  let stranded: SequenceDrops["stranded"];
  const users = sequenceUsers(request.before.objects);
  const read = callers(request.before);
  const still = callers(request.after);
  const columnDrops = new Set<string>();
  const identities = new Set<string>();
  for (const object of request.before.objects) {
    if (object.kind !== "column") continue;
    const column = `${object.identity.parent.name}.${object.identity.name}`;
    if (dropKeys.has(identityKey(object.identity))) columnDrops.add(column);
    if (object.definition.identity !== undefined) identities.add(column);
  }
  for (const object of request.before.objects) {
    if (object.kind !== "sequence") continue;
    const name = object.identity.name;
    const key = identityKey(object.identity);
    const dropped = dropKeys.has(key);
    const readers = read.get(name) ?? [];
    // A snapshot with no record, from a caller with no migration files: the first reader.
    const recorded = object.definition.ownedBy;
    const owner =
      recorded === "none" || request.released.has(name)
        ? undefined
        : (recorded ?? firstReader(users.get(name), () => "", name));
    const ownerGoes =
      owner !== undefined &&
      (droppedTables.has(owner.table) || columnDrops.has(`${owner.table}.${owner.column}`));
    if (ownerGoes) {
      if (identities.has(`${owner.table}.${owner.column}`)) {
        taken.add(key);
        continue;
      }
      const along = (column: ColumnObject): boolean =>
        droppedTables.has(owner.table)
          ? column.identity.parent.name === owner.table
          : column.identity.parent.name === owner.table && column.identity.name === owner.column;
      // Another column's default holds the sequence, so PostgreSQL refuses the drop of the owner.
      if (dropped && readers.every(along)) {
        taken.add(key);
        continue;
      }
      release.push(object);
      const reader = dropped ? still.get(name)?.[0] : undefined;
      if (reader !== undefined) stranded ??= { sequence: object, column: reader };
    }
    if (dropped && readers.length > 0) late.add(key);
  }
  return { release, taken, late, ...(stranded === undefined ? {} : { stranded }) };
}

/** The owners a catalog records. `undefined` when one of its sequences has no record. */
export function recordedOwners(source: Catalog): Owners | undefined {
  const owners: Owners = new Map();
  for (const object of source.objects) {
    if (object.kind !== "sequence") continue;
    const owner = object.definition.ownedBy;
    if (owner === undefined) return undefined;
    if (owner !== "none") owners.set(object.identity.name, owner);
  }
  return owners;
}

/** The catalog with every sequence's `ownedBy` set from `owners`. */
export function withOwners(source: Catalog, owners: Owners): Catalog {
  if (!source.objects.some((object) => object.kind === "sequence")) return source;
  const objects = source.objects.map((object) => {
    if (object.kind !== "sequence") return object;
    const ownedBy = owners.get(object.identity.name) ?? ("none" as const);
    return { ...object, definition: { ...object.definition, ownedBy } };
  });
  return { version: source.version, objects };
}

const NAME = String.raw`"((?:[^"]|"")*)"`;
const QUALIFIED = String.raw`(?:${NAME}\.)?${NAME}`;
const OWNED = new RegExp(
  String.raw`^alter sequence (?:if exists )?${QUALIFIED} owned by (?:none|${QUALIFIED}\.${NAME})`,
  "i",
);
const DROPPED = new RegExp(String.raw`^drop (table|sequence) (?:if exists )?${QUALIFIED}`, "i");
const ALTERED = new RegExp(
  String.raw`^alter table (?:if exists )?(?:only )?${QUALIFIED} ` +
    String.raw`(?:rename to ${NAME}|rename column ${NAME} to ${NAME}|drop column (?:if exists )?${NAME})`,
  "i",
);

function unquoted(name: string | undefined): string {
  return (name ?? "").replaceAll('""', '"');
}

/**
 * Applies to `owners` what a migration's statements do to them.
 *
 * @param owners - Owners before the migration. Changed in place
 * @param steps - The migration's statements, in order
 * @returns `owners`
 */
export function replayOwners(owners: Owners, steps: readonly { readonly sql: string }[]): Owners {
  const forget = (gone: (owner: Owner) => boolean): void => {
    for (const [name, owner] of owners) if (gone(owner)) owners.delete(name);
  };
  const move = (from: (owner: Owner) => boolean, to: (owner: Owner) => Owner): void => {
    for (const [name, owner] of owners) if (from(owner)) owners.set(name, to(owner));
  };
  for (const step of steps) {
    const sql = decodeUnicodeNames(step.sql).trim();
    const owned = OWNED.exec(sql);
    if (owned !== null) {
      const name = unquoted(owned[2]);
      if (owned[5] === undefined) owners.delete(name);
      else owners.set(name, { table: unquoted(owned[4]), column: unquoted(owned[5]) });
      continue;
    }
    const dropped = DROPPED.exec(sql);
    if (dropped !== null) {
      const name = unquoted(dropped[3]);
      if (dropped[1]?.toLowerCase() === "sequence") owners.delete(name);
      else forget((owner) => owner.table === name);
      continue;
    }
    const altered = ALTERED.exec(sql);
    if (altered === null) continue;
    const table = unquoted(altered[2]);
    const [, , , renamed, from, to, column] = altered;
    if (renamed !== undefined) {
      move(
        (owner) => owner.table === table,
        (owner) => ({ table: unquoted(renamed), column: owner.column }),
      );
    } else if (from !== undefined) {
      move(
        (owner) => owner.table === table && owner.column === unquoted(from),
        () => ({ table, column: unquoted(to) }),
      );
    } else {
      forget((owner) => owner.table === table && owner.column === unquoted(column));
    }
  }
  return owners;
}
