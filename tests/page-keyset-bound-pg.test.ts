/**
 * Keyset pages start at an index bound and return the rows the old condition returned.
 *
 * The old condition is a list of alternatives, which Postgres filters row by
 * row. `oldAfter` below is that list, written out here as the oracle. Every
 * order runs over data with duplicate and null sort values, page by page, and
 * each page has to equal the rows the oracle selects after the same cursor row.
 * The plan test reads EXPLAIN on a table with an index, at page 2000.
 */

import { expect } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { integer, schema, table, text, timestamptz } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const posts = table("posts", {
  id: integer().primaryKey(),
  createdAt: timestamptz(),
  views: integer(),
  status: text(),
  score: integer().nullable(),
});
const app = schema({ casing: "snake", tables: [posts] });
const gate = await loadPostgresGate();

type Dir = "asc" | "desc";
type Nulls = "first" | "last";
type Spec = { readonly field: string; readonly dir: Dir; readonly nulls: Nulls };

const COLUMN: Readonly<Record<string, { readonly sql: string; readonly notNull: boolean }>> = {
  id: { sql: "id", notNull: true },
  createdAt: { sql: "created_at", notNull: true },
  views: { sql: "views", notNull: true },
  score: { sql: "score", notNull: false },
};

const spec = (field: string, dir: Dir, nulls: Nulls): Spec => ({ field, dir, nulls });

/** Each order is one test. The primary key breaks ties, as `page()` does, in the direction of the last key. */
const ORDERS: readonly {
  readonly title: string;
  readonly keys: readonly Spec[];
  readonly live?: true;
}[] = [
  { title: "createdAt asc", keys: [spec("createdAt", "asc", "last")] },
  { title: "createdAt desc", keys: [spec("createdAt", "desc", "first")] },
  { title: "createdAt asc nulls first", keys: [spec("createdAt", "asc", "first")] },
  { title: "views asc", keys: [spec("views", "asc", "last")] },
  { title: "views desc", keys: [spec("views", "desc", "first")] },
  { title: "views desc nulls last", keys: [spec("views", "desc", "last")] },
  { title: "views desc with status live", keys: [spec("views", "desc", "first")], live: true },
  { title: "score asc nulls last", keys: [spec("score", "asc", "last")] },
  { title: "score asc nulls first", keys: [spec("score", "asc", "first")] },
  { title: "score desc nulls first", keys: [spec("score", "desc", "first")] },
  { title: "score desc nulls last", keys: [spec("score", "desc", "last")] },
  {
    title: "views desc, createdAt asc",
    keys: [spec("views", "desc", "first"), spec("createdAt", "asc", "last")],
  },
  {
    title: "views asc, createdAt asc",
    keys: [spec("views", "asc", "last"), spec("createdAt", "asc", "last")],
  },
  {
    title: "score asc nulls last, views desc",
    keys: [spec("score", "asc", "last"), spec("views", "desc", "first")],
  },
  {
    title: "createdAt asc, score desc nulls first",
    keys: [spec("createdAt", "asc", "last"), spec("score", "desc", "first")],
  },
  {
    title: "score asc nulls first, createdAt asc",
    keys: [spec("score", "asc", "first"), spec("createdAt", "asc", "last")],
  },
];

type Cursor = Readonly<Record<string, unknown>>;

/** The condition before this change: one alternative per key, with the `is null` arms. */
function oldAfter(keys: readonly Spec[], cursor: Cursor, params: unknown[]): string {
  const param = (value: unknown): string => {
    params.push(value);
    return `$${String(params.length)}`;
  };
  const alternatives: string[] = [];
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index] as Spec;
    const value = cursor[key.field];
    const column = COLUMN[key.field] as { sql: string; notNull: boolean };
    if (value === null && key.nulls === "last") continue;
    const parts: string[] = [];
    for (let before = 0; before < index; before += 1) {
      const prior = keys[before] as Spec;
      const ref = `t.${(COLUMN[prior.field] as { sql: string }).sql}`;
      const held = cursor[prior.field];
      parts.push(held === null ? `${ref} is null` : `${ref} = ${param(held)}`);
    }
    const ref = `t.${column.sql}`;
    const op = key.dir === "asc" ? ">" : "<";
    if (value === null) parts.push(`${ref} is not null`);
    else if (column.notNull || key.nulls !== "last") parts.push(`${ref} ${op} ${param(value)}`);
    else parts.push(`(${ref} ${op} ${param(value)} or ${ref} is null)`);
    alternatives.push(`(${parts.join(" and ")})`);
  }
  return alternatives.length === 0 ? "false" : alternatives.join(" or ");
}

/** The primary key breaks ties the way the last order key runs, nulls placement included. */
const tied = (keys: readonly Spec[]): readonly Spec[] => {
  const last = keys[keys.length - 1] as Spec;
  return [...keys, spec("id", last.dir, last.nulls)];
};

const orderSql = (keys: readonly Spec[]): string =>
  tied(keys)
    .map((key) => `t.${(COLUMN[key.field] as { sql: string }).sql} ${key.dir} nulls ${key.nulls}`)
    .join(", ");

const orderBy = (keys: readonly Spec[]): Record<string, unknown> =>
  Object.fromEntries(keys.map((key) => [key.field, { dir: key.dir, nulls: key.nulls }]));

