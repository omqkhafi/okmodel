/**
 * Tables in more than one schema, for the planner.
 *
 * A catalog that `placeCatalog` made names each table's schema in its identity. A plan for it
 * writes every statement of a table, and of what hangs on the table, in that schema. A table
 * whose `namespace` option changed is moved with `alter table ... set schema`, not dropped.
 */

import type { DeclaredRename } from "../../contracts/catalog/rename.js";
import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  TableObject,
} from "../../contracts/catalog/types.js";
import type { DdlDialect, DdlStep, LogicalChange } from "../../dialects/ddl.js";
import { relocateTables, tableNamespaces } from "../../dialects/pg/place-catalog.js";
import { nextvalName, sequenceUsers, withDefault } from "../../dialects/pg/sequence-home.js";

/** One table that changes schema in a plan. */
export type TableMove = {
  /** SQL name in the stored catalog. A declared rename happens after the move. */
  readonly name: string;
  readonly from: string;
  readonly to: string;
};

/** One sequence a plan has to change, apart from what moving its table does. */
export type SequenceMove = {
  readonly name: string;
  readonly from: string;
  readonly to: string;
};

/** The catalog with its moved tables and sequences put in their new schema, and the moves. */
export type Moved = {
  readonly before: Catalog;
  readonly moves: readonly TableMove[];
  /**
   * Sequences to take off their column before any table moves. PostgreSQL moves an owned
   * sequence with its table, and these must not follow it.
   */
  readonly releases: readonly SequenceMove[];
  /** Sequences that change schema and no table move carries. */
  readonly sequences: readonly SequenceMove[];
};

/**
 * Finds the tables whose schema differs between the stored and the declared catalog.
 *
 * A table that is renamed in the same plan is matched through the rename, so one step moves it
 * and another renames it. A sequence one column owns follows its table with no step of its own.
 * A sequence that changes schema for another reason, such as a second column starting to use it,
 * is moved by itself and keeps its value.
 *
 * @param before - Catalog the last apply stored
 * @param after - Catalog the schema declares now
 * @param renames - Declared renames
 * @returns The stored catalog with those objects in their new schema, and the moves in name order
 */
export function planMoves(
  before: Catalog,
  after: Catalog,
  renames: readonly DeclaredRename[],
): Moved {
  const then = tableNamespaces(before);
  const now = tableNamespaces(after);
  const renamedTo = new Map<string, string>();
  for (const rename of renames) if (rename.kind === "table") renamedTo.set(rename.from, rename.to);
  const moves: TableMove[] = [];
  const targets = new Map<string, string>();
  for (const object of before.objects) {
    if (object.kind !== "table" || object.identity.namespace.form !== "static") continue;
    const name = object.identity.name;
    const from = object.identity.namespace.name;
    const to = now.get(renamedTo.get(name) ?? name);
    if (to === undefined || to === from || then.get(name) !== from) continue;
    moves.push({ name, from, to });
    targets.set(name, to);
  }
  moves.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const tableMoves = new Map(moves.map((move) => [move.name, move]));
  const releases: SequenceMove[] = [];
  const sequences: SequenceMove[] = [];
  const users = sequenceUsers(before.objects);
  for (const object of before.objects) {
    if (object.kind !== "sequence" || object.identity.namespace.form !== "static") continue;
    const name = object.identity.name;
    const from = object.identity.namespace.name;
    const columns = (users.get(name) ?? []).map((column) => column.identity.parent.name);
    const edge = object.dependencies.find((item) => item.target.kind === "table");
    const owner =
      edge?.target.kind === "table"
        ? edge.target.name
        : columns.length === 1
          ? columns[0]
          : undefined;
    const move = owner === undefined ? undefined : tableMoves.get(owner);
    const carried = move !== undefined && move.from === from;
    // A renamed identity sequence has another name after the plan. It still goes with its table.
    const to = now.get(name) ?? (carried ? move.to : undefined);
    if (to === undefined) continue;
    if (carried && to === move.to) {
      targets.set(name, to);
      continue;
    }
    if (to !== from) {
      targets.set(name, to);
      sequences.push({ name, from, to });
    }
    if (to !== from || columns.some((column) => tableMoves.has(column))) {
      releases.push({ name, from, to });
    }
  }
  const relocated = relocateTables(before, targets);
  return {
    before: targets.size === 0 ? relocated : alignDefaults(relocated, after, targets, renamedTo),
    moves,
    releases,
    sequences,
  };
}

/**
 * The stored defaults of what moved, written the way the schema writes them now.
 *
 * PostgreSQL holds a default by the sequence's identity, not its name, so a move needs no
 * `set default` step.
 */
