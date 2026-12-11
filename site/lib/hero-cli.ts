/**
 * The command-line scenarios of the homepage hero. Each is a small project, a
 * database, and the `okm` commands a reader would type. `scripts/hero-derived.ts`
 * runs them for real: the project is written to a scratch directory, the
 * database is PGlite behind a socket, and the output on the stage is what the
 * CLI printed. Only the labels, the problem line, and the note are written by
 * hand.
 */

import type { HeroScenarioId } from "./hero-groups";

/** One step run before the commands the stage shows. */
export type HeroCliStep =
  | { readonly okm: ReadonlyArray<string> }
  | {
      /** SQL run on the database. */
      readonly sql: string;
      /** The left panel shows this SQL as the starting point. At most one step sets it. */
      readonly shown?: true;
    };

/** What the left panel shows. */
export type HeroCliInput =
  /** The SQL of the step marked `shown`. */
  | { readonly kind: "sql" }
  /** A project file as it is when the commands run. */
  | { readonly kind: "file"; readonly path: string; readonly lang: "ts" | "sql" }
  /** One edit to a project file, applied after the steps and shown as a diff. */
  | {
      readonly kind: "diff";
      readonly path: string;
      readonly lang: "ts" | "sql";
      readonly find: string;
      readonly replace: string;
    };

/** A command-line scenario as written by hand. */
export interface HeroCliSpec {
  readonly kind: "cli";
  readonly id: HeroScenarioId;
  /** Tab label. */
  readonly label: string;
  /** One sentence: the incident the feature prevents, or the job it does. */
  readonly problem: string;
  /** One sentence for the foot rail. It describes what the panels show. */
  readonly note: string;
  /** Handbook section for the command. */
  readonly href: string;
  /** Text the shown commands or input use, and the linked section must show in a code fence. */
  readonly anchor: string;
  /** Project files written before anything runs, by relative path. The config is written when absent. */
  readonly files: Readonly<Record<string, string>>;
  /** Steps run first, in order. They are not shown, except the SQL marked `shown`. */
  readonly steps: ReadonlyArray<HeroCliStep>;
  readonly input: HeroCliInput;
  /** `okm` arguments, one command per entry. They run in order and are shown. */
  readonly commands: ReadonlyArray<ReadonlyArray<string>>;
  /** Files the commands wrote that the stage shows after the output. */
  readonly show?: ReadonlyArray<string>;
}

/** The config every project uses unless it brings its own. The URL is the scratch database. */
export const HERO_CLI_CONFIG = `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  database: process.env.DATABASE_URL!,
});
`;

/** The small schema most command scenarios start from. */
const SCHEMA = `import { schema, table, t } from "okmodel/pg";

const authors = table("authors", {
  id: t.identity(),
  name: t.text(),
});

const notes = table("notes", {
  id: t.identity(),
  title: t.text().nullable(),
  authorId: t.bigint(),
});

export default schema({ tables: [authors, notes] });
`;

/** The tables of a database that already exists and has no okmodel in it. */
const EXISTING_DATABASE = `create table authors (
  id bigint generated always as identity primary key,
  name text not null unique
);

create table notes (
  id bigint generated always as identity primary key,
  title text not null,
  author_id bigint not null references authors (id),
  created_at timestamptz not null default now()
);

create index notes_author_idx on notes (author_id);
`;

const DRIZZLE_SCHEMA = `import { bigint, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const authors = pgTable("authors", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  name: text("name").notNull().unique(),
});

export const notes = pgTable("notes", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  title: text("title").notNull(),
  authorId: bigint("author_id", { mode: "number" }).notNull().references(() => authors.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
`;

