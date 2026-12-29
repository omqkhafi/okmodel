/**
 * Orders the statements of a plan by what each object's SQL uses.
 *
 * The planner writes its statements in fixed phases: tables, then functions, then views. That is
 * the wrong order when a table calls a declared function or a function reads a view. The catalog
 * records those links as `uses` (`src/dialects/pg/links.ts`), and this file moves the fewest
 * statements that satisfy them: a new function to just before its first user, and the drop of one
 * to just after its last. A plan without such a link never gets here, so it keeps its order.
 *
 * When a table and a function need each other, the part of the table that calls the function
 * leaves the table's statement and gets its own. When nothing can be split, the plan is refused.
 */

import { OkmError } from "../../contracts/error.js";
import { identityKey, identityLabel } from "../../contracts/catalog/identity.js";
import type { CatalogObject, ColumnObject, ObjectIdentity } from "../../contracts/catalog/types.js";
import { namesIdentifier } from "./names-identifier.js";
import type { PlanStep } from "./plan.js";

/** Whose statements some steps are: the object as it was, as it will be, or both for a change in place. */
export type StepOwner = {
  readonly before?: CatalogObject;
  readonly after?: CatalogObject;
};

/** Objects written by the statement of another: a table's columns, keys, and indexes. */
type Parts = (table: CatalogObject) => readonly CatalogObject[];

/** Statements that move together. */
type Unit = {
  steps: readonly PlanStep[];
  /** What the statements create, or drop. Absent for a statement that names no tracked object. */
  readonly object?: CatalogObject;
  /** The object and every part its statement writes. */
  holds: readonly CatalogObject[];
  /** Whether others may wait for it: it creates the object, or drops it, and does not alter it. */
  readonly target: boolean;
};

/** What the planner lowers when a statement is split. */
export type UseSplit = {
  /**
   * The table's statement without `parts`, and the statements of the parts.
   *
   * Both are in the order they run: a new table before its parts, the parts before a drop.
   */
  split(
    owner: CatalogObject,
    parts: readonly CatalogObject[],
  ): { readonly rest: readonly PlanStep[]; readonly parts: readonly PlanStep[] } | undefined;
};

type Direction = {
  readonly side: "before" | "after";
  /** Whether what a function's body names can be missing when its statement runs. */
  readonly late: (object: CatalogObject) => boolean;
  readonly parts: Parts;
  readonly split: UseSplit["split"];
};

/**
 * Reports whether an object holds a link the phases do not already order.
 *
 * @param object - An object of the catalog before or after the plan
 * @returns `true` for an object with `uses`, and for a function that depends on a view
 */
export function hasUses(object: CatalogObject): boolean {
  return (
    object.uses !== undefined ||
    (object.kind === "function" && object.dependencies.some((edge) => isView(edge.target)))
  );
}

/**
 * Moves each create after what the new object uses.
 *
 * @param steps - The plan in phase order
 * @param owners - Whose statement each step is
 * @param parts - The columns and the primary key a new table's statement writes
 * @param split - Lowers a new table without some of its columns
 * @returns The steps, the same ones unless a table was split
 */
export function createsAfterUses(
  steps: readonly PlanStep[],
  owners: ReadonlyMap<PlanStep, StepOwner>,
  parts: Parts,
  split: UseSplit["split"],
): readonly PlanStep[] {
  // PostgreSQL reads a PL/pgSQL body when the function first runs, so it can wait for a link that
  // nothing else can satisfy. It checks a SQL body when the function is created.
  const late = (object: CatalogObject): boolean =>
    object.kind === "function" && object.definition.language === "plpgsql";
  const units = unitsOf(steps, owners, "after", parts);
  return ordered(units, { side: "after", late, parts, split }).flatMap((unit) => unit.steps);
}

/**
 * Moves each drop after the statements that stop using the object.
 *
 * This is the create order of the old objects, read backwards.
 *
 * @param steps - The plan
 * @param owners - Whose statement each step is
 * @param parts - The columns, constraints, and indexes a dropped table takes with it
 * @param split - Lowers the drops of some of a table's parts
 * @returns The steps, the same ones unless a table was split
 */
export function dropsAfterUses(
  steps: readonly PlanStep[],
  owners: ReadonlyMap<PlanStep, StepOwner>,
  parts: Parts,
  split: UseSplit["split"],
): readonly PlanStep[] {
  // PostgreSQL records what a `begin atomic` body reads, and no other body.
  const late = (object: CatalogObject): boolean =>
    object.kind === "function" && object.definition.atomic !== true;
  const units = unitsOf(steps, owners, "before", parts).reverse();
  return ordered(units, { side: "before", late, parts, split })
    .toReversed()
    .flatMap((unit) => unit.steps);
}

