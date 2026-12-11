/**
 * A declared comment is written, checked, pulled, and checked again, for each kind of object.
 *
 * Each test runs the closed loop (`generate init`, `migrate apply`, `check`, `migrate verify`,
 * `pull` into an empty directory, `check` on that project) on a schema that comments one
 * kind of object. Then it reads the comment from the catalog the migration wrote, and reads
 * the comment text from the pulled files. A view column comment was built and never written,
 * and `okm pull` left out the comment of a view, a materialized view, a function, a procedure,
 * a trigger, an event trigger, an enum, a domain, and a composite type.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, withProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const TEXT = "kept comment";

/** Runs the loop, then returns the comment the catalog holds and every pulled file. */
async function loopAndRead(
  source: string,
  describe: string,
): Promise<{ readonly stored: string | null; readonly pulled: string }> {
  const database = await createIsolatedDatabase();
  const client = openPostgres(database.url);
  try {
    const outcome = await closedLoop(source, database.url);
    expect(outcome.kind, outcome.kind === "failed" ? outcome.detail : outcome.kind).toBe("passed");
    if (outcome.kind !== "passed") throw new Error("loop did not pass");
    const rows = await client.unsafe(describe);
    const stored = rows[0] === undefined ? null : (Object.values(rows[0])[0] as string | null);
    return { stored, pulled: Object.values(outcome.pulled).join("\n") };
  } finally {
    await client.end({ timeout: 5 });
    await database.close();
  }
}

const NOTES = `import { schema, sql, table, t } from "okmodel/pg";
`;
const COMPOSITE = `${NOTES}import { composite } from "okmodel/pg/composite";
`;

/** One test per kind. `stored` is the catalog query for the comment, `kind` names the test. */
type Case = {
  readonly kind: string;
  readonly source: string;
  readonly describe: string;
};

