/**
 * `okm migrate verify` replays into scratch schemas, so a stored text that names its schema
 * in quotes is replayed with the scratch name. Every such text is read back with the
 * declared one.
 */

import { expect } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { cliProject, source } from "./cli-project.js";

const gate = await loadPostgresGate();

const BODIES: Readonly<Record<string, string>> = {
  here: 'perform 1 from "public"."notes";',
  there: 'perform 1 from "oke"."notes";',
  both: 'perform 1 from "public"."notes"; perform 1 from "oke"."notes";',
};

function functions(): string {
  const out: string[] = [];
  for (const namespace of ["public", "oke"]) {
    for (const [name, body] of Object.entries(BODIES)) {
      out.push(
        `fn("${namespace}_${name}", { namespace: "${namespace}", returns: triggerType, language: "plpgsql", dependsOn: [notes], body: sql\`begin ${body} return new; end\` })`,
      );
    }
    out.push(
      `fn("${namespace}_run", { kind: "procedure", namespace: "${namespace}", language: "plpgsql", dependsOn: [notes, runs], body: sql\`begin perform 1 from "public"."notes"; perform 1 from "oke"."runs"; end\` })`,
    );
  }
  out.push(
    `fn("stored", { returns: t.integer(), language: "sql", volatility: "stable", dependsOn: [runs], body: sql\`select count(*)::integer from "oke"."runs"\` })`,
  );
  return out.join(",\n    ");
}

/** Functions, a view, a policy, checks, a default, and a trigger condition that name a schema in quotes. */
const SCHEMA = `import { check, schema, sql, t, table } from ${source("dialects/pg/index.ts")};
import { fn, trigger, triggerType } from ${source("dialects/pg/fn/index.ts")};
import ${source("dialects/pg/policy.ts")};
import { view } from ${source("dialects/pg/view/index.ts")};
import { sequence } from ${source("dialects/pg/seq/index.ts")};

const double = fn("double", { namespace: "oke", arguments: [{ name: "n", type: t.integer() }], returns: t.integer(), language: "sql", volatility: "immutable", body: sql\`select n * 2\` });
const notes = table("notes", { id: t.identity(), title: t.text() });
const runs = table("runs", {
  id: t.identity(),
  total: t.integer(),
  ticket: t.bigint().default(sql\`nextval('"public"."tickets"'::regclass)\`),
}, {
  namespace: "oke",
  checks: { positive: (c) => sql\`\${c.total} > 0\` },
  policies: () => ({ seen: { for: "select", to: ["public"], using: sql\`exists (select 1 from "public"."notes" where "notes"."id" > 0)\` } }),
});
const guard = fn("guard", { namespace: "oke", returns: triggerType, language: "plpgsql", dependsOn: [notes], body: sql\`begin return new; end\` });

export default schema({
  tables: [notes, runs],
  sequences: [sequence("tickets")],
  functions: [
    double,
    guard,
    ${functions()},
  ],
  triggers: [
    trigger("runs_guard", { on: runs, timing: "before", events: ["update"], level: "row", calls: guard, when: sql\`"oke"."double"(NEW."total") > 0\` }),
  ],
  views: [
    view("totals", { tables: [runs] }, (q) => q.sql({ columns: [{ name: "n", type: t.integer() }], query: sql\`select "oke"."double"("total") as n from "oke"."runs"\` })),
  ],
});
`;

postgresTest(
  gate,
  "verify passes over texts that name their schema in quotes, and fails on an edited body",
  async () => {
    const database = await createIsolatedDatabase();
    const project = cliProject(database.url, SCHEMA);
    try {
      await project.ok("generate", "init");
      await project.ok("migrate", "apply");
      await project.ok("check");
      await project.ok("migrate", "verify");

      const directory = join(project.dir, "migrations");
      const file = join(
        directory,
        readdirSync(directory).find((name) => name.endsWith(".sql"))!,
      );
      const text = readFileSync(file, "utf8");
      const edited = text.replace('perform 1 from "oke"."notes";', 'perform 2 from "oke"."notes";');
      expect(edited).not.toBe(text);
      writeFileSync(file, edited);
      expect(await project.fails("migrate", "verify")).toContain("OKM1547");
    } finally {
      project.remove();
      await database.close();
    }
  },
  240_000,
);