/** Command scenarios, in walk order. */
export const HERO_CLI: ReadonlyArray<HeroCliSpec> = [
  {
    kind: "cli",
    id: "doctorProduction",
    label: "doctor --production",
    problem: "A production target that is not marked protected, and logs in as a superuser, ships without anyone seeing it.",
    note: "doctor reads the target in one read-only transaction and exits 1 on a fail finding",
    href: "/docs/reference/cli/check#doctor---production",
    anchor: "okm doctor --production",
    files: { "schema.ts": SCHEMA },
    steps: [{ okm: ["generate", "init"] }, { okm: ["migrate", "apply"] }],
    input: { kind: "file", path: "okmodel.config.ts", lang: "ts" },
    commands: [["doctor", "--production"]],
  },
  {
    kind: "cli",
    id: "drift",
    label: "Drift",
    problem: "A column added by hand in a console is not in schema.ts, and nothing says so.",
    note: "check compares the live database with schema.ts and lists each statement that would remove the difference",
    href: "/docs/reference/cli/check#check",
    anchor: "okm check",
    files: { "schema.ts": SCHEMA },
    steps: [
      { okm: ["generate", "init"] },
      { okm: ["migrate", "apply"] },
      {
        sql: `alter table notes add column body text;
create index notes_title_idx on notes (title);
`,
        shown: true,
      },
    ],
    input: { kind: "sql" },
    commands: [["check"]],
  },
  {
    kind: "cli",
    id: "migrateCheck",
    label: "migrate verify",
    problem: "A migration file edited after review no longer builds the schema its catalog records.",
    note: "migrate verify replays every file in a scratch schema and compares the result with the stored catalog",
    href: "/docs/reference/cli/migrate#migrate-verify",
    anchor: "okm migrate verify",
    files: { "schema.ts": SCHEMA },
    steps: [{ okm: ["generate", "init"] }],
    input: {
      kind: "diff",
      path: "migrations/0001_init.sql",
      lang: "sql",
      find: '"authorId" bigint not null',
      replace: '"authorId" integer not null',
    },
    commands: [["migrate", "verify"]],
  },
  {
    kind: "cli",
    id: "heavyPlan",
    label: "Heavy step",
    problem: "A step that takes ACCESS EXCLUSIVE for the whole build reads like any other statement in a diff.",
    note: "generate marks the step blocking, and apply stops before the first statement on 200,000 rows until --allow-blocking",
    href: "/docs/migrations/waiting-for-locks#large-tables",
    anchor: "okm migrate apply",
    files: {
      "schema.ts": `import { schema, table, t } from "okmodel/pg";

const bookings = table("bookings", {
  id: t.identity(),
  roomId: t.integer(),
  during: t.tstzrange(),
});

export default schema({ tables: [bookings] });
`,
    },
    steps: [
      { okm: ["generate", "init"] },
      { okm: ["migrate", "apply"] },
      {
        sql: `insert into bookings ("roomId", during)
select g, tstzrange(timestamptz '2026-01-01' + g * interval '1 minute', timestamptz '2026-01-01' + g * interval '1 minute' + interval '30 seconds')
from generate_series(1, 200000) g;
analyze bookings;
`,
      },
    ],
    input: {
      kind: "diff",
      path: "schema.ts",
      lang: "ts",
      find: "  during: t.tstzrange(),\n});",
      replace: `  during: t.tstzrange(),
}, {
  exclusions: (columns) => ({
    one: {
      on: [
        [columns.roomId, "eq"],
        [columns.during, "overlaps"],
      ],
    },
  }),
});`,
    },
    commands: [["generate", "no_overlap"], ["migrate", "apply"]],
  },
  {
    kind: "cli",
    id: "pull",
    label: "pull",
    problem: "An existing database has no schema.ts to start from.",
    note: "pull reads the live catalog and writes one table file per table, plus the schema file",
    href: "/docs/reference/cli/introspect#pull",
    anchor: "okm pull",
    files: {},
    steps: [{ sql: EXISTING_DATABASE, shown: true }],
    input: { kind: "sql" },
    commands: [["pull"]],
    show: ["tables/notes.ts"],
  },
  {
    kind: "cli",
    id: "baseline",
    label: "baseline",
    problem: "Adopting a database must not replay DDL against tables that already exist.",
    note: "baseline records the head snapshot as applied history and writes okm_meta and okm_history, nothing else",
    href: "/docs/migrations/adopt-existing-database",
    anchor: "okm migrate baseline",
    files: {},
    steps: [{ sql: EXISTING_DATABASE, shown: true }, { okm: ["pull"] }],
    input: { kind: "sql" },
    commands: [["generate", "init"], ["migrate", "baseline"], ["check"]],
  },
  {
    kind: "cli",
    id: "fromDrizzle",
    label: "From Drizzle",
    problem: "A Drizzle schema should become an okmodel schema without retyping every table.",
    note: "import drizzle runs the file, reads its tables, and writes one table file per table, with no database",
    href: "/docs/reference/cli/introspect#import-drizzle",
    anchor: "okm import drizzle",
    files: { "src/db/schema.ts": DRIZZLE_SCHEMA },
    steps: [],
    input: { kind: "file", path: "src/db/schema.ts", lang: "ts" },
    commands: [["import", "drizzle", "./src/db/schema.ts", "--out", "./adopted"]],
    show: ["adopted/tables/notes.ts"],
  },
];
