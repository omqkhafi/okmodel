/**
 * Reads `columnTenancy`, `compositeTenancy`, and `via()` back from the watch triggers.
 *
 * Column tenancy leaves no policy, comment, or ledger row: in the database it is ordinary columns
 * and keys. The one place that names the key is the SQL of the `okm_watch_*` and `okm_via_mark_*`
 * functions, which store or publish a row's tenant and join a `via()` path to find it. Those
 * bodies are written by `watch-ddl.ts` and `watch-feed-ddl.ts`, so this reads that text.
 *
 * A database with no watched tenant table holds nothing to read, so it is pulled without tenancy.
 *
 * A table with the key columns, `not null`, inside its primary key, is a tenant table. A table
 * without them is `via()` when a trigger joins its path, or when exactly one chain of foreign keys
 * of at most three steps ends at a tenant table, and `global()` when no chain does. Where that
 * cannot be told, the tenancy is not written at all and the reason is reported: a partly guessed
 * tenancy could leave a table readable by every tenant.
 */

import { isWatchFunctionName, isWatchTriggerName } from "../../dialects/pg/watch-ddl.js";
import { VIA_MARK } from "../../dialects/pg/watch-path.js";
import { isManagedFeedTable } from "../../dialects/pg/watch-feed-ddl.js";
import type {
  Catalog,
  ColumnObject,
  ConstraintObject,
  TableObject,
} from "../../contracts/catalog/types.js";

/** One step of a pulled `via()` path: `child.local` points at `parent.remote`. SQL names. */
export type PulledStep = {
  readonly child: string;
  readonly local: string;
  readonly parent: string;
};

/** What the triggers and foreign keys say the column tenancy was. */
export type WatchTenancy = {
  /** SQL names of the key columns, in key order. */
  readonly keys: readonly string[];
  readonly dataType: string;
  readonly tenantTables: ReadonlySet<string>;
  readonly globalTables: ReadonlySet<string>;
  /** The path of each `via()` table. */
  readonly paths: ReadonlyMap<string, readonly PulledStep[]>;
};

/** The longest path `via()` takes. */
const MAX_HOPS = 3;

const NAME = String.raw`"(?:[^"]|"")+"`;
const LIST = String.raw`${NAME}::text(?: \|\| chr\(31\) \|\| ${NAME}::text)*`;
const JOIN = new RegExp(
  String.raw`left join ${NAME}\.(${NAME}) p(\d+) on p\2\.${NAME} = (?:o|p\d+)\.(${NAME})`,
  "g",
);
/** The tenant of a row on a table with its own key: the push form, then the feed form. */
const DIRECT: readonly RegExp[] = [
  new RegExp(String.raw`json_agg\(distinct (${LIST})\)::text into tenants from okm_(?:new|old)`),
  new RegExp(String.raw`, (${LIST})\s+from okm_(?:new|old)(?: o)?\s*;`),
];
const NAMES = new RegExp(NAME, "g");

function unquote(name: string): string {
  return name.slice(1, -1).replaceAll('""', '"');
}

function namesIn(list: string): string[] {
  return (list.match(NAMES) ?? []).map(unquote);
}

/** What one trigger function says about its table. */
type Evidence = {
  /** Tenant columns of the table itself, or of the last table of its path. */
  readonly tenant: readonly string[] | undefined;
  /** Path steps, when the body joins one. */
  readonly steps: readonly PulledStep[] | undefined;
};

function read(table: string, body: string): Evidence {
  const joins = new Map<number, { readonly parent: string; readonly local: string }>();
  for (const match of body.matchAll(JOIN)) {
    joins.set(Number(match[2]), {
      parent: unquote(match[1] ?? ""),
      local: unquote(match[3] ?? ""),
    });
  }
  if (joins.size === 0) {
    const list = DIRECT.map((pattern) => pattern.exec(body)?.[1]).find(
      (found) => found !== undefined,
    );
    return { tenant: list === undefined ? undefined : namesIn(list), steps: undefined };
  }
  const steps: PulledStep[] = [];
  let child = table;
  for (const [, join] of [...joins].sort(([left], [right]) => left - right)) {
    steps.push({ child, local: join.local, parent: join.parent });
    child = join.parent;
  }
  const last = `p${String(joins.size - 1)}`;
  const column = String.raw`${last}\.${NAME}::text`;
  const list = new RegExp(String.raw`${column}(?: \|\| chr\(31\) \|\| ${column})*`).exec(body)?.[0];
  return { tenant: list === undefined ? undefined : namesIn(list), steps };
}

/** The watch functions of each table that has one, read. */
function evidenceOf(source: Catalog): Map<string, Evidence[]> {
  const bodies = new Map<string, string>();
  for (const object of source.objects) {
    if (object.kind === "function") bodies.set(object.identity.name, object.definition.body);
  }
  const found = new Map<string, Map<string, Evidence>>();
  for (const object of source.objects) {
    if (object.kind !== "trigger") continue;
    const name = object.definition.calls.name;
    const watched = isWatchTriggerName(object.identity.name) || object.identity.name === VIA_MARK;
    if (!watched || !isWatchFunctionName(name)) continue;
    const body = bodies.get(name);
    if (body === undefined) continue;
    const table = object.identity.parent.name;
    const list = found.get(table) ?? new Map<string, Evidence>();
    list.set(name, read(table, body));
    found.set(table, list);
  }
  return new Map([...found].map(([table, list]) => [table, [...list.values()]]));
}

type Facts = {
  readonly columns: ReadonlyMap<string, ReadonlyMap<string, ColumnObject>>;
  readonly constraints: ReadonlyMap<string, readonly ConstraintObject[]>;
  readonly tables: readonly string[];
};

