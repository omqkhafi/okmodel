/**
 * Fixture Drizzle schema with global `casing: "snake_case"`, drizzle-orm 0.45.4 only.
 *
 * `casing-0.45.4.sql` is what `drizzle-kit generate` (0.31.10) wrote with `casing: "snake_case"`.
 * `drizzle-kit export` ignores the casing. The foreign key is named from the SQL column
 * (`post_items_profile_id_...`), while `getName()` spells the property (`profileId`).
 */

import { integer, pgTable, text } from "drizzle-orm/pg-core";
export const userProfiles = pgTable("user_profiles", { id: integer().primaryKey().generatedByDefaultAsIdentity() });
export const postItems = pgTable("post_items", { id: integer().primaryKey().generatedByDefaultAsIdentity(), profileId: integer().notNull().references(() => userProfiles.id), title: text() });
