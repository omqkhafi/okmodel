/**
 * The query scenarios of the homepage hero. Each is a schema, some seed rows,
 * and one call. `scripts/hero-derived.ts` runs the schema and the seed on
 * PGlite with the real client, then records the SQL the call plans, the value
 * it returns, and the rules `inspect()` lists. Only the labels and notes are
 * written by hand.
 */

import type { HeroScenarioId } from "./hero-groups";

/** A query as written by hand. */
export interface HeroQuerySpec {
  readonly kind: "query";
  readonly id: HeroScenarioId;
  /** Tab label. */
  readonly label: string;
  /** One sentence: the incident the feature prevents, or the job it does. */
  readonly problem: string;
  /** An identifier the shown call uses, and the linked handbook section must show in a code fence. */
  readonly anchor: string;
  /** One sentence for the foot rail. It describes what the panels show. */
  readonly note: string;
  /** Handbook page for the part of the client the query uses. */
  readonly href: string;
  /** Whole schema module. It must declare `const app`. */
  readonly schema: string;
  /**
   * Lines shown above the query. Usually a slice of {@link schema}. When
   * {@link limits} is set they may be a `connect` call that names those limits.
   */
  readonly model: string;
  /** Statements run before the query, with `db` in scope. Not shown. */
  readonly seed: string;
  /** The read or write that is shown and run. It may name variables the seed declares. */
  readonly expr: string;
  /**
   * Opt-in `connect({ limits })` applied when the call runs. Shown in
   * {@link model}. The library never turns a default on without this.
   */
  readonly limits?: { readonly find: number };
  /**
   * A call that must throw before {@link expr}. Its OkmError is recorded and
   * shown in the rules area; {@link expr} then supplies the SQL and result.
   */
  readonly refuse?: string;
  /** When true, {@link expr} itself must throw; SQL and result come from that error. */
  readonly expectError?: boolean;
}

const AUTHORS_AND_NOTES = `import { many, one, schema, table, t } from "okmodel/pg";

const authors = table(
  "authors",
  { id: t.identity(), name: t.text().unique() },
  { relations: { notes: many("notes", "authorId") } },
);

const notes = table(
  "notes",
  {
    id: t.identity(),
    title: t.text(),
    authorId: t.bigint().references("authors"),
  },
  { relations: { author: one("authors", "authorId") } },
);

const app = schema({ tables: [authors, notes] });
`;

const NOTES_MODEL = `const notes = table(
  "notes",
  {
    id: t.identity(),
    title: t.text(),
    authorId: t.bigint().references("authors"),
  },
  { relations: { author: one("authors", "authorId") } },
);`;

const SEED_NOTES = `const ada = await db.authors.insert({ name: "Ada" });
const lin = await db.authors.insert({ name: "Lin" });
await db.notes.insert({ title: "hello", authorId: ada.id });
await db.notes.insert({ title: "sql tips", authorId: ada.id });
await db.notes.insert({ title: "lunch", authorId: lin.id });
`;

const TENANT_NOTES = `import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

const notes = table("notes", { id: t.identity(), title: t.text() });

const app = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
});
`;

const ARCHIVE_NOTES = `import { schema, table, t } from "okmodel/pg";
import { archivable } from "okmodel/traits";

const notes = table("notes", { id: t.identity(), title: t.text() }, { traits: [archivable()] });

const app = schema({ tables: [notes] });
`;

const HIDDEN_USERS = `import { schema, table, t } from "okmodel/pg";

const users = table("users", {
  id: t.identity(),
  email: t.text(),
  passwordHash: t.text().hidden(),
});

const app = schema({ tables: [users] });
`;

const SEARCH_PAGES = `import { schema, table, t } from "okmodel/pg";

const pages = table("pages", {
  id: t.identity(),
  title: t.text(),
  body: t.tsvector(),
});

const app = schema({ tables: [pages] });
`;