const CASES: readonly Case[] = [
  {
    kind: "table",
    source: `${NOTES}
export default schema({ tables: [table("notes", { id: t.identity() }, { comment: "${TEXT}" })] });`,
    describe: `select obj_description('public.notes'::regclass, 'pg_class')`,
  },
  {
    kind: "column",
    source: `${NOTES}
export default schema({ tables: [table("notes", { id: t.identity(), title: t.text().comment("${TEXT}") })] });`,
    describe: `select col_description('public.notes'::regclass, 2)`,
  },
  {
    kind: "sequence",
    source: `${NOTES}
export default schema({ tables: [table("notes", { id: t.identity({ comment: "${TEXT}" }) })] });`,
    describe: `select obj_description('public.notes_id_seq'::regclass, 'pg_class')`,
  },
  {
    kind: "index",
    source: `import { index, schema, table, t } from "okmodel/pg";
export default schema({ tables: [table("notes", { id: t.identity(), title: t.text() }, { indexes: (c) => [index(c.title).comment("${TEXT}")] })] });`,
    describe: `select obj_description('public.notes_title_idx'::regclass, 'pg_class')`,
  },
  {
    kind: "check",
    source: `${NOTES}
export default schema({ tables: [table("notes", { id: t.identity(), n: t.integer() }, { checks: { positive: { expression: (c) => sql\`\${c.n} > 0\`, comment: "${TEXT}" } } })] });`,
    describe: `select obj_description(oid, 'pg_constraint') from pg_constraint where conname = 'notes_positive_check'`,
  },
  {
    kind: "foreign key",
    source: `${NOTES}
const owners = table("owners", { id: t.identity() });
const notes = table("notes", { id: t.identity(), ownerId: t.bigint() }, { foreignKeys: () => ({ notes_ownerId_fkey: { columns: ["ownerId"], references: { table: "owners", columns: ["id"] }, comment: "${TEXT}" } }) });
export default schema({ tables: [owners, notes] });`,
    describe: `select obj_description(oid, 'pg_constraint') from pg_constraint where contype = 'f'`,
  },
  {
    kind: "policy",
    source: `import "okmodel/policy";
import { schema, table, t } from "okmodel/pg";
export default schema({ tables: [table("notes", { id: t.identity(), title: t.text() }, { policies: () => ({ titled: { to: "okm", using: { title: "kept" }, comment: "${TEXT}" } }) })] });`,
    describe: `select obj_description(oid, 'pg_policy') from pg_policy where polname = 'titled'`,
  },
  {
    kind: "composite field",
    source: `${COMPOSITE}
const address = composite("address", { city: t.text().comment("${TEXT}") });
export default schema({ tables: [table("people", { id: t.identity(), home: address })] });`,
    describe: `select col_description('address'::regclass, 1)`,
  },
  {
    kind: "view",
    source: `import { schema, table, t } from "okmodel/pg";
import { view } from "okmodel/view";
const notes = table("notes", { id: t.identity(), title: t.text() });
const titled = view("titled", { tables: [notes], comment: "${TEXT}" }, (q) => q.notes.find({ select: ["id", "title"] }));
export default schema({ tables: [notes], views: [titled] });`,
    describe: `select obj_description('public.titled'::regclass, 'pg_class')`,
  },
  {
    kind: "materialized view",
    source: `import { schema, table, t } from "okmodel/pg";
import { materializedView } from "okmodel/view";
const notes = table("notes", { id: t.identity(), title: t.text() });
const titled = materializedView("titled", { tables: [notes], comment: "${TEXT}" }, (q) => q.notes.find({ select: ["id", "title"] }));
export default schema({ tables: [notes], views: [titled] });`,
    describe: `select obj_description('public.titled'::regclass, 'pg_class')`,
  },
  {
    kind: "view column",
    source: `import { schema, table, t } from "okmodel/pg";
import { view } from "okmodel/view";
const notes = table("notes", { id: t.identity(), title: t.text() });
const titled = view("notes_v", { tables: [notes], comments: { title: "${TEXT}" } }, (q) => q.notes.find({ select: ["id", "title"] }));
export default schema({ tables: [notes], views: [titled] });`,
    describe: `select col_description('public.notes_v'::regclass, 2)`,
  },
  {
    kind: "function",
    source: `import { fn } from "okmodel/fn";
import { schema, sql, table, t } from "okmodel/pg";
const answer = fn("answer", { returns: t.integer(), language: "sql", body: sql\`select 1\`, comment: "${TEXT}" });
export default schema({ tables: [table("notes", { id: t.identity() })], functions: [answer] });`,
    describe: `select obj_description('public.answer()'::regprocedure, 'pg_proc')`,
  },
  {
    kind: "procedure",
    source: `import { fn } from "okmodel/fn";
import { schema, sql, table, t } from "okmodel/pg";
const touch = fn("touch", { kind: "procedure", arguments: [{ name: "n", type: t.integer() }], language: "sql", body: sql\`select 1\`, comment: "${TEXT}" });
export default schema({ tables: [table("notes", { id: t.identity() })], functions: [touch] });`,
    describe: `select obj_description(p.oid, 'pg_proc') from pg_proc p where p.proname = 'touch'`,
  },
  {
    kind: "trigger",
    source: `import { fn, trigger, triggerType } from "okmodel/fn";
import { schema, sql, table, t } from "okmodel/pg";
const notes = table("notes", { id: t.identity(), updatedAt: t.timestamptz().default(sql\`now()\`) });
const touch = fn("touch_notes", { returns: triggerType, language: "plpgsql", body: sql\`begin new."updatedAt" = now(); return new; end\`, dependsOn: [notes] });
export default schema({ tables: [notes], functions: [touch], triggers: [trigger("notes_touch", { on: notes, timing: "before", events: ["update"], level: "row", calls: touch, comment: "${TEXT}" })] });`,
    describe: `select obj_description(oid, 'pg_trigger') from pg_trigger where tgname = 'notes_touch'`,
  },
  {
    kind: "event trigger",
    source: `import { fn, trigger, eventTriggerType } from "okmodel/fn";
import { schema, sql } from "okmodel/pg";
import { Enabled } from "okmodel/event";
const logIt = fn("log_ddl", { returns: eventTriggerType, language: "plpgsql", body: sql\`begin raise notice '%', tg_tag; end\` });
const logDdl = trigger("log_ddl_end", { kind: "event", event: "ddl_command_end", tags: ["CREATE TABLE"], calls: logIt, enabled: Enabled.always, comment: "${TEXT}" });
export default schema({ tables: [], functions: [logIt], triggers: [logDdl] });`,
    describe: `select obj_description(oid, 'pg_event_trigger') from pg_event_trigger where evtname = 'log_ddl_end'`,
  },
  {
    kind: "enum",
    source: `import { schema, table, t } from "okmodel/pg";
const status = t.enum("note_status", ["open", "done"], "${TEXT}");
export default schema({ tables: [table("notes", { id: t.identity(), status })] });`,
    describe: `select obj_description('note_status'::regtype, 'pg_type')`,
  },
  {
    kind: "domain",
    source: `import { schema, sql, table, t } from "okmodel/pg";
const slug = t.domain("slug", t.text(), sql\`VALUE <> ''\`, "${TEXT}");
export default schema({ tables: [table("notes", { id: t.identity(), slug })] });`,
    describe: `select obj_description('slug'::regtype, 'pg_type')`,
  },
  {
    kind: "composite type",
    source: `import { schema, table, t } from "okmodel/pg";
import { composite } from "okmodel/pg/composite";
const address = composite("address", { city: t.text() }, { comment: "${TEXT}" });
export default schema({ tables: [table("people", { id: t.identity(), home: address })] });`,
    describe: `select obj_description('address'::regtype, 'pg_type')`,
  },
];

