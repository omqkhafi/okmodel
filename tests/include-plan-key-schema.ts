/**
 * Schema and seed for the include plan-key tests.
 *
 * Authors have posts, posts have comments, and every relation has its inverse, so an include
 * chain can go four deep in either direction. Columns are nullable on purpose, so a `where`
 * on null and an `orderBy` with `nulls` have rows to disagree about. One column is hidden.
 * Two tenants hold different rows under the same schema.
 */

import { one, many, schema, t, table } from "../src/dialects/pg/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";

const authors = table(
  "authors",
  {
    id: t.id({ supplied: true }),
    name: t.text(),
    bio: t.text().nullable(),
    rank: t.integer().nullable(),
    secret: t.text().hidden(),
  },
  { relations: { posts: many("posts", "authorId") } },
);

const posts = table(
  "posts",
  {
    id: t.id({ supplied: true }),
    authorId: t.uuid().references("authors"),
    title: t.text(),
    score: t.integer().nullable(),
    note: t.text().nullable(),
  },
  { relations: { author: one("authors", "authorId"), comments: many("comments", "postId") } },
);

const comments = table(
  "comments",
  {
    id: t.id({ supplied: true }),
    postId: t.uuid().references("posts"),
    body: t.text(),
    likes: t.integer().nullable(),
  },
  { relations: { post: one("posts", "postId") } },
);

/** The schema under test. No tenancy, so nothing but the include itself can tell two plans apart. */
export const app = schema({ casing: "snake", tables: [authors, posts, comments] });

/** The same tables with column tenancy, for a tenant-scoped client. */
export const tenantApp = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [authors, posts, comments],
});

/** Tenant that owns the first seed. */
export const TENANT_A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";

/** Tenant that owns the second seed. It shares no row ids with the first. */
export const TENANT_B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";

/** The three tables of a client, insertable. */
type Seedable = {
  authors: { insert(rows: readonly object[]): PromiseLike<unknown> };
  posts: { insert(rows: readonly object[]): PromiseLike<unknown> };
  comments: { insert(rows: readonly object[]): PromiseLike<unknown> };
};

/** A client that has the three tables, or one that scopes to a tenant first. */
type SeedTarget = Seedable | { for(scope: { tenantId: string }): Seedable };

/**
 * Builds a uuid from a table letter, a tenant, and a number.
 *
 * @param kind - `a`, `p` or `c`
 * @param tenant - 0 or 1
 * @param n - Row number
 * @returns A valid version 4 uuid
 */
export function uid(kind: "a" | "p" | "c", tenant: number, n: number): string {
  const code = kind === "a" ? "1" : kind === "p" ? "2" : "3";
  return `00000000-0000-4000-8${code}0${String(tenant)}-${String(n).padStart(12, "0")}`;
}

/** Authors per tenant. The last one has no posts. */
export const AUTHORS = 4;
/** Posts of every author but the last. The last post of an author has no comments. */
export const POSTS = 3;
/** Comments of every post but the last of an author. */
export const COMMENTS = 3;

/**
 * Inserts the seed: one data set on a client without tenancy, one per tenant on a tenanted one.
 *
 * Nulls, repeated values, and ties are spread so that a filter, a sort with `nulls`, and a
 * limit each change the result.
 *
 * @param db - A connected client
 */
export async function seed(db: SeedTarget): Promise<void> {
  const tenants = "for" in db ? [TENANT_A, TENANT_B] : [undefined];
  for (let tenant = 0; tenant < tenants.length; tenant += 1) {
    const id = tenants[tenant];
    const scoped = "for" in db && id !== undefined ? db.for({ tenantId: id }) : (db as Seedable);
    const authorRows: object[] = [];
    const postRows: object[] = [];
    const commentRows: object[] = [];
    for (let a = 1; a <= AUTHORS; a += 1) {
      authorRows.push({
        id: uid("a", tenant, a),
        name: `author ${String(tenant)}.${String(a)}`,
        bio: a % 2 === 0 ? null : `bio ${String(a)}`,
        rank: a === 3 ? null : (a + tenant) % 3,
        secret: `secret ${String(tenant)}.${String(a)}`,
      });
      if (a === AUTHORS) continue;
      for (let p = 1; p <= POSTS; p += 1) {
        const post = (a - 1) * POSTS + p;
        postRows.push({
          id: uid("p", tenant, post),
          authorId: uid("a", tenant, a),
          title: `post ${String(tenant)}.${String(post)}`,
          score: post % 4 === 0 ? null : (post + tenant) % 3,
          note: post % 3 === 0 ? null : `note ${String(post % 2)}`,
        });
        if (p === POSTS) continue;
        for (let c = 1; c <= COMMENTS; c += 1) {
          const comment = (post - 1) * COMMENTS + c;
          commentRows.push({
            id: uid("c", tenant, comment),
            postId: uid("p", tenant, post),
            body: `comment ${String(tenant)}.${String(comment)}`,
            likes: comment % 5 === 0 ? null : (comment + tenant) % 4,
          });
        }
      }
    }
    await scoped.authors.insert(authorRows);
    await scoped.posts.insert(postRows);
    await scoped.comments.insert(commentRows);
  }
}
