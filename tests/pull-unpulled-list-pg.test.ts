/**
 * The "not pulled yet" list names only what pull still leaves out.
 *
 * `introspect.mdx` listed procedures, event triggers, and policies there after pull
 * began to write them. The page and the report agree with this test.
 */

import { expect } from "bun:test";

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
