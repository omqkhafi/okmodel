/**
 * The "not pulled yet" list names only what pull still leaves out.
 *
 * `introspect.mdx` listed procedures, event triggers, and policies there after pull
 * began to write them. The page and the report agree with this test.
 */

import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

postgresTest(
  gate,
  "pull writes a procedure, an event trigger, and a policy, and lists none of them as not pulled yet",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(`
        create table notes (id int primary key, title text);
        alter table notes enable row level security;
        create policy titled on notes using (title = 'kept');
        create procedure touch(n int) language sql as 'select 1';
        create function ev() returns event_trigger language plpgsql as 'begin null; end';
        create event trigger log_ddl on ddl_command_end execute function ev();
      `);
      await withPulledProject(database.url, async (project) => {
        expect(project.pull.status, project.pull.out).toBe(0);
        const listed = project.pull.out.split("not pulled yet")[1] ?? "";
        expect(listed).toContain("roles:");
        expect(listed).toContain("aggregates:");
        for (const word of ["procedure", "event trigger", "polic"]) {
          expect(listed.toLowerCase()).not.toContain(word);
        }
        const schema = project.pull.files["schema.ts"] ?? "";
        expect(schema).toContain('kind: "procedure"');
        expect(schema).toContain('event: "ddl_command_end"');
        expect(project.pull.files["tables/notes.ts"]).toContain("policies:");
      });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

/** The kinds the pull page says are printed under `not pulled yet`, read from its sentence. */
function documentedKinds(): readonly string[] {
  const page = readFileSync(
    join(import.meta.dir, "../site/content/docs/reference/cli/introspect.mdx"),
    "utf8",
  );
  const found = /([A-Z][A-Za-z, ]+?) are printed under `not pulled yet` with a count/.exec(page);
  if (found?.[1] === undefined) throw new Error("introspect.mdx has no list of unpulled kinds");
  return found[1]
    .replace(", and ", ", ")
    .split(", ")
    .map((item) => item.trim().toLowerCase());
}

postgresTest(
  gate,
  "every kind the pull page lists under not pulled yet is printed with its count for a database that has it",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(`
        drop role if exists qa_reader;
        create role qa_reader nologin;
        create table notes (id int primary key, title text);
        grant select on notes to qa_reader;
        alter default privileges in schema public grant select on tables to qa_reader;
        create aggregate qa_sum(int) (sfunc = int4pl, stype = int, initcond = '0');
        create rule notes_ins as on insert to notes do also select 1;
      `);
      const kinds = documentedKinds();
      expect(kinds).toEqual(["roles", "grants", "default privileges", "aggregates", "rules"]);
      await withPulledProject(database.url, async (project) => {
        expect(project.pull.status, project.pull.out).toBe(0);
        const listed = project.pull.out.split("not pulled yet")[1] ?? "";
        for (const kind of kinds) {
          const line = new RegExp(`^  ${kind}: (\\d+) — `, "m").exec(listed);
          expect(line, `${kind} in ${listed}`).not.toBeNull();
          expect(Number(line?.[1]), kind).toBeGreaterThan(0);
        }
      });
    } finally {
      await client.unsafe(`drop owned by qa_reader`).catch(() => undefined);
      await client.unsafe(`drop role if exists qa_reader`).catch(() => undefined);
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "a database with none of them prints each kind with a count of 0, and the usage on public is not a grant",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(`create table notes (id int primary key)`);
      await withPulledProject(database.url, async (project) => {
        const listed = project.pull.out.split("not pulled yet")[1] ?? "";
        for (const kind of documentedKinds()) expect(listed).toContain(`  ${kind}: 0 — `);
      });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);