for (const item of CASES) {
  postgresTest(
    gate,
    `${/^[aeiou]/.test(item.kind) ? "an" : "a"} ${item.kind} comment is written, checked, pulled, and checked on the pulled project`,
    async () => {
      const { stored, pulled } = await loopAndRead(item.source, item.describe);
      expect(stored).toBe(TEXT);
      expect(pulled).toContain(JSON.stringify(TEXT));
    },
    240_000,
  );
}

postgresTest(
  gate,
  "a changed view column comment is one comment step, and the view and its rows stay",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      const v1 = CASES.find((item) => item.kind === "view column")?.source ?? "";
      await withProject(
        database.url,
        {
          "okmodel.config.ts": `import { defineConfig } from "okmodel/migrate";

export default defineConfig({ schema: "./schema.ts", database: process.env.DATABASE_URL! });
`,
          "schema.ts": v1,
        },
        async (project) => {
          for (const argv of [
            ["generate", "init"],
            ["migrate", "apply"],
          ]) {
            const ran = await project.run(argv);
            expect(ran.status, ran.out).toBe(0);
          }
          await client.unsafe(`insert into notes (title) values ('kept row')`);
          // v2: the same view, a new comment on its column.
          await project.script(`import { readFileSync, writeFileSync } from "node:fs";
writeFileSync("schema.ts", readFileSync("schema.ts", "utf8").replace("${TEXT}", "second comment"));
`);
          const generated = await project.run(["generate"]);
          expect(generated.status, generated.out).toBe(0);
          expect(generated.out).toContain("0002_");
          for (const argv of [["migrate", "apply"], ["check"], ["migrate", "verify"]]) {
            const ran = await project.run(argv);
            expect(ran.status, `${argv.join(" ")}: ${ran.out}`).toBe(0);
          }
        },
      );
      const rows = await client.unsafe(
        `select col_description('public.notes_v'::regclass, 2) as c, (select count(*) from notes_v) as n`,
      );
      expect(rows[0]).toMatchObject({ c: "second comment", n: "1" });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  240_000,
);
