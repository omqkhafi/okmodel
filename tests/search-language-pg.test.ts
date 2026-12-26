/**
 * `searchLanguage()` against a server: the closed loop by `generate` and by `push`, a mapping
 * change with rows in the table, and the declaration removed again.
 */

import { expect, test } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { toTsvector } from "../src/dialects/pg/expr/index.js";
import { index, schema, table, t } from "../src/dialects/pg/index.js";
import { quoteIdent } from "../src/dialects/pg/quote.js";
import { searchLanguage } from "../src/dialects/pg/search-language.js";
import { testing } from "../src/tooling/testing/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Context = {
  readonly project: LoopProject;
  readonly rows: (text: string) => Promise<Record<string, unknown>[]>;
  /** Runs `okm` and requires exit 0. */
  readonly run: (...argv: string[]) => Promise<string>;
};

async function withDatabase(
  source: string,
  config: string | undefined,
  body: (context: Context) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  try {
    await withLoopProject(
      database.url,
      source,
      async (project) => {
        await body({
          project,
          rows: async (text) => [...(await admin.unsafe(text))],
          run: async (...argv) => {
            const ran = await project.run(...argv);
            expect(ran.status, `okm ${argv.join(" ")}\n${ran.out}`).toBe(0);
            return ran.out;
          },
        });
      },
      config,
    );
  } finally {
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

type Stage = {
  /** `mapping` of the configuration, or `undefined` for a schema without one. */
  readonly mapping: string | undefined;
};

/**
 * `pages`: a generated column, an expression index, a column written with `sql`, a check and a
 * materialized view, all reading `arabic_english` while it is declared.
 */
function program(stage: Stage): string {
  if (stage.mapping === undefined) {
    return `import { schema, table, t } from "okmodel/pg";

const pages = table("pages", { id: t.integer().primaryKey(), title: t.text() });

export default schema({ tables: [pages] });
`;
  }
  return `import { index, schema, sql, table, t } from "okmodel/pg";
import { toTsvector } from "okmodel/expr";
import { searchLanguage } from "okmodel/pg/search";
import { materializedView } from "okmodel/view";

export const arabicEnglish = searchLanguage("arabic_english", {
  copy: "arabic",
  mapping: ${stage.mapping},
  comment: "Arabic and English",
});

const pages = table(
  "pages",
  {
    id: t.integer().primaryKey(),
    title: t.text(),
    doc: t.tsvector().generated((c) => toTsvector(arabicEnglish, c.title)),
    written: t.tsvector().generated(() => sql\`to_tsvector('arabic_english', title)\`),
    filled: t.tsvector().nullable(),
  },
  {
    indexes: (c) => [index(c.doc).using("gin"), index(toTsvector(arabicEnglish, c.title)).using("gin")],
    checks: { words: () => sql\`to_tsvector('arabic_english', title) is not null\` },
  },
);

const words = materializedView("words", { tables: [pages] }, (q) =>
  q.sql({
    columns: [
      { name: "id", type: t.integer().nullable() },
      { name: "doc", type: t.tsvector().nullable() },
    ],
    query: sql\`select id, to_tsvector('arabic_english', title) as doc from pages\`,
  }),
);

export default schema({ tables: [pages], views: [words], searchLanguages: [arabicEnglish] });
`;
}

const BEFORE = `{ asciiword: "simple", asciihword: "simple", hword_asciipart: "simple" }`;
const AFTER = `{ asciiword: "english_stem", asciihword: "english_stem", hword_asciipart: "english_stem" }`;

/** How many rows each stored reader finds for `license`. */
async function found(context: Context, namespace: string): Promise<Record<string, unknown>> {
  const query = `plainto_tsquery('${namespace}.arabic_english', 'license')`;
  const at = (name: string): string => `${quoteIdent(namespace)}.${name}`;
  await context.rows(`set enable_seqscan = off`);
  const [row] = await context.rows(`
    select
      (select count(*)::int from ${at("pages")} where doc @@ ${query}) as doc,
      (select count(*)::int from ${at("pages")} where written @@ ${query}) as written,
      (select count(*)::int from ${at("pages")}
        where to_tsvector('${namespace}.arabic_english', title) @@ ${query}) as expression,
      (select count(*)::int from ${at("words")} where doc @@ ${query}) as view`);
  return row ?? {};
}

async function configurations(context: Context): Promise<string[]> {
  const rows = await context.rows(`
    select n.nspname || '.' || c.cfgname as name from pg_ts_config c
    join pg_namespace n on n.oid = c.cfgnamespace where n.nspname <> 'pg_catalog' order by 1`);
  return rows.map((row) => String(row["name"]));
}

const NONE = { doc: 0, written: 0, expression: 0, view: 0 };
const ONE = { doc: 1, written: 1, expression: 1, view: 1 };

for (const namespace of ["public", "app"]) {
  const config = namespace === "public" ? undefined : `namespace: "${namespace}"`;
  const insert = `insert into ${namespace}.pages (id, title) values (1, 'Licenses رخصة')`;
  const populate = `refresh materialized view ${namespace}.words`;
  // The row probe of `generate` reads `public`: elsewhere the check it adds again is acknowledged.
  const stem = namespace === "public" ? [] : ["--ack", "OKM1531=mapping change"];

  const applied = async () => {
    await withDatabase(program({ mapping: BEFORE }), config, async (context) => {
      const { run, rows, project } = context;
      await run("generate", "init");
      await run("migrate", "apply");
      expect(await configurations(context)).toEqual([`${namespace}.arabic_english`]);
      await run("check");
      await run("migrate", "verify");
      await rows(insert);
      await rows(populate);
      expect(await found(context, namespace)).toEqual(NONE);

      project.write(program({ mapping: AFTER }));
      const plan = await run("generate", "stem", ...stem);
      await run("migrate", "apply");
      expect(await found(context, namespace), plan).toEqual(ONE);
      await run("check");
      await run("migrate", "verify");
      expect(await run("generate", "nothing")).toContain("no changes");

      project.write(program({ mapping: undefined }));
      await run("generate", "remove", "--ack", "OKM1518=gone", "--ack", "OKM1512=gone");
      await run("migrate", "apply");
      expect(await configurations(context)).toEqual([]);
      await run("check");
    });
  };
  const title = `generate, apply, check and verify create, change and drop a configuration in ${namespace}`;
  if (namespace === "public") postgresTest(gate, "proof:search.language", applied, 240_000);
  else postgresTest(gate, title, applied, 240_000);

  postgresTest(
    gate,
    `push creates, changes and drops a configuration in ${namespace}`,
    async () => {
      await withDatabase(program({ mapping: BEFORE }), config, async (context) => {
        const { run, rows, project } = context;
        await run("generate", "init");
        await run("push");
        expect(await configurations(context)).toEqual([`${namespace}.arabic_english`]);
        await run("check");
        expect(await run("push")).toContain("no changes");
        await rows(insert);
        await rows(populate);
        expect(await found(context, namespace)).toEqual(NONE);

        project.write(program({ mapping: AFTER }));
        await run("generate", "stem", ...stem);
        expect(await run("push", "--allow-data-loss")).toContain("whether pages.filled was built");
        expect(await found(context, namespace)).toEqual(ONE);
        await run("check");

        project.write(program({ mapping: undefined }));
        await run("push", "--allow-data-loss");
        expect(await configurations(context)).toEqual([]);
        await run("generate", "remove", "--ack", "OKM1518=gone", "--ack", "OKM1512=gone");
        await run("check");
      });
    },
    240_000,
  );
}

/**
 * `oke_ar_en` named with its schema in a stored generated column, an expression index, a check,
 * a view and a policy, beside a text default that holds the same characters.
 */
function namedWithSchema(namespace: string, mapping: string): string {
  const name = `${namespace}.oke_ar_en`;
  return `import { index, schema, sql, table, t } from "okmodel/pg";
import { fn } from "okmodel/fn";
import { searchLanguage } from "okmodel/pg/search";
import { view } from "okmodel/view";

export const language = searchLanguage("oke_ar_en", { copy: "arabic", mapping: ${mapping} });

const pages = table(
  "pages",
  {
    id: t.identity(),
    title: t.text(),
    kept: t.text().default("public.oke_ar_en"),
    doc: t.tsvector().generated((c) => sql\`setweight(to_tsvector('${name}'::regconfig, coalesce(\${c.title}, '')), 'A')\`),
  },
  {
    indexes: (c) => [
      index(c.doc).using("gin"),
      index(sql\`to_tsvector('${name}'::regconfig, \${c.title})\`).using("gin"),
    ],
    checks: { words: () => sql\`to_tsvector('${name}', title) is not null\` },
    policies: () => ({
      seen: { for: "select", to: ["public"], using: sql\`to_tsvector('${name}', title) is not null\` },
    }),
  },
);

const words = view("words", { tables: [pages] }, (q) =>
  q.sql({
    columns: [
      { name: "id", type: t.bigint().nullable() },
      { name: "doc", type: t.tsvector().nullable() },
    ],
    query: sql\`select id, to_tsvector('${name}', title) as doc from pages\`,
  }),
);

const stem = fn("stem", {
  returns: t.tsvector(),
  language: "sql",
  volatility: "stable",
  body: sql\`select to_tsvector('"${namespace}"."oke_ar_en"'::regconfig, 'licenses') || to_tsvector('${name}', 'terms')\`,
});

export default schema({ tables: [pages], functions: [stem], views: [words], searchLanguages: [language] });
`;
}

for (const namespace of ["public", "app"]) {
  const config = namespace === "public" ? undefined : `namespace: "${namespace}"`;
  postgresTest(
    gate,
    `verify replays a configuration named with its schema in ${namespace}`,
    async () => {
      await withDatabase(namedWithSchema(namespace, BEFORE), config, async (context) => {
        const { run, rows, project } = context;
        const kept = async (): Promise<unknown> => {
          await rows(`insert into ${namespace}.pages (title) values ('Licenses')`);
          const [row] = await rows(`select kept from ${namespace}.pages limit 1`);
          await rows(`delete from ${namespace}.pages`);
          return row?.["kept"];
        };
        await run("generate", "init");
        await run("migrate", "verify");
        await run("migrate", "apply");
        await run("check");
        await run("migrate", "verify");
        expect(await run("push", "--dry-run")).toContain("no changes");
        expect(await kept()).toBe("public.oke_ar_en");

        project.write(namedWithSchema(namespace, AFTER));
        // The row probe of `generate` reads `public`: elsewhere the check is acknowledged.
        await run(
          "generate",
          "stem",
          ...(namespace === "public" ? [] : ["--ack", "OKM1531=mapping change"]),
        );
        await run("migrate", "apply");
        await run("check");
        await run("migrate", "verify");
        expect(await kept()).toBe("public.oke_ar_en");
      });
    },
    240_000,
  );
}

/** Text that equals a configuration's name, in a default and a partial index predicate. */
function plainText(mapping: string | undefined): string {
  const declared =
    mapping === undefined
      ? ""
      : `export const arabicEnglish = searchLanguage("arabic_english", { copy: "arabic", mapping: ${mapping} });`;
  return `import { index, schema, sql, table, t } from "okmodel/pg";
import { searchLanguage } from "okmodel/pg/search";

${declared}

const pages = table(
  "pages",
  {
    id: t.integer().primaryKey(),
    title: t.text().default("arabic_english"),
    spoken: t.text().default("french"),
    qualified: t.text().default("public.arabic_english"),
  },
  { indexes: (c) => [index(c.id).where(sql\`title = 'arabic_english'\`)] },
);

export default schema({ tables: [pages]${mapping === undefined ? "" : ", searchLanguages: [arabicEnglish]"} });
`;
}

postgresTest(
  gate,
  "plain text that equals the name neither rebuilds an index nor blocks the drop",
  async () => {
    await withDatabase(plainText(BEFORE), undefined, async (context) => {
      const { run, rows, project } = context;
      const index = async (): Promise<unknown> =>
        (
          await rows(
            `select c.oid::int as oid, pg_get_indexdef(c.oid) as def from pg_class c
             join pg_index i on i.indexrelid = c.oid
             where i.indrelid = 'public.pages'::regclass and i.indpred is not null`,
          )
        )[0];
      const defaults = async (): Promise<unknown> => {
        await rows("insert into pages (id) values (1)");
        const row = (await rows("select title, spoken, qualified from pages"))[0];
        await rows("delete from pages");
        return row;
      };
      const written = {
        title: "arabic_english",
        spoken: "french",
        qualified: "public.arabic_english",
      };
      await run("generate", "init");
      await run("migrate", "apply");
      expect(await defaults()).toEqual(written);
      await run("check");
      const built = await index();

      project.write(plainText(AFTER));
      const change = await run("generate", "stem");
      expect(change).not.toContain("index");
      await run("migrate", "apply");
      expect(await index()).toEqual(built);
      await run("check");

      project.write(plainText(undefined));
      await run("generate", "remove");
      await run("migrate", "apply");
      expect(await configurations(context)).toEqual([]);
      expect(await defaults()).toEqual(written);
      expect(await index()).toEqual(built);
      await run("check");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "proof:comment.searchLanguage",
  async () => {
    await withDatabase(program({ mapping: AFTER }), undefined, async (context) => {
      const { run, rows } = context;
      await run("generate", "init");
      await run("migrate", "apply");
      const found = await rows(
        `select obj_description(oid, 'pg_ts_config') as comment
         from pg_ts_config where cfgname = 'arabic_english'`,
      );
      expect(found).toEqual([{ comment: "Arabic and English" }]);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a configuration made by hand is left alone by push and check",
  async () => {
    await withDatabase(program({ mapping: undefined }), undefined, async (context) => {
      const { run, rows } = context;
      await run("generate", "init");
      await run("migrate", "apply");
      await rows(`create text search configuration public.by_hand (copy = pg_catalog.english)`);
      expect(await run("push")).toContain("no changes");
      const checked = await run("check");
      expect(checked).toContain("by_hand");
      expect(await configurations(context)).toEqual(["public.by_hand"]);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a mapping reads a dictionary of unaccent in the extensions schema",
  async () => {
    const source = (name: string): string => `import { schema, table, t, index } from "okmodel/pg";
import { toTsvector } from "okmodel/expr";
import { unaccent } from "okmodel/pg/unaccent";
import { searchLanguage } from "okmodel/pg/search";

const folded = searchLanguage("folded", {
  copy: "french",
  mapping: { hword: ["${name}", "french_stem"], word: ["${name}", "french_stem"], hword_part: ["${name}", "french_stem"] },
});

const pages = table(
  "pages",
  { id: t.integer().primaryKey(), title: t.text(), doc: t.tsvector().generated((c) => toTsvector(folded, c.title)) },
  { indexes: (c) => [index(c.doc).using("gin")] },
);

export default schema({ tables: [pages], extensions: [unaccent({ namespace: "extensions" })], searchLanguages: [folded] });
`;
    for (const name of ["unaccent", "extensions.unaccent"]) {
      await withDatabase(source(name), undefined, async (context) => {
        const { run, rows } = context;
        await rows("create schema extensions");
        await run("generate", "init");
        await run("migrate", "apply");
        await run("check");
        await run("migrate", "verify");
        await rows(`insert into pages (id, title) values (1, 'Hôtels')`);
        const [row] = await rows(
          `select count(*)::int as n from pages where doc @@ plainto_tsquery('folded', 'hotel')`,
        );
        expect(row?.["n"]).toBe(1);
        expect(await run("push")).toContain("no changes");
      });
    }
  },
  240_000,
);

postgresTest(
  gate,
  "push creates a configuration with a migration role that has no CREATE on the database",
  async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const migration = `search_mig_${suffix}`;
    const app = `search_app_${suffix}`;
    const config = `roles: { migration: { name: "${migration}" }, app: { name: "${app}" } }`;
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      await admin.unsafe(`create role ${migration} nologin`);
      await admin.unsafe(`create role ${app} nologin`);
      await admin.unsafe(`alter schema public owner to ${migration}`);
      await withLoopProject(
        database.url,
        program({ mapping: AFTER }),
        async (project) => {
          for (const argv of [["generate", "init"], ["push"], ["check"], ["push"]]) {
            const ran = await project.run(...argv);
            expect(ran.status, `okm ${argv.join(" ")}\n${ran.out}`).toBe(0);
          }
        },
        config,
      );
      const rows = await admin.unsafe<{ owner: string }[]>(
        `select pg_get_userbyid(cfgowner) as owner from pg_ts_config where cfgname = 'arabic_english'`,
      );
      expect([...rows]).toEqual([{ owner: migration }]);
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
      const cluster = openPostgres();
      try {
        await cluster.unsafe(`drop role if exists ${app}`);
        await cluster.unsafe(`drop role if exists ${migration}`);
      } finally {
        await cluster.end({ timeout: 5 });
      }
    }
  },
  180_000,
);

const language = searchLanguage("driver_english", {
  copy: "arabic",
  mapping: { asciiword: "english_stem" },
});
const articles = table(
  "articles",
  {
    id: t.integer().primaryKey(),
    title: t.text(),
    doc: t.tsvector().generated((c) => toTsvector(language, c.title)),
  },
  { indexes: (c) => [index(c.doc).using("gin")] },
);
const driverApp = schema({ tables: [articles], searchLanguages: [language] });

/** `testing()` creates the configuration, and a search names it by the value. */
async function searches(pool: DriverPool | Promise<DriverPool>): Promise<void> {
  const harness = await testing(pool, { schema: driverApp });
  try {
    await harness.db.articles.insert({ id: 1, title: "Licenses رخصة" });
    for (const match of ["any-word", "natural"] as const) {
      const rows = await harness.db.articles.find({
        search: { for: "license", match, language },
        limit: 5,
      });
      expect(rows.map((row) => row.id)).toEqual([1]);
    }
  } finally {
    await harness.close();
  }
}

test("testing() on PGlite creates the configuration and searches with the value", async () => {
  await searches(openPglite());
}, 60_000);

const drivers = { postgresjs: openPostgresJs, pg: openPg, bun: openBun };

for (const [driver, open] of Object.entries(drivers)) {
  postgresTest(
    gate,
    `${driver} searches with a searchLanguage() value`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        await searches(open({ url: database.url, max: 1 }));
      } finally {
        await database.close();
      }
    },
    60_000,
  );
}