function unitsOf(
  steps: readonly PlanStep[],
  owners: ReadonlyMap<PlanStep, StepOwner>,
  side: "before" | "after",
  parts: Parts,
): Unit[] {
  const units: Unit[] = [];
  let last: StepOwner | undefined;
  for (const step of steps) {
    const owner = owners.get(step);
    const current = units.at(-1);
    if (owner !== undefined && owner === last && current !== undefined) {
      current.steps = [...current.steps, step];
      continue;
    }
    last = owner;
    const object = owner?.[side];
    const other = side === "after" ? owner?.before : owner?.after;
    units.push({
      steps: [step],
      ...(object !== undefined ? { object } : {}),
      holds: object === undefined ? [] : [object, ...parts(object)],
      target: other === undefined,
    });
  }
  return units;
}

/** One link between two units, and the objects that make it. */
type Link = { readonly from: CatalogObject; readonly to: ObjectIdentity; readonly used: boolean };

/** Units in an order where each follows the ones it needs, and otherwise the given one. */
function ordered(units: Unit[], direction: Direction): readonly Unit[] {
  // Links that a PL/pgSQL or string body can leave for later, given up to break a cycle.
  const loose = new Set<string>();
  // Each round splits a unit or gives up a link, and there are finitely many of both.
  for (;;) {
    const links = linksOf(units);
    const { path, done } = visitAll(units, links, loose);
    if (path === undefined) return done;
    resolve(units, path, links, loose, direction);
  }
}

type Links = ReadonlyMap<Unit, ReadonlyMap<Unit, readonly Link[]>>;

function visitAll(
  units: readonly Unit[],
  links: Links,
  loose: ReadonlySet<string>,
): { readonly done: readonly Unit[]; readonly path?: readonly Unit[] } {
  const done: Unit[] = [];
  const seen = new Set<Unit>();
  const open: Unit[] = [];
  const visit = (unit: Unit): readonly Unit[] | undefined => {
    if (seen.has(unit)) return undefined;
    const at = open.indexOf(unit);
    if (at >= 0) return open.slice(at);
    open.push(unit);
    for (const [next, why] of links.get(unit) ?? []) {
      if (why.every((link) => loose.has(linkKey(link)))) continue;
      const cycle = visit(next);
      if (cycle !== undefined) return cycle;
    }
    open.pop();
    seen.add(unit);
    done.push(unit);
    return undefined;
  };
  for (const unit of units) {
    const path = visit(unit);
    if (path !== undefined) return { done, path };
  }
  return { done };
}

/** Breaks one cycle: splits a table, gives up a link that can wait, or refuses the plan. */
function resolve(
  units: Unit[],
  path: readonly Unit[],
  links: Links,
  loose: Set<string>,
  direction: Direction,
): void {
  const hops = path.map((unit, index) => {
    const next = path[(index + 1) % path.length] as Unit;
    return { unit, why: links.get(unit)?.get(next) ?? [] };
  });
  for (const { unit, why } of hops) {
    const { object } = unit;
    if (object === undefined || !unit.target) continue;
    // A column and its table are one statement: only what calls the function leaves it.
    const parts = [...new Set(why.map((link) => link.from))];
    if (!why.every((link) => link.used && splits(object, link.from, direction.side))) continue;
    const made = direction.split(object, parts);
    if (made === undefined) continue;
    const rest = { ...unit, steps: made.rest, holds: without(unit.holds, parts) };
    const own: Unit = {
      steps: made.parts,
      object: parts[0] as CatalogObject,
      holds: parts,
      target: true,
    };
    // `units` runs backwards for a drop, so the parts follow the rest in both directions.
    units.splice(units.indexOf(unit), 1, rest, own);
    return;
  }
  const waits = hops.flatMap(({ why }) => why).filter((link) => direction.late(link.from));
  if (waits.length > 0) {
    for (const link of waits) loose.add(linkKey(link));
    return;
  }
  const used = hops.flatMap(({ why }) => why).filter((link) => link.used);
  const call = used.find((link) => link.to.kind === "function") ?? (used[0] as Link);
  const user = identityLabel(call.from.identity);
  const target = identityLabel(call.to);
  throw new OkmError(
    "OKM1026",
    `${user} and ${target} need each other, so neither can be ${
      direction.side === "after" ? "created" : "dropped"
    } first: ${user} uses ${target}, and ${target} reads ${readBack(hops, call)}.`,
    {
      fix: {
        summary: `Remove one of the two links, for example change ${target} so it does not read ${readBack(hops, call)}.`,
      },
    },
  );
}