function factsOf(source: Catalog): Facts {
  const columns = new Map<string, Map<string, ColumnObject>>();
  const constraints = new Map<string, ConstraintObject[]>();
  const tables: TableObject[] = [];
  for (const object of source.objects) {
    if (object.kind === "table") tables.push(object);
    if (object.kind === "column") {
      const list = columns.get(object.identity.parent.name) ?? new Map<string, ColumnObject>();
      list.set(object.identity.name, object);
      columns.set(object.identity.parent.name, list);
    }
    if (object.kind === "constraint") {
      const list = constraints.get(object.identity.parent.name) ?? [];
      list.push(object);
      constraints.set(object.identity.parent.name, list);
    }
  }
  return {
    columns,
    constraints,
    tables: tables.map((table) => table.identity.name).filter((name) => !isManagedFeedTable(name)),
  };
}

/** Whether a table holds the keys the way `columnTenancy` and `compositeTenancy` add them. */
function carries(facts: Facts, table: string, keys: readonly string[], dataType: string): boolean {
  const columns = facts.columns.get(table);
  const held = keys.every((key) => {
    const definition = columns?.get(key)?.definition;
    return definition !== undefined && !definition.nullable && definition.dataType === dataType;
  });
  if (!held) return false;
  const primary = facts.constraints
    .get(table)
    ?.find((item) => item.definition.constraintKind === "primaryKey");
  return primary === undefined || keys.every((key) => primary.definition.columns.includes(key));
}

/** Every chain of one-column foreign keys from `table`, through keyless tables, to a tenant table. */
function chains(
  facts: Facts,
  table: string,
  tenants: ReadonlySet<string>,
  seen: ReadonlySet<string>,
): PulledStep[][] {
  const found: PulledStep[][] = [];
  const taken = new Set<string>();
  for (const item of facts.constraints.get(table) ?? []) {
    const { constraintKind, columns, references } = item.definition;
    const local = columns[0];
    if (constraintKind !== "foreignKey" || references === undefined) continue;
    if (columns.length !== 1 || local === undefined) continue;
    const parent = references.parent.name;
    const step = { child: table, local, parent };
    if (seen.has(parent) || taken.has(`${local}\0${parent}`)) continue;
    taken.add(`${local}\0${parent}`);
    if (tenants.has(parent)) {
      found.push([step]);
      continue;
    }
    if (seen.size >= MAX_HOPS) continue;
    for (const rest of chains(facts, parent, tenants, new Set([...seen, parent]))) {
      found.push([step, ...rest]);
    }
  }
  return found;
}

/**
 * Finds the column tenancy the watch triggers of `source` were written for.
 *
 * @param source - Introspected catalog
 * @returns The tenancy, a `reason` when the triggers show one that cannot be written, or
 *   `undefined` when no trigger names a tenant
 */
export function readWatchTenancy(
  source: Catalog,
): { readonly tenancy: WatchTenancy } | { readonly reason: string } | undefined {
  const evidence = evidenceOf(source);
  const lists = new Map<string, readonly string[]>();
  for (const found of evidence.values()) {
    for (const item of found) {
      if (item.tenant !== undefined) lists.set(item.tenant.join("\0"), item.tenant);
    }
  }
  const keys = [...lists.values()][0];
  if (keys === undefined) return undefined;
  if (lists.size > 1) return { reason: "the watch triggers name different tenant keys" };
  const facts = factsOf(source);
  const types = new Set<string>();
  for (const columns of facts.columns.values()) {
    for (const key of keys) {
      const column = columns.get(key);
      if (column !== undefined && !column.definition.nullable)
        types.add(column.definition.dataType);
    }
  }
  const dataType = [...types][0];
  if (dataType === undefined || types.size > 1) {
    return { reason: `the columns named ${keys.join(", ")} do not have one type` };
  }

  const paths = new Map<string, readonly PulledStep[]>();
  const tenantTables = new Set<string>();
  const globalTables = new Set<string>();
  const keyless: string[] = [];
  for (const table of facts.tables) {
    const found = evidence.get(table) ?? [];
    const steps = found.find((item) => item.steps !== undefined)?.steps;
    if (steps !== undefined) paths.set(table, steps);
    else if (found.some((item) => item.tenant !== undefined)) {
      if (!carries(facts, table, keys, dataType)) {
        return { reason: `${table} has a tenant trigger and does not carry the key` };
      }
      tenantTables.add(table);
    } else if (found.length > 0) globalTables.add(table);
    else if (carries(facts, table, keys, dataType)) tenantTables.add(table);
    else keyless.push(table);
  }
  for (const [table, steps] of paths) {
    const end = steps.at(-1)?.parent;
    if (end === undefined || !tenantTables.has(end)) {
      return { reason: `the path of ${table} does not end at a table that carries the key` };
    }
  }
  for (const table of keyless) {
    const found = chains(facts, table, tenantTables, new Set([table]));
    const only = found[0];
    if (only === undefined) globalTables.add(table);
    else if (found.length === 1) paths.set(table, only);
    else {
      const routes = found.map((steps) => steps.map((step) => step.local).join(" then "));
      return {
        reason: `${table} has no tenant key and more than one foreign key path to one: ${routes.join("; ")}`,
      };
    }
  }
  for (const table of globalTables) {
    const references = (facts.constraints.get(table) ?? []).find(
      (item) =>
        item.definition.references !== undefined &&
        tenantTables.has(item.definition.references.parent.name),
    );
    if (references !== undefined) {
      return { reason: `${table} is not scoped and references a tenant table` };
    }
  }
  return { tenancy: { keys, dataType, tenantTables, globalTables, paths } };
}
