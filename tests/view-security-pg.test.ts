/**
 * View security on a real Postgres: the four combinations of `security` and `barrier`.
 *
 * PostgreSQL has two independent view options. `security_invoker` runs the view with the caller's
 * rights. `security_barrier` runs the view's own conditions before the caller's. A view created with
 * no options is neither. Each variant is the closed loop with a baseline on the pulled project, and
 * the twelve ordered changes between the variants are the evolution loop with rows in the table.
 */

import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { handbookFences } from "../site/lib/handbook-fences.js";
import { introspectSchema } from "../src/dialects/pg/introspect.js";
import { closedLoop, withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Variant = {
  readonly name: string;
  /** Options of `view()` after `tables`. */
  readonly options: string;
  /** `pg_class.reloptions`, sorted. */
  readonly reloptions: readonly string[];
  /** What the pulled schema writes for the view. */
  readonly pulled: readonly string[];
};

const VARIANTS: readonly Variant[] = [
  {
    name: "invoker",
    options: "",
    reloptions: ["security_invoker=true"],
    pulled: [],
  },
  {
    name: "invoker with barrier",
    options: ", barrier: true",
    reloptions: ["security_barrier=true", "security_invoker=true"],
    pulled: ["barrier: true"],
  },
  {
    name: "definer with barrier",
    options: `, security: { definer: "hides the salary column" }`,
    reloptions: ["security_barrier=true"],
    pulled: [`security: { definer: "pulled from a security definer view" }`],
  },
  {
    name: "definer without barrier",
    options: `, security: { definer: "hides the salary column" }, barrier: false`,
    reloptions: [],
    pulled: [`security: { definer: "created without security options" }`, "barrier: false"],
  },
];

function program(variant: Variant): string {
  return `import { schema, table, t } from "okmodel/pg";
import { view } from "okmodel/view";

const notes = table("notes", { id: t.identity(), title: t.text() });

const titles = view("note_titles", { tables: [notes]${variant.options} }, (q) =>
  q.notes.find({ select: ["id", "title"] }),
);

export default schema({ tables: [notes], views: [titles] });
`;
}

/** `pg_class.reloptions` of the view, sorted. */
async function reloptions(url: string): Promise<readonly string[]> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe<{ options: string | null }[]>(
      `select array_to_string(reloptions, ',') as options from pg_class where relname = 'note_titles'`,
    );
    const options = rows[0]?.options;
    return options === null || options === undefined || options === ""
      ? []
      : options.split(",").sort();
  } finally {
    await sql.end({ timeout: 5 });
  }
}

for (const variant of VARIANTS) {
  postgresTest(
    gate,
    `view security ${variant.name}: the closed loop and a baseline on the pulled project`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(program(variant), database.url, { baseline: true });
        if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
        expect(await reloptions(database.url)).toEqual(variant.reloptions);
        const schemaText = outcome.pulled["schema.ts"] ?? "";
        for (const text of variant.pulled) expect(schemaText).toContain(text);
        if (variant.pulled.length === 0) {
          expect(schemaText).not.toContain("security:");
          expect(schemaText).not.toContain("barrier:");
        }
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}

postgresTest(
  gate,
  "a view created by hand with no options is pulled as definer without barrier and baselines clean",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(`
        create table notes (id bigint generated always as identity primary key, title text);
        create view note_titles as select id, title from notes;
      `);
      await withPulledProject(database.url, async (project) => {
        expect(project.pull.status, project.pull.out).toBe(0);
        const schemaText = project.pull.files["schema.ts"] ?? "";
        expect(schemaText).toContain(`security: { definer: "created without security options" }`);
        expect(schemaText).toContain("barrier: false");
        const check = await project.run(["check"]);
        expect(check.status, check.out).toBe(0);
        const init = await project.run(["generate", "init"]);
        expect(init.status, init.out).toBe(0);
        const baseline = await project.run(["migrate", "baseline"]);
        expect(baseline.status, baseline.out).toBe(0);
      });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "introspection returns neither flag for a view created with no options",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(`
        create table notes (id bigint primary key, title text);
        create view plain as select id, title from notes;
        create view invoker with (security_invoker = true) as select id, title from notes;
        create view barrier with (security_barrier = true) as select id, title from notes;
      `);
      const live = await introspectSchema(
        {
          async query(text, params) {
            const rows = await client.unsafe(text, params === undefined ? undefined : [...params]);
            return rows.map((row) => Object.fromEntries(Object.entries(row)));
          },
        },
        "public",
        "public",
      );
      const flags = Object.fromEntries(
        live.objects.flatMap((object) =>
          object.kind === "view"
            ? [
                [
                  object.identity.name,
                  {
                    invoker: object.definition.securityInvoker === true,
                    barrier: object.definition.securityBarrier === true,
                  },
                ],
              ]
            : [],
        ),
      );
      expect(flags).toEqual({
        plain: { invoker: false, barrier: false },
        invoker: { invoker: true, barrier: false },
        barrier: { invoker: false, barrier: true },
      });
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "the four views the security page declares on one table run the closed loop with a baseline",
  async () => {
    const page = readFileSync(
      join(import.meta.dir, "../site/content/docs/schema/views.mdx"),
      "utf8",
    );
    const fence = handbookFences(page).find((candidate) => candidate.title === "security.ts");
    if (fence === undefined) throw new Error("views.mdx has no security.ts fence");
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(fence.body, database.url, { baseline: true });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const sql = openPostgres(database.url);
      try {
        const rows = await sql.unsafe<{ name: string; options: string | null }[]>(
          `select relname as name, array_to_string(reloptions, ',') as options
             from pg_class where relkind = 'v' and relname like 'people_%' order by relname`,
        );
        expect(rows.map((row) => [row.name, row.options ?? ""])).toEqual([
          ["people_definer_barrier", "security_barrier=true"],
          ["people_invoker", "security_invoker=true"],
          ["people_invoker_barrier", "security_invoker=true,security_barrier=true"],
          ["people_plain", ""],
        ]);
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  240_000,
);

const PAIRS = VARIANTS.flatMap((from) =>
  VARIANTS.filter((to) => to !== from).map((to) => [from, to] as const),
);

for (const [from, to] of PAIRS) {
  postgresTest(
    gate,
    `view security change from ${from.name} to ${to.name} replaces the view, keeps the rows, and checks clean`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(program(from), database.url, {
          baseline: true,
          evolve: {
            seed: [`insert into notes (title) values ('a'), ('b')`],
            next: program(to),
            between: [["migrate", "plan"]],
          },
        });
        if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
        const planned = outcome.outputs["between migrate plan"] ?? "";
        expect(planned).toContain("create or replace view");
        expect(await reloptions(database.url)).toEqual(to.reloptions);
        const sql = openPostgres(database.url);
        try {
          const rows = await sql.unsafe<{ n: string }[]>(
            `select count(*)::text as n from note_titles`,
          );
          expect(rows[0]?.n).toBe("2");
        } finally {
          await sql.end({ timeout: 5 });
        }
      } finally {
        await database.close();
      }
    },
    300_000,
  );
}
