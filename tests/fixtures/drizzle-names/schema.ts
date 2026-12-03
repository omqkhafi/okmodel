/**
 * Fixture Drizzle schema for the constraint-name proof (`import-drizzle-baseline-pg.test.ts`).
 *
 * Test-only. The two `export-*.sql` files are what `drizzle-kit export` printed for this file:
 * drizzle-kit 0.31.10 with drizzle-orm 0.45.4, and drizzle-kit 1.0.0-rc.6 with drizzle-orm
 * 1.0.0-rc.6. Regenerate with `bunx drizzle-kit export --dialect postgresql --schema schema.ts`
 * in a project that installs that pair. The 0.45 line names a foreign key `_fk`, and the 1.0
 * line names it `_fkey` with the parent table and columns in the name.
 *
 * Only names `table()` can store are here. A unique constraint, a composite primary key, or a
 * check that Drizzle names another way than `{table}_{columns}_key`, `{table}_pkey`, or
 * `{table}_{key}_check` cannot be baselined: `table()` has no option for those names.
 */

import { foreignKey, integer, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  email: text("email").notNull(),
  name: text("name").notNull(),
}, (t) => [unique("users_name_key").on(t.name)]);

export const posts = pgTable("posts", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  userId: integer("user_id").notNull().references(() => users.id),
  title: text("title").notNull(),
});

export const tags = pgTable("tags", {
  postId: integer("post_id").notNull().references(() => posts.id, { onDelete: "cascade" }),
  tag: text("tag").notNull(),
}, (t) => [primaryKey({ name: "tags_pkey", columns: [t.postId, t.tag] })]);

export const tagNotes = pgTable("tag_notes", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  postId: integer("post_id").notNull(),
  tag: text("tag").notNull(),
}, (t) => [foreignKey({ columns: [t.postId, t.tag], foreignColumns: [tags.postId, tags.tag] })]);

export const comments = pgTable("comments", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  postId: integer("post_id").notNull(),
  parentId: integer("parent_id"),
}, (t) => [
  foreignKey({ name: "comments_post_fk", columns: [t.postId], foreignColumns: [posts.id] }),
  foreignKey({ columns: [t.parentId], foreignColumns: [t.id] }),
]);

export const memberships = pgTable("memberships", {
  userId: integer("user_id").notNull(),
  teamId: integer("team_id").notNull(),
}, (t) => [primaryKey({ name: "memberships_pkey", columns: [t.userId, t.teamId] })]);

export const organizationMembers = pgTable("organization_members", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
});

// The key name is longer than 63 bytes, so Postgres keeps a prefix of it.
export const organizationMemberInvitations = pgTable("organization_member_invitations", {
  id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
  organizationMemberId: integer("organization_member_id")
    .notNull()
    .references(() => organizationMembers.id),
});
