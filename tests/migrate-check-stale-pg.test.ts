/**
 * `okm migrate verify` calls a head stale only when `okm generate` would write a migration.
 *
 * `REQUIRE_DOCKER=1 bun test tests/migrate-check-stale-pg.test.ts`
 */

import { expect } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";
import { runOkm } from "./okm-run.js";

const gate = await loadPostgresGate();

type Shape = {
  /** The configuration as the generated column names it. */
  readonly named?: string;
  readonly column?: string;
  /** The argument type of a function. PostgreSQL stores no modifier of it. */
  readonly taken?: string;
};

function program(shape: Shape = {}): string {
  const { named = "oke_ar_en", column = "", taken = "t.varchar(20)" } = shape;
  return `import { index, schema, sql, table, t } from "okmodel/pg";
import { fn } from "okmodel/fn";
import { searchLanguage } from "okmodel/pg/search";

export const language = searchLanguage("oke_ar_en", { copy: "arabic" });

const pages = table(
  "pages",
  {
    id: t.integer().primaryKey(),
    title: t.text(),
    ${column}
    doc: t.tsvector().generated((c) => sql\`to_tsvector('${named}'::regconfig, coalesce(\${c.title}, ''))\`),
  },
  {
    indexes: (c) => [index(c.doc).using("gin")],
  },
);

const size = fn("size", {
  arguments: [{ name: "x", type: ${taken} }],
  returns: t.integer(),
  language: "sql",
  body: sql\`select length(x)\`,
});

export default schema({ tables: [pages], functions: [size], searchLanguages: [language] });
`;
}

async function must(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}: ${ran.out}`);
  return ran.out;
}

function files(project: LoopProject): readonly string[] {
  return readdirSync(join(project.dir, "migrations")).filter((file) => file.endsWith(".sql"));
}

/** A project whose one migration is applied. */
async function applied(body: (project: LoopProject) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(database.url, program(), async (project) => {
      await must(project, "generate", "init");
      await must(project, "migrate", "apply");
      await body(project);
    });
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "a configuration named with its schema is no change to generate, check, or verify",
  async () => {
    await applied(async (project) => {
      project.write(program({ named: "public.oke_ar_en" }));
      expect(await must(project, "generate", "again")).toContain("no changes");
      expect(files(project)).toHaveLength(1);
      await must(project, "check");
      await must(project, "migrate", "verify");

      // A throwaway database holds none of it, and verify still has a server to compare on.
      const empty = await createIsolatedDatabase();
      try {
        const env = { ...process.env, DATABASE_URL: empty.url };
        const ran = await runOkm(project.dir, ["migrate", "verify"], env);
        expect(ran.status, ran.out).toBe(0);
      } finally {
        await empty.close();
      }
    });
  },
  120_000,
);

/** Each is a file `generate` writes, so verify asks for it. */
const REAL: Readonly<Record<string, Shape>> = {
  "another configuration in the call": { named: "simple" },
  "an added column": { column: "note: t.text().nullable()," },
  "an argument modifier, which only the stored catalog holds": { taken: "t.varchar(30)" },
};

for (const [name, shape] of Object.entries(REAL)) {
  postgresTest(
    gate,
    `verify is stale for ${name}`,
    async () => {
      await applied(async (project) => {
        project.write(program(shape));
        const verified = await project.run("migrate", "verify");
        expect(verified.status).not.toBe(0);
        expect(verified.out).toContain("OKM1549");

        let generated = await project.run("generate", "change");
        const codes = new Set(
          [...generated.out.matchAll(/--ack (OKM\d+)=/g)].map((hit) => hit[1]!),
        );
        if (generated.status !== 0) {
          const acks = [...codes].flatMap((code) => ["--ack", `${code}=reviewed`]);
          generated = await project.run("generate", "change", ...acks);
        }
        expect(generated.status, generated.out).toBe(0);
        expect(files(project)).toHaveLength(2);
        await must(project, "migrate", "verify");
      });
    },
    120_000,
  );
}