function alignDefaults(
  source: Catalog,
  after: Catalog,
  targets: ReadonlyMap<string, string>,
  renamedTo: ReadonlyMap<string, string>,
): Catalog {
  const declared = new Map<string, ColumnObject>();
  for (const object of after.objects) {
    if (object.kind !== "column") continue;
    declared.set(`${object.identity.parent.name}.${object.identity.name}`, object);
  }
  const objects = source.objects.map((object) => {
    if (object.kind !== "column") return object;
    const table = object.identity.parent.name;
    const name = nextvalName(object.definition.defaultExpression);
    if (name === undefined || !(targets.has(name) || targets.has(table))) return object;
    const next = declared.get(`${renamedTo.get(table) ?? table}.${object.identity.name}`);
    const expression = next?.definition.defaultExpression;
    if (expression === undefined || nextvalName(expression) !== name) return object;
    return withDefault(object, expression);
  });
  return { version: source.version, objects };
}

/**
 * The schemas, besides the catalog schema, that managed tables declare.
 *
 * An external table is the owner's, so its schema is not read here.
 *
 * @param source - The catalog the schema declares, placed
 * @param base - The catalog schema
 * @returns Each schema mapped to itself, the form introspection takes
 */
export function outsideSchemas(source: Catalog, base: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const object of source.objects) {
    if (object.kind !== "table" || object.owner !== "managed") continue;
    const namespace = object.identity.namespace;
    if (namespace.form === "static" && namespace.name !== base) {
      found.set(namespace.name, namespace.name);
    }
  }
  return found;
}

/**
 * Every schema a catalog declares objects in: the catalog schema first, then each schema a
 * managed table, view, materialized view, or function names, in name order.
 *
 * One reader asks here rather than building its own list, so what reads the database sees the
 * same schemas the plan writes. An external object is its owner's and is left out.
 *
 * @param source - The catalog the schema declares, placed
 * @param base - The catalog schema, which also holds the ledger
 */
export function catalogNamespaces(source: Catalog, base: string): readonly [string, ...string[]] {
  const found = new Set<string>();
  for (const object of source.objects) {
    if (
      object.kind !== "table" &&
      object.kind !== "view" &&
      object.kind !== "materializedView" &&
      object.kind !== "function"
    ) {
      continue;
    }
    const namespace = object.identity.namespace;
    if (object.owner !== "external" && namespace.form === "static") found.add(namespace.name);
  }
  found.delete(base);
  return [base, ...[...found].sort()];
}

/**
 * The schema to read a table's partitions in: the one its `namespace` option names, else the
 * run's `schema`.
 *
 * A run may aim a `public` catalog at another schema, so an identity alone does not say where
 * the table is. The catalog schema is `schema` when a table is in it, and `public` when none is.
 *
 * @param source - The catalog that holds the table
 * @param table - Declared table
 * @param schema - Concrete catalog schema of the run
 */
export function tableSchema(source: Catalog, table: TableObject, schema: string): string {
  const own = table.identity.namespace;
  if (own.form !== "static") return schema;
  return own.name === catalogName([source], schema) ? schema : own.name;
}

/** The name a catalog stores for the run's catalog schema: `public` when nothing is in `schema`. */
function catalogName(sources: readonly Catalog[], schema: string): string {
  const named = sources.some((source) => [...tableNamespaces(source).values()].includes(schema));
  return named ? schema : "public";
}

/** Each table and sequence that is outside the run's catalog schema, by name. */
export function schemaHomes(
  before: Catalog,
  after: Catalog,
  schema: string,
): ReadonlyMap<string, string> {
  return outsideHomes(before, after, catalogName([before, after], schema));
}

/** Schemas the plan has to create: where a table is made or moved to, other than `schema`. */
export function schemasToCreate(
  created: readonly CatalogObject[],
  moves: readonly TableMove[],
  schema: string,
): readonly string[] {
  const found = new Set<string>();
  for (const object of created) {
    if (object.kind === "table" && object.identity.namespace.form === "static") {
      found.add(object.identity.namespace.name);
    }
  }
  for (const move of moves) found.add(move.to);
  found.delete(schema);
  return [...found].sort();
}

/**
 * A dialect that writes each change in the schema of the table it belongs to.
 *
 * The planner passes one `schema` to every change. A table, a column, an index, a constraint, a
 * policy, a trigger, and an owned sequence belong to a table, so their change takes that table's
 * schema, read from the catalogs. So does a change that names its table as text. A change of a
 * type keeps the plan's schema and gives each column it rewrites the schema of that column's table.
 * Every other change keeps the plan's schema.
 *
 * @param dialect - The dialect that lowers
 * @param catalogs - The catalogs the plan reads, the stored one moved
 * @returns The same dialect with `lower` rewriting `schema`
 */
