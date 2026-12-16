/**
 * Helpers the include plan-key tests share: a loose view of a client, one call per read, and an
 * in-memory oracle for the include tree.
 *
 * The oracle needs no SQL of its own. It reads every row of the three tables once, flat, and
 * builds the nested result in memory, so it does not depend on the include planner it checks.
 */

import { uid } from "./include-plan-key-schema.js";

/** A read on one table, as the tests call it. */
type LooseTable = {
  find(options: object): PromiseLike<unknown>;
  one(options: object): PromiseLike<unknown>;
  page(options: object): PromiseLike<unknown>;
  count(options: object): PromiseLike<unknown>;
};

/** The three tables of a tenant-scoped client. */
export type Loose = {
  readonly authors: LooseTable;
  readonly posts: LooseTable;
  readonly comments: LooseTable;
};

/** What the tests need from a connected client. A tenanted one has `for`. */
export type Scoping = object;

/** The tables of the schema. */
export type TableName = "authors" | "posts" | "comments";

/** The reads the cases run. */
export type ReadOp = "find" | "one" | "page" | "count";

/** One include's options, as a caller writes them. */
export type IncludeSpec =
  | true
  | {
      readonly select?: readonly string[];
      readonly where?: object;
      readonly orderBy?: object;
      readonly limit?: number;
      readonly include?: Readonly<Record<string, IncludeSpec>>;
    };

/**
 * Views a client loosely, scoped to a tenant when one is named.
 *
 * @param db - A connected client
 * @param tenantId - The tenant, or `undefined` for a client without tenancy
 * @returns The three tables
 */
export function scoped(db: Scoping, tenantId?: string): Loose {
  if (tenantId === undefined) return db as Loose;
  return (db as { for(scope: { tenantId: string }): unknown }).for({ tenantId }) as Loose;
}

/** The relation each table names: target table, kind, and the key that joins them. */
const RELATIONS: Readonly<
  Record<TableName, Readonly<Record<string, { table: TableName; kind: "one" | "many" }>>>
> = {
  authors: { posts: { table: "posts", kind: "many" } },
  posts: {
    author: { table: "authors", kind: "one" },
    comments: { table: "comments", kind: "many" },
  },
  comments: { post: { table: "posts", kind: "one" } },
};

/** The columns each table returns when no `select` is passed. The hidden one is left out. */
export const COLUMNS: Readonly<Record<TableName, readonly string[]>> = {
  authors: ["id", "name", "bio", "rank"],
  posts: ["id", "authorId", "title", "score", "note"],
  comments: ["id", "postId", "body", "likes"],
};

/** The relation names of each table. */
export function relationNames(table: TableName): readonly string[] {
  return Object.keys(RELATIONS[table]);
}

/**
 * Names the table a relation points at.
 *
 * @param table - The table that owns the relation
 * @param name - The relation
 * @returns Target table and kind
 */
export function relationOf(
  table: TableName,
  name: string,
): { readonly table: TableName; readonly kind: "one" | "many" } {
  const found = RELATIONS[table][name];
  if (found === undefined) throw new Error(`no relation ${table}.${name}`);
  return found;
}

/** Whether a call that passes `include` can read one row at a time, or several. */
export function firstId(table: TableName, tenant = 0): string {
  return uid(table === "authors" ? "a" : table === "posts" ? "p" : "c", tenant, 1);
}

/**
 * Runs one read of `table`.
 *
 * `find` and `page` ask for a few rows in id order. `one` asks for the first row. `count`
 * ignores `include` and `select`, so the cases pass the rest of the options to it as they are.
 *
 * @param db - The tenant-scoped client
 * @param op - The read
 * @param table - The table
 * @param options - `select`, `where`, `orderBy`, `limit`, `offset`, `include`
 * @returns What the read returned
 */
export function read(
  db: Loose,
  op: ReadOp,
  table: TableName,
  options: Readonly<Record<string, unknown>>,
  tenant = 0,
): PromiseLike<unknown> {
  const target = db[table];
  if (op === "one") {
    return target.one({ where: { id: firstId(table, tenant) }, ...options });
  }
  if (op === "page") return target.page({ limit: 2, orderBy: { id: "asc" }, ...options });
  if (op === "count") return target.count(options);
  return target.find({ limit: 3, orderBy: { id: "asc" }, ...options });
}

/** Rows of every table, flat, with the hidden column left out. */
export type Flat = Readonly<Record<TableName, readonly Record<string, unknown>[]>>;

/**
 * Reads every row of a tenant, one flat read per table.
 *
 * @param db - The tenant-scoped client
 * @returns Rows in id order
 */
export async function readFlat(db: Loose): Promise<Flat> {
  const rows = async (table: TableName): Promise<Record<string, unknown>[]> =>
    (await db[table].find({
      limit: 1000,
      select: [...COLUMNS[table]],
      orderBy: { id: "asc" },
    })) as Record<string, unknown>[];
  return {
    authors: await rows("authors"),
    posts: await rows("posts"),
    comments: await rows("comments"),
  };
}