/** What closes the cycle back from the target of `call`: the object its body names. */
function readBack(hops: readonly { readonly why: readonly Link[] }[], call: Link): string {
  const key = identityKey(call.to);
  for (const { why } of hops) {
    const link = why.find((item) => identityKey(item.from.identity) === key);
    if (link !== undefined) return identityLabel(link.to);
  }
  return identityLabel(call.from.identity);
}

/** Whether a part can have a statement of its own beside the statement of `owner`. */
function splits(owner: CatalogObject, part: CatalogObject, side: "before" | "after"): boolean {
  if (part === owner) return side === "before" && owner.kind === "column" && defaultOnly(owner);
  if (owner.kind !== "table") return false;
  if (part.kind === "column") return true;
  return side === "before" && (part.kind === "constraint" || part.kind === "index");
}

/** Whether a column's only call is its default, which can change without the column. */
export function defaultOnly(column: ColumnObject): boolean {
  return (
    column.definition.generated === undefined && column.definition.defaultExpression !== undefined
  );
}

/** What the statement still holds. A column whose default left is still in its table. */
function without(
  holds: readonly CatalogObject[],
  parts: readonly CatalogObject[],
): readonly CatalogObject[] {
  return holds.flatMap((object): readonly CatalogObject[] => {
    if (!parts.includes(object)) return [object];
    if (object.kind !== "column" || !defaultOnly(object)) {
      return [];
    }
    return [withoutDefault(object)];
  });
}

/**
 * A column without its default, and without what the default uses.
 *
 * @param column - A column with a default
 * @returns A copy
 */
export function withoutDefault(column: ColumnObject): ColumnObject {
  const { defaultExpression: _default, ...definition } = column.definition;
  const { uses: _uses, ...rest } = column;
  return { ...rest, definition };
}

function linkKey(link: Link): string {
  return `${identityKey(link.from.identity)} ${identityKey(link.to)}`;
}

function linksOf(units: readonly Unit[]): Links {
  const homes = new Map<string, Unit>();
  /** Columns with a statement of their own, by table. */
  const loners = new Map<string, { readonly column: ColumnObject; readonly unit: Unit }[]>();
  for (const unit of units) {
    if (!unit.target || unit.object === undefined) continue;
    for (const object of unit.holds) {
      const key = identityKey(object.identity);
      // The unit of a default alone does not make the column.
      if (homes.has(key)) continue;
      homes.set(key, unit);
      if (object.kind !== "column" || unit.object.kind === "table") continue;
      const table = tableKey(object);
      loners.set(table, [...(loners.get(table) ?? []), { column: object, unit }]);
    }
  }
  const place = new Map(units.map((unit, at) => [unit, at]));
  const links = new Map<Unit, Map<Unit, Link[]>>();
  for (const unit of units) {
    const own = new Map<Unit, Link[]>();
    const add = (target: Unit | undefined, link: Link): void => {
      if (target === undefined || target === unit) return;
      // The phases already order every dependency. One they leave the other way round is one
      // PostgreSQL does not need, so it moves nothing, and every cycle holds a used link.
      if (!link.used && (place.get(target) ?? 0) > (place.get(unit) ?? 0)) return;
      const known = own.get(target);
      if (known === undefined) own.set(target, [link]);
      else known.push(link);
    };
    for (const from of unit.holds) {
      const used = new Set((from.uses ?? []).map((edge) => identityKey(edge.target)));
      for (const { target: to } of [...from.dependencies, ...(from.uses ?? [])]) {
        const key = identityKey(to);
        add(homes.get(key), {
          from,
          to,
          used: used.has(key) || (from.kind === "function" && isView(to)),
        });
        if (to.kind !== "table") continue;
        // The link names the table. The text says which of its separate columns it reads.
        const text = bodyOf(from);
        if (text === undefined) continue;
        for (const { column, unit: home } of loners.get(key) ?? []) {
          if (!namesIdentifier(text, column.identity.name)) continue;
          add(home, { from, to: column.identity, used: used.has(key) });
        }
      }
    }
    links.set(unit, own);
  }
  return links;
}

function tableKey(column: ColumnObject): string {
  const { namespace, name } = column.identity.parent;
  return identityKey({ kind: "table", namespace, name });
}

/** The text of a function or a view, which can read one column of a table. */
function bodyOf(object: CatalogObject): string | undefined {
  if (object.kind === "function") return object.definition.body;
  if (object.kind === "view" || object.kind === "materializedView") return object.definition.query;
  return undefined;
}

function isView(identity: ObjectIdentity): boolean {
  return identity.kind === "view" || identity.kind === "materializedView";
}
