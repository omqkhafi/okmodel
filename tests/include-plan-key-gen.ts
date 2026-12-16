/**
 * Seeded query generator and one-option mutator for the include plan-key fuzz.
 *
 * A query is plain data, so it can be printed, compared, and replayed from its seed. Everything
 * the cache key has to tell apart is a dimension here: `select`, `where` (equality, null,
 * comparison, lists of different length), `orderBy` with `nulls`, `limit`, `offset`, and an
 * include tree one to four levels deep over to-one and to-many relations.
 */

import { gt, inList, lt } from "../src/dialects/pg/index.js";
import {
  COLUMNS,
  relationNames,
  relationOf,
  type ReadOp,
  type TableName,
} from "./include-plan-key-cases.js";
import { uid } from "./include-plan-key-schema.js";

/** A small deterministic generator (mulberry32). */
export type Rng = {
  next(): number;
  int(below: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
};

/**
 * Makes a generator from one integer.
 *
 * @param seed - Any 32-bit integer
 * @returns The generator
 */
export function rng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (below) => Math.floor(next() * below),
    pick: (items) => items[Math.floor(next() * items.length)] as never,
    chance: (p) => next() < p,
  };
}

/** One filter on one column. */
export type Cond =
  | { readonly col: string; readonly kind: "eq"; readonly v: string | number }
  | { readonly col: string; readonly kind: "null" }
  | { readonly col: string; readonly kind: "gt" | "lt"; readonly v: number }
  | { readonly col: string; readonly kind: "in"; readonly vs: readonly (string | number)[] };

/** One sort key. */
export type Sort = {
  readonly col: string;
  readonly dir: "asc" | "desc";
  readonly nulls: "first" | "last";
};

/** A level of the query: the root or one include. */
export type Node = {
  select?: string[] | undefined;
  where?: Cond[] | undefined;
  orderBy?: Sort[] | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  include?: Record<string, Node> | undefined;
};

/** A generated read. `tenant` is 0 or 1 on a tenanted client, `undefined` on a plain one. */
export type Query = {
  op: ReadOp;
  table: TableName;
  tenant: number | undefined;
  root: Node;
  /** Row number for `one`. */
  row: number;
};

/** Columns a filter or a sort may use, with their kind and the values the seed holds. */
const FIELDS: Readonly<
  Record<
    TableName,
    Readonly<Record<string, { nullable: boolean; values: readonly (string | number)[] }>>
  >
> = {
  authors: {
    name: { nullable: false, values: ["author 0.1", "author 0.2", "author 1.1"] },
    bio: { nullable: true, values: ["bio 1", "bio 3"] },
    rank: { nullable: true, values: [0, 1, 2] },
  },
  posts: {
    title: { nullable: false, values: ["post 0.1", "post 0.2", "post 1.4"] },
    score: { nullable: true, values: [0, 1, 2] },
    note: { nullable: true, values: ["note 0", "note 1"] },
  },
  comments: {
    body: { nullable: false, values: ["comment 0.1", "comment 0.2", "comment 1.3"] },
    likes: { nullable: true, values: [0, 1, 2, 3] },
  },
};

/** Maximum include depth the generator and the mutator build. */
export const MAX_DEPTH = 4;

function fieldsOf(table: TableName): string[] {
  return Object.keys(FIELDS[table]);
}

function genSelect(r: Rng, table: TableName): string[] {
  const all = COLUMNS[table];
  const picked = all.filter((column) => column === "id" || r.chance(0.5));
  return picked.length === 0 ? ["id"] : picked;
}

function genCond(r: Rng, table: TableName): Cond {
  const col = r.pick(fieldsOf(table));
  const field = (
    FIELDS[table] as Record<string, { nullable: boolean; values: readonly (string | number)[] }>
  )[col];
  if (field === undefined) throw new Error(`no field ${col}`);
  const numeric = typeof field.values[0] === "number";
  const kinds: string[] = ["eq", "in"];
  if (field.nullable) kinds.push("null");
  if (numeric) kinds.push("gt", "lt");
  const kind = r.pick(kinds);
  if (kind === "null") return { col, kind: "null" };
  if (kind === "gt" || kind === "lt") return { col, kind, v: r.pick(field.values) as number };
  if (kind === "in") {
    const count = 1 + r.int(3);
    return { col, kind: "in", vs: Array.from({ length: count }, () => r.pick(field.values)) };
  }
  return { col, kind: "eq", v: r.pick(field.values) };
}

function genWhere(r: Rng, table: TableName): Cond[] {
  const count = 1 + r.int(2);
  const out: Cond[] = [];
  for (let index = 0; index < count; index += 1) {
    const cond = genCond(r, table);
    if (!out.some((seen) => seen.col === cond.col)) out.push(cond);
  }
  return out;
}

