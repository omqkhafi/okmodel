/**
 * `okm import drizzle` names a table after its own export.
 *
 * Drizzle 1.0.0-rc returns a plain object from `defineRelations`. The importer
 * descends into plain objects, so the tables inside it must not take the
 * name of the `relations` export, and the tables exported directly keep theirs.
 */

import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { importDrizzle } from "../src/tooling/migrate/import-drizzle.js";
import { DRIZZLE_FLAVORS, withDrizzleProject } from "./drizzle-flavors.js";

const TABLES = `import { integer, pgTable, serial, text } from "drizzle-orm/pg-core";

export const posts = pgTable("posts", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  title: text("title").notNull(),
});

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull(),
});
`;

const RC_RELATIONS = `
import { defineRelations } from "drizzle-orm";
export const relations = defineRelations({ posts, users }, (r) => ({
  posts: { author: r.one.users({ from: r.posts.userId, to: r.users.id }) },
  users: { posts: r.many.posts() },
}));
`;

const V045_RELATIONS = `
import { relations } from "drizzle-orm";
export const postsRelations = relations(posts, ({ one }) => ({
  author: one(users, { fields: [posts.userId], references: [users.id] }),
}));
`;

for (const flavor of DRIZZLE_FLAVORS) {
  const withRelations = flavor.defineRelations ? RC_RELATIONS : V045_RELATIONS;
  for (const [label, schema] of [
    ["with relations", TABLES + withRelations],
    ["without relations", TABLES],
  ] as const) {
    test(`import drizzle ${flavor.label} ${label} names each table after its export`, async () => {
      await withDrizzleProject(flavor, { "schema.ts": schema }, async (cwd) => {
        await importDrizzle(cwd, ["schema.ts", "--out", "out"]);
        const files = readdirSync(join(cwd, "out", "tables")).sort();
        expect(files).toEqual(["posts.ts", "users.ts"]);
        const users = readFileSync(join(cwd, "out", "tables", "users.ts"), "utf8");
        const posts = readFileSync(join(cwd, "out", "tables", "posts.ts"), "utf8");
        expect(users).toContain('export const users = table("users"');
        expect(posts).toContain('export const posts = table("posts"');
        expect(posts).toContain('.references("users"');
      });
    }, 60_000);
  }
}