/** Query scenarios, in walk order. */
export const HERO_QUERIES: ReadonlyArray<HeroQuerySpec> = [
  {
    kind: "query",
    id: "include",
    label: "Find with a relation",
    problem: "Loading authors and their notes in a loop sends one query per author.",
    anchor: "include:",
    note: "include is one lateral join, the filter is a parameter, and the limit is required unless limits is set in connect",
    href: "/docs/schema/relations",
    schema: AUTHORS_AND_NOTES,
    model: NOTES_MODEL,
    seed: SEED_NOTES,
    expr: `db.notes.find({
  where: { authorId: ada.id },
  orderBy: { title: "asc" },
  limit: 5,
  include: { author: true },
})`,
  },
  {
    kind: "query",
    id: "page",
    label: "Cursor page",
    problem: "Offset pages skip or repeat rows when a row is inserted between two requests.",
    anchor: ".page(",
    note: "a page is keyset pagination: the cursor is the last row, so page two does not skip or repeat",
    href: "/docs/queries/read-rows#keyset-page",
    schema: AUTHORS_AND_NOTES,
    model: NOTES_MODEL,
    seed: SEED_NOTES,
    expr: `db.notes.page({ orderBy: { title: "asc" }, limit: 2 })`,
  },
  {
    kind: "query",
    id: "aggregate",
    label: "Aggregate",
    problem: "A count per author is a hand-written group by that no compiler checks.",
    anchor: "aggregate(",
    note: "a group by is a call, not a string, and the limit is required unless limits is set in connect",
    href: "/docs/queries/shape-results#aggregate-rows",
    schema: AUTHORS_AND_NOTES,
    model: NOTES_MODEL,
    seed: SEED_NOTES,
    expr: `db.notes.aggregate({ groupBy: ["authorId"], count: true, limit: 10 })`,
  },
  {
    kind: "query",
    id: "search",
    label: "Full-text search",
    problem: "Search needs the match and the ranking to come from the same text.",
    anchor: "search:",
    note: "search is one option: the match and the ranking come from the same text, closest first",
    href: "/docs/queries/search-and-trees#text-search",
    schema: SEARCH_PAGES,
    model: `const pages = table("pages", {
  id: t.identity(),
  title: t.text(),
  body: t.tsvector(),
});`,
    seed: `await db.pages.insert({ title: "Lunch menu", body: "'lunch':1 'menu':2" });
await db.pages.insert({ title: "Rollback runbook", body: "'rollback':1 'runbook':2" });
await db.pages.insert({ title: "Deploy guide", body: "'deploy':1 'guide':2 'rollback':3" });
`,
    expr: `db.pages.find({ search: "deploy rollback", limit: 5 })`,
  },
  {
    kind: "query",
    id: "scoped",
    label: "Scoped to a tenant",
    problem: "A forgotten tenant filter on one read shows another customer's rows.",
    anchor: ".for(",
    note: "for() adds the tenant to the statement, so the other tenant's rows cannot come back",
    href: "/docs/schema/tenancy",
    schema: TENANT_NOTES,
    model: `const app = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
});`,
    seed: `const acme = "0190c5a2-8f0e-7c3a-9b2d-6e4f1a0b9c11";
const globex = "0190c5a2-8f0e-7c3a-9b2d-6e4f1a0b9c22";
await db.for({ tenantId: acme }).notes.insert({ title: "acme roadmap" });
await db.for({ tenantId: acme }).notes.insert({ title: "acme budget" });
await db.for({ tenantId: globex }).notes.insert({ title: "globex plan" });
`,
    expr: `db.for({ tenantId: acme }).notes.find({ limit: 5 })`,
  },
  {
    kind: "query",
    id: "archived",
    label: "Archived rows",
    problem: "A deleted row shows up in a list because one query forgot the filter.",
    anchor: "archivable()",
    note: "an archived row is kept and skipped: every read carries the predicate, with no where from you",
    href: "/docs/schema/traits#on-one-table",
    schema: ARCHIVE_NOTES,
    model: `const notes = table("notes", { id: t.identity(), title: t.text() }, { traits: [archivable()] });`,
    seed: `await db.notes.insert({ title: "keep" });
await db.notes.insert({ title: "old draft" });
await db.notes.archive({ where: { title: "old draft" } });
`,
    expr: `db.notes.find({ limit: 5 })`,
  },
  {
    kind: "query",
    id: "hiddenRead",
    label: "Hidden column",
    problem: "One select * would put the password hash in an API response.",
    anchor: ".hidden()",
    note: "passwordHash is stored and never selected: a plain find leaves it out of the SQL itself",
    href: "/docs/schema/visibility",
    schema: HIDDEN_USERS,
    model: `const users = table("users", {
  id: t.identity(),
  email: t.text(),
  passwordHash: t.text().hidden(),
});`,
    seed: `await db.users.insert({ email: "ada@example.com", passwordHash: "$argon2id$..." });
`,
    expr: `db.users.find({ limit: 5 })`,
  },
  {
    kind: "query",
    id: "defaultLimits",
    label: "Default limits",
    problem: "One find that forgot its limit should not read the whole table.",
    anchor: "limits:",
    note: "the default is yours to set, the library never turns it on",
    href: "/docs/operate/query-limits",
    schema: AUTHORS_AND_NOTES,
    model: `connect(url, {
  schema: app,
  limits: { find: 100 },
});`,
    limits: { find: 100 },
    seed: SEED_NOTES,
    expr: `db.notes.find()`,
  },
  {
    kind: "query",
    id: "noLimit",
    label: "No limit, refused",
    problem: "A find with no limit on a table of millions of rows reads every row into memory.",
    anchor: ".find(",
    note: "without a limit and without limits in connect, the call is refused before a statement runs",
    href: "/docs/operate/query-limits",
    schema: AUTHORS_AND_NOTES,
    model: NOTES_MODEL,
    seed: SEED_NOTES,
    expr: `db.notes.find({ where: { title: "hello" } })`,
    expectError: true,
  },
  {
    kind: "query",
    id: "writeFilter",
    label: "Write needs a filter",
    problem: "An update with no where rewrites every row in the table.",
    anchor: ".update(",
    note: "an update with no where is refused, then the same set with a where writes one row",
    href: "/docs/queries/write-rows",
    schema: AUTHORS_AND_NOTES,
    model: NOTES_MODEL,
    seed: `const ada = await db.authors.insert({ name: "Ada" });
const note = await db.notes.insert({ title: "draft", authorId: ada.id });
`,
    refuse: `db.notes.update({ set: { title: "edited" } })`,
    expr: `db.notes.update({ set: { title: "edited" }, where: { id: note.id } })`,
  },
  {
    kind: "query",
    id: "tree",
    label: "Tree",
    problem: "Walking a parent and child table in application code sends one query per level.",
    anchor: "descendants(",
    note: "descendants walks the self-relation with a recursive statement and a required limit",
    href: "/docs/queries/search-and-trees#descendants",
    schema: `import { many, schema, table, t } from "okmodel/pg";

const nodes = table(
  "nodes",
  {
    id: t.identity(),
    parentId: t.bigint().nullable().references("nodes"),
    name: t.text(),
  },
  { relations: { children: many("nodes", "parentId") } },
);

const app = schema({ tables: [nodes] });
`,
    model: `const nodes = table(
  "nodes",
  {
    id: t.identity(),
    parentId: t.bigint().nullable().references("nodes"),
    name: t.text(),
  },
  { relations: { children: many("nodes", "parentId") } },
);`,
    seed: `const root = await db.nodes.insert({ name: "root", parentId: null });
const mid = await db.nodes.insert({ name: "mid", parentId: root.id });
await db.nodes.insert({ name: "leaf", parentId: mid.id });
await db.nodes.insert({ name: "other", parentId: root.id });
`,
    expr: `db.nodes.descendants(root.id, { relation: "children", limit: 10 })`,
  },
  {
    kind: "query",
    id: "jsonPath",
    label: "JSON path",
    problem: "A filter on one key inside a jsonb column is a raw SQL string that nothing checks.",
    anchor: "path(",
    note: "path() is a where operator: the segments and the comparison are parameters, and the column stays typed",
    href: "/docs/queries/where-operators",
    schema: `import { eq, path, schema, table, t } from "okmodel/pg";

const events = table("events", {
  id: t.identity(),
  meta: t.jsonb(),
});

const app = schema({ tables: [events] });
`,
    model: `import { eq, path, schema, table, t } from "okmodel/pg";

const events = table("events", {
  id: t.identity(),
  meta: t.jsonb(),
});`,
    seed: `await db.events.insert({ meta: { author: { name: "ada" }, published: true } });
await db.events.insert({ meta: { author: { name: "lin" }, published: false } });
`,
    expr: `db.events.find({
  where: { meta: path(["author", "name"], eq("ada")) },
  limit: 5,
})`,
  },
];