function genOrder(r: Rng, table: TableName): Sort[] {
  const count = 1 + r.int(2);
  const out: Sort[] = [];
  for (let index = 0; index < count; index += 1) {
    const col = r.pick(["id", ...fieldsOf(table)]);
    if (out.some((seen) => seen.col === col)) continue;
    out.push({
      col,
      dir: r.pick(["asc", "desc"] as const),
      nulls: r.pick(["first", "last"] as const),
    });
  }
  return out;
}

/**
 * Builds an include level and what is under it.
 *
 * @param r - Generator
 * @param table - Table of the level
 * @param depth - Depth of the level, from 1
 * @param room - Whether the level may have includes of its own
 */
function genInclude(r: Rng, table: TableName, depth: number, room: boolean): Record<string, Node> {
  const names = relationNames(table);
  const count = r.chance(0.8) ? 1 : Math.min(2, names.length);
  const out: Record<string, Node> = {};
  for (let index = 0; index < count; index += 1) {
    const name = r.pick(names);
    if (name in out) continue;
    out[name] = genNode(r, relationOf(table, name), depth, room);
  }
  return out;
}

function genNode(
  r: Rng,
  relation: { table: TableName; kind: "one" | "many" },
  depth: number,
  room: boolean,
): Node {
  const node: Node = {};
  if (r.chance(0.5)) node.select = genSelect(r, relation.table);
  if (r.chance(0.35)) node.where = genWhere(r, relation.table);
  if (relation.kind === "many") {
    node.limit = 1 + r.int(3);
    if (r.chance(0.4)) node.orderBy = genOrder(r, relation.table);
  }
  if (room && depth < MAX_DEPTH && r.chance(0.6)) {
    node.include = genInclude(r, relation.table, depth + 1, room);
  }
  return node;
}

/**
 * Generates one read.
 *
 * @param r - Generator
 * @param tenanted - Whether the client has tenancy
 * @returns A query
 */
export function genQuery(r: Rng, tenanted: boolean): Query {
  const op = r.pick(["find", "find", "one", "page", "count"] as const);
  const table = r.pick(["authors", "posts", "comments"] as const);
  const root: Node = {};
  if (op !== "count") {
    if (r.chance(0.4)) root.select = genSelect(r, table);
  }
  if (op !== "one" || r.chance(0.3)) {
    if (r.chance(op === "count" ? 0.8 : 0.5)) root.where = genWhere(r, table);
  }
  if (op === "find" || op === "page") {
    root.limit = 1 + r.int(4);
    if (r.chance(0.7)) root.orderBy = genOrder(r, table);
    if (op === "find" && r.chance(0.3)) root.offset = r.int(3);
  }
  if (op === "one" && r.chance(0.3)) root.orderBy = genOrder(r, table);
  if (op === "find" || op === "one" || op === "page") {
    if (r.chance(0.85)) root.include = genInclude(r, table, 1, true);
  }
  return {
    op,
    table,
    tenant: tenanted ? r.int(2) : undefined,
    root,
    row: 1 + r.int(4),
  };
}

type Site = { node: Node; table: TableName; depth: number; parent?: { node: Node; name: string } };

/** Walks the tree and records each include with its parent, so a mutation can swap it. */
function collect(table: TableName, node: Node, depth: number, out: Site[]): void {
  out.push({ node, table, depth });
  for (const name of Object.keys(node.include ?? {})) {
    const child = (node.include as Record<string, Node>)[name] as Node;
    const at = out.length;
    collect(relationOf(table, name).table, child, depth + 1, out);
    const site = out[at];
    if (site !== undefined) site.parent = { node, name };
  }
}

/** The text of a query, for equality and for the failure message. */
export function show(query: Query): string {
  return JSON.stringify(query);
}

/**
 * Changes one option, somewhere in the tree.
 *
 * It picks a level and one of: the `select`, the `where`, the `orderBy`, the `limit` (or the
 * `offset` of the root), an include added, an include removed, an include swapped for another
 * relation. A change that leaves the query as it was is tried again.
 *
 * @param r - Generator
 * @param query - The first query
 * @returns A neighbour that differs from `query`
 */