export function placedDialect(dialect: DdlDialect, catalogs: readonly Catalog[]): DdlDialect {
  const homes = new Map<string, string>();
  const indexes = new Map<string, string>();
  for (const one of catalogs) {
    for (const [name, home] of tableNamespaces(one)) homes.set(name, home);
    for (const object of one.objects) {
      if (object.kind !== "index" || object.identity.parent.namespace.form !== "static") continue;
      indexes.set(object.identity.name, object.identity.parent.namespace.name);
    }
  }
  const lower = (change: LogicalChange): readonly DdlStep[] => {
    if (change.op === "privileges") return lowerPrivileges(dialect, change);
    const home = homeOfChange(change, homes, indexes);
    if (home !== undefined) return dialect.lower({ ...change, schema: home } as LogicalChange);
    return dialect.lower(placeColumns(change, homes));
  };
  return Object.create(dialect, { lower: { value: lower } }) as DdlDialect;
}

/**
 * One privileges change spans every namespace, and its SQL qualifies table and sequence grants with
 * the change's one schema. Grants on a table that lives elsewhere are lowered on their own, with
 * that schema, and roles, defaults, and the rest stay with the first group.
 */
function lowerPrivileges(
  dialect: DdlDialect,
  change: Extract<LogicalChange, { op: "privileges" }>,
): readonly DdlStep[] {
  const elsewhere = (object: CatalogObject): string | undefined => {
    if (object.identity.kind !== "grant") return undefined;
    const home = homeOfObject(object);
    return home === undefined || home === change.schema ? undefined : home;
  };
  const homes = new Set<string>();
  for (const object of [...change.before, ...change.after]) {
    const home = elsewhere(object);
    if (home !== undefined) homes.add(home);
  }
  if (homes.size === 0) return dialect.lower(change);
  const steps = [
    ...dialect.lower({
      ...change,
      before: change.before.filter((object) => elsewhere(object) === undefined),
      after: change.after.filter((object) => elsewhere(object) === undefined),
    }),
  ];
  for (const home of [...homes].sort()) {
    steps.push(
      ...dialect.lower({
        ...change,
        schema: home,
        before: change.before.filter((object) => elsewhere(object) === home),
        after: change.after.filter((object) => elsewhere(object) === home),
      }),
    );
  }
  return steps;
}

/** A type change that rewrites columns, with each column in the schema of its table. */
function placeColumns(change: LogicalChange, homes: ReadonlyMap<string, string>): LogicalChange {
  if (
    change.op !== "replace-enum" &&
    change.op !== "swap-composite" &&
    change.op !== "swap-range"
  ) {
    return change;
  }
  const columns = change.columns.map((column) => {
    const schema = homes.get(column.table);
    return schema === undefined ? column : { ...column, schema };
  });
  return { ...change, columns } as LogicalChange;
}

function homeOfChange(
  change: LogicalChange,
  homes: ReadonlyMap<string, string>,
  indexes: ReadonlyMap<string, string>,
): string | undefined {
  const fields = change as unknown as Readonly<Record<string, unknown>>;
  switch (change.op) {
    case "rename-table":
      return homes.get(change.from) ?? homes.get(change.to);
    case "rename-index":
      return indexes.get(change.from) ?? indexes.get(change.to);
    case "rename-sequence":
      return homes.get(change.from) ?? homes.get(change.to);
    case "set-table-schema":
      return undefined;
    default:
      break;
  }
  // A change that names its table as text: a column rename, a backfill, a check swap.
  if (typeof fields["table"] === "string") return homes.get(fields["table"]);
  for (const key of [
    "object",
    "table",
    "column",
    "constraint",
    "index",
    "policy",
    "after",
    "before",
  ]) {
    const value = fields[key];
    if (typeof value !== "object" || value === null || !("identity" in value)) continue;
    const home = homeOfObject(value as CatalogObject);
    if (home !== undefined) return home;
  }
  return undefined;
}

/**
 * The schema of a table or sequence, or of the table an object hangs on.
 *
 * `undefined` for an object that no table owns, which the caller writes in its own schema.
 */
export function homeOfObject(object: CatalogObject): string | undefined {
  const identity = object.identity;
  switch (identity.kind) {
    case "table":
    case "sequence":
      return identity.namespace.form === "static" ? identity.namespace.name : undefined;
    case "column":
    case "index":
    case "constraint":
    case "trigger":
    case "policy":
      return identity.parent.namespace.form === "static"
        ? identity.parent.namespace.name
        : undefined;
    case "grant": {
      const target = identity.object;
      if (target.kind !== "table" && target.kind !== "sequence") return undefined;
      return target.namespace.form === "static" ? target.namespace.name : undefined;
    }
    default:
      return undefined;
  }
}

/** Tables of either catalog that live outside `base`, by name. The next catalog wins. */
export function outsideHomes(
  before: Catalog,
  after: Catalog,
  base: string,
): ReadonlyMap<string, string> {
  const homes = new Map<string, string>();
  for (const one of [before, after]) {
    for (const [name, home] of tableNamespaces(one)) {
      if (home !== base) homes.set(name, home);
      else homes.delete(name);
    }
  }
  return homes;
}