for (const order of ORDERS) {
  postgresTest(
    gate,
    `page by page, ${order.title} returns the rows the old condition returns`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        await sql.unsafe(
          `insert into ${name}.posts (id, created_at, views, status, score) select g, timestamptz '2026-01-01' + ((g / 3) * interval '1 second'), (g * 7919) % 40, case when g % 4 = 0 then 'draft' else 'live' end, case when g % 5 = 0 then null else g % 7 end from generate_series(1, 300) g`,
        );
        const db = connect(open({ url: primaryUrl(), searchPath: name, max: 1 }), { schema: app });
        try {
          await db.connected;
          const size = 17;
          const where = order.live === true ? { status: "live" } : {};
          const whereSql = order.live === true ? "t.status = 'live'" : "true";
          const everything = await sql.unsafe(
            `select id from ${name}.posts t where ${whereSql} order by ${orderSql(order.keys)}`,
          );
          const expected = everything.map((row) => row.id as number);
          const seen: number[] = [];
          let after: string | undefined;
          let pages = 0;
          for (;;) {
            const page = await db.posts.page({
              where,
              orderBy: orderBy(order.keys) as never,
              limit: size,
              ...(after === undefined ? {} : { after }),
            });
            const ids = page.items.map((row) => row.id);
            if (seen.length > 0) {
              const last = seen[seen.length - 1];
              const [cursorRow] = await sql.unsafe(
                `select * from ${name}.posts where id = ${String(last)}`,
              );
              const cursor: Cursor = {
                id: cursorRow?.id,
                createdAt: cursorRow?.created_at,
                views: cursorRow?.views,
                score: cursorRow?.score,
              };
              const params: unknown[] = [];
              const keys = tied(order.keys);
              const predicate = oldAfter(keys, cursor, params);
              const old = await sql.unsafe(
                `select id from ${name}.posts t where ${whereSql} and (${predicate}) order by ${orderSql(order.keys)} limit ${String(size)}`,
                params as never,
              );
              expect(ids, `${order.title} after id ${String(last)}`).toEqual(
                old.map((row) => row.id as number),
              );
            }
            seen.push(...ids);
            pages += 1;
            if (page.next === null) break;
            after = page.next;
          }
          expect(pages).toBeGreaterThan(5);
          expect(seen).toEqual(expected);
        } finally {
          await db.close();
        }
      });
    },
    120_000,
  );
}

const ROWS = 150_000;
const SIZE = 50;
const DEEP = 2_000;

const PLANS: readonly {
  readonly title: string;
  readonly keys: readonly Spec[];
  readonly live?: true;
  readonly column: string;
}[] = [
  { title: "createdAt asc", keys: [spec("createdAt", "asc", "last")], column: "created_at" },
  {
    title: "views desc with status live",
    keys: [spec("views", "desc", "first")],
    live: true,
    column: "views",
  },
  { title: "views desc", keys: [spec("views", "desc", "first")], column: "views" },
];

postgresTest(
  gate,
  `EXPLAIN at page ${String(DEEP)} shows an Index Cond and buffers within 3x of page 1`,
  async () => {
    await withPostgresSchema(async (sql, name) => {
      for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
      await sql.unsafe(
        `insert into ${name}.posts (id, created_at, views, status, score) select g, timestamptz '2026-01-01' + ((g / 3) * interval '1 second'), (g * 7919) % 5000, case when g % 4 = 0 then 'draft' else 'live' end, case when g % 5 = 0 then null else g % 50 end from generate_series(1, ${String(ROWS)}) g`,
      );
      await sql.unsafe(`create index on ${name}.posts (created_at, id)`);
      await sql.unsafe(`create index on ${name}.posts (views desc, id desc)`);
      await sql.unsafe(`create index on ${name}.posts (status, views desc, id desc)`);
      await sql.unsafe(`analyze ${name}.posts`);
      const db = connect(open({ url: primaryUrl(), searchPath: name, max: 1 }), { schema: app });
      try {
        await db.connected;
        for (const plan of PLANS) {
          const where = plan.live === true ? { status: "live" } : {};
          const query = (after?: string) =>
            db.posts.page({
              where,
              select: ["id"],
              orderBy: orderBy(plan.keys) as never,
              limit: SIZE,
              ...(after === undefined ? {} : { after }),
            });
          let after: string | undefined;
          for (let page = 1; page < DEEP; page += 1) {
            const result = await query(after);
            if (result.next === null) throw new Error(`ran out of pages at ${String(page)}`);
            after = result.next;
          }
          const buffers = async (cursor?: string): Promise<{ blocks: number; text: string }> => {
            const described = await query(cursor).sql();
            const rows = await sql.unsafe(
              `explain (analyze, buffers, format json) ${described.text}`,
              described.params as never,
            );
            const plans = rows[0]?.["QUERY PLAN"] as { Plan: Record<string, number> }[] | undefined;
            const root = plans?.[0]?.Plan ?? {};
            const json = JSON.stringify(rows);
            return {
              blocks: (root["Shared Hit Blocks"] ?? 0) + (root["Shared Read Blocks"] ?? 0),
              text: json,
            };
          };
          const first = await buffers();
          const deep = await buffers(after);
          expect(deep.text, `${plan.title} Index Cond`).toContain(`"Index Cond"`);
          expect(deep.text, `${plan.title} bound on ${plan.column}`).toMatch(
            new RegExp(`"Index Cond":"[^"]*${plan.column}[^"]*"`),
          );
          expect(
            deep.blocks,
            `${plan.title}: page ${String(DEEP)} read ${String(deep.blocks)} buffers, page 1 read ${String(first.blocks)}`,
          ).toBeLessThanOrEqual(first.blocks * 3 + 3);
        }
      } finally {
        await db.close();
      }
    });
  },
  300_000,
);