export function mutate(r: Rng, query: Query): Query {
  const before = show(query);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const next: Query = JSON.parse(before) as Query;
    const all: Site[] = [];
    collect(next.table, next.root, 0, all);
    // `count` has no includes and no select: only its filter can change.
    const site = next.op === "count" ? all[0] : r.pick(all);
    if (site === undefined) continue;
    const root = site.depth === 0;
    const include = next.op !== "count";
    const ops = ["where"];
    if (include) ops.push("select");
    if (!root || next.op !== "count") ops.push("orderBy");
    if (root ? next.op === "find" || next.op === "page" : site.node.limit !== undefined) {
      ops.push("limit");
    }
    if (root && next.op === "find") ops.push("offset");
    if (include && site.depth < MAX_DEPTH) ops.push("addInclude");
    if (include && site.node.include !== undefined) ops.push("removeInclude", "swapInclude");
    const op = r.pick(ops);
    const node = site.node;
    if (op === "where") node.where = r.chance(0.2) ? undefined : genWhere(r, site.table);
    else if (op === "select") node.select = r.chance(0.3) ? undefined : genSelect(r, site.table);
    else if (op === "orderBy") {
      if (!root && node.limit === undefined) continue;
      node.orderBy = r.chance(0.2) ? undefined : genOrder(r, site.table);
    } else if (op === "limit") node.limit = 1 + r.int(4);
    else if (op === "offset") node.offset = r.int(3);
    else if (op === "addInclude") {
      const names = relationNames(site.table).filter((name) => !(name in (node.include ?? {})));
      const name = r.pick(names.length === 0 ? [undefined] : names);
      if (name === undefined) continue;
      node.include = {
        ...node.include,
        [name]: genNode(r, relationOf(site.table, name), site.depth + 1, true),
      };
    } else if (op === "removeInclude") {
      const names = Object.keys(node.include ?? {});
      const name = r.pick(names);
      const { [name]: _gone, ...rest } = node.include as Record<string, Node>;
      void _gone;
      node.include = Object.keys(rest).length === 0 ? undefined : rest;
    } else if (op === "swapInclude") {
      const names = Object.keys(node.include ?? {});
      const name = r.pick(names);
      const others = relationNames(site.table).filter((other) => other !== name);
      const to = r.pick(others.length === 0 ? [undefined] : others);
      if (to === undefined) continue;
      const rest = { ...(node.include as Record<string, Node>) };
      delete rest[name];
      rest[to] = genNode(r, relationOf(site.table, to), site.depth + 1, true);
      node.include = rest;
    }
    if (node.include !== undefined && Object.keys(node.include).length === 0) delete node.include;
    for (const key of Object.keys(node) as (keyof Node)[])
      if (node[key] === undefined) delete node[key];
    if (show(next) !== before) return next;
  }
  throw new Error(`could not mutate ${before}`);
}

function whereOf(conds: readonly Cond[] | undefined): Record<string, unknown> | undefined {
  if (conds === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const cond of conds) {
    if (cond.kind === "eq") out[cond.col] = cond.v;
    else if (cond.kind === "null") out[cond.col] = null;
    else if (cond.kind === "gt") out[cond.col] = gt(cond.v);
    else if (cond.kind === "lt") out[cond.col] = lt(cond.v);
    else out[cond.col] = inList((cond as Extract<Cond, { kind: "in" }>).vs as never);
  }
  return out;
}

function orderOf(
  sorts: readonly Sort[] | undefined,
  tie: boolean,
): Record<string, unknown> | undefined {
  if (sorts === undefined && !tie) return undefined;
  const out: Record<string, unknown> = {};
  for (const sort of sorts ?? []) out[sort.col] = { dir: sort.dir, nulls: sort.nulls };
  if (tie && !("id" in out)) out.id = "asc";
  return out;
}

function includeOf(
  table: TableName,
  include: Record<string, Node> | undefined,
): Record<string, unknown> | undefined {
  if (include === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(include)) {
    const node = include[name] as Node;
    const child: Record<string, unknown> = {};
    if (node.select !== undefined) child.select = node.select;
    const where = whereOf(node.where);
    if (where !== undefined) child.where = where;
    const order = orderOf(node.orderBy, false);
    if (order !== undefined) child.orderBy = order;
    if (node.limit !== undefined) child.limit = node.limit;
    const nested = includeOf(relationOf(table, name).table, node.include);
    if (nested !== undefined) child.include = nested;
    out[name] = Object.keys(child).length === 0 ? true : child;
  }
  return out;
}

/**
 * Turns a query into the options the client takes.
 *
 * A root sort always ends in the primary key, so two runs of one query return rows in one order.
 *
 * @param query - A generated query
 * @returns Options for the read
 */
export function optionsOf(query: Query): Record<string, unknown> {
  const { root, op, table } = query;
  const out: Record<string, unknown> = {};
  if (root.select !== undefined && op !== "count") out.select = root.select;
  const where = whereOf(root.where);
  if (op === "one") {
    out.where = {
      id: uid(
        table === "authors" ? "a" : table === "posts" ? "p" : "c",
        query.tenant ?? 0,
        query.row,
      ),
      ...where,
    };
  } else if (where !== undefined) out.where = where;
  if (op === "find" || op === "page") {
    out.limit = root.limit;
    out.orderBy = orderOf(root.orderBy, true);
    if (root.offset !== undefined) out.offset = root.offset;
  }
  if (op === "one" && root.orderBy !== undefined) out.orderBy = orderOf(root.orderBy, true);
  const include = op === "count" ? undefined : includeOf(table, root.include);
  if (include !== undefined) out.include = include;
  return out;
}