/** The key that joins a relation: the foreign key lives on the many side. */
function joins(
  table: TableName,
  name: string,
  row: Record<string, unknown>,
  other: Record<string, unknown>,
): boolean {
  if (table === "authors") return other.authorId === row.id;
  if (table === "posts" && name === "author") return other.id === row.authorId;
  if (table === "posts") return other.postId === row.id;
  return other.id === row.postId;
}

/**
 * Builds the result an include tree must return, from flat rows.
 *
 * Related rows are in id order, which is what the planner's primary-key tie-break gives when no
 * `orderBy` is passed. Only a tree with no `where` and no `orderBy` has an oracle.
 *
 * @param flat - Every row of the tenant
 * @param table - The table of `row`
 * @param row - A flat row
 * @param include - The include tree
 * @returns The row with its includes
 */
export function expected(
  flat: Flat,
  table: TableName,
  row: Record<string, unknown>,
  include: Readonly<Record<string, IncludeSpec>> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const name of Object.keys(include ?? {})) {
    const relation = relationOf(table, name);
    const spec = (include ?? {})[name] as IncludeSpec;
    const related = flat[relation.table].filter((other) => joins(table, name, row, other));
    const limit = spec !== true && spec.limit !== undefined ? spec.limit : related.length;
    const picked = relation.kind === "many" ? related.slice(0, limit) : related.slice(0, 1);
    const shape = (other: Record<string, unknown>): Record<string, unknown> => {
      const nested = spec === true ? undefined : spec.include;
      const full = expected(flat, relation.table, other, nested);
      const select = spec === true ? undefined : spec.select;
      if (select === undefined) return full;
      const keep: Record<string, unknown> = {};
      for (const key of select) keep[key] = full[key];
      for (const key of Object.keys(nested ?? {})) keep[key] = full[key];
      return keep;
    };
    out[name] =
      relation.kind === "many"
        ? picked.map(shape)
        : picked[0] === undefined
          ? null
          : shape(picked[0]);
  }
  return out;
}

/**
 * Builds what a `find` over `table` in id order returns for `include`.
 *
 * @param flat - Every row of the tenant
 * @param table - The table
 * @param limit - Rows asked for
 * @param include - The include tree
 * @returns Expected rows
 */
export function expectedFind(
  flat: Flat,
  table: TableName,
  limit: number,
  include: Readonly<Record<string, IncludeSpec>> | undefined,
): Record<string, unknown>[] {
  return flat[table].slice(0, limit).map((row) => expected(flat, table, row, include));
}

/**
 * Checks the shape of a result against the include tree, with no data oracle.
 *
 * Every row has exactly the selected columns and the named includes. A to-many include is an
 * array no longer than its limit. A to-one include is an object or null. It lets the fuzz catch
 * a dropped level and a wrong column set on queries that have a `where`, an `orderBy`, or a
 * `select` the oracle does not model.
 *
 * @param table - The table of `rows`
 * @param rows - Result rows
 * @param select - The caller's `select` on this level
 * @param include - The include tree on this level
 * @param path - Where this level is, for the failure message
 * @param extra - Columns every default `select` adds, such as the tenant key
 * @returns A message for the first mismatch, or `undefined`
 */
export function shapeProblem(
  table: TableName,
  rows: readonly Record<string, unknown>[],
  select: readonly string[] | undefined,
  include: Readonly<Record<string, IncludeSpec>> | undefined,
  path: string,
  extra: readonly string[] = [],
): string | undefined {
  const columns = [...(select ?? [...COLUMNS[table], ...extra])].sort();
  const names = Object.keys(include ?? {}).sort();
  const want = [...columns, ...names].sort().join(",");
  for (const row of rows) {
    const got = Object.keys(row).sort().join(",");
    if (got !== want) return `${path}: keys ${got}, wanted ${want}`;
    for (const name of names) {
      const relation = relationOf(table, name);
      const spec = (include ?? {})[name] as IncludeSpec;
      const value = row[name];
      const nested = spec === true ? undefined : spec.include;
      const chosen = spec === true ? undefined : spec.select;
      if (relation.kind === "many") {
        if (!Array.isArray(value)) return `${path}.${name}: not an array`;
        const limit = spec === true ? Infinity : (spec.limit ?? Infinity);
        if (value.length > limit)
          return `${path}.${name}: ${String(value.length)} rows over limit ${String(limit)}`;
        const found = shapeProblem(
          relation.table,
          value as Record<string, unknown>[],
          chosen,
          nested,
          `${path}.${name}`,
          extra,
        );
        if (found !== undefined) return found;
        continue;
      }
      if (value === null) continue;
      if (typeof value !== "object") return `${path}.${name}: not an object`;
      const found = shapeProblem(
        relation.table,
        [value as Record<string, unknown>],
        chosen,
        nested,
        `${path}.${name}`,
        extra,
      );
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
