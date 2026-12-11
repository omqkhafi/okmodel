import { schema, table, t, sql } from "okmodel/pg";

/** A short slug that redirects to a long URL. */
export const links = table("links", {
  id: t.identity(),
  slug: t.text().unique(),
  url: t.text(),
  createdAt: t.timestamptz().default(sql`now()`),
});

/** One row per redirect. */
export const clicks = table("clicks", {
  id: t.identity(),
  linkId: t.bigint().references("links"),
  clickedAt: t.timestamptz().default(sql`now()`),
});

export const app = schema({ casing: "snake", tables: [links, clicks] });
