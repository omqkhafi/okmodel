/**
 * An OKE-shaped search trait on real Postgres, through the real CLI.
 *
 * The trait adds a generated `tsvector`, two hidden shadow columns that only the library writes,
 * and the indexes on them. Version 1 holds rows. Version 2 drops a searchable source column, so
 * the generated column and its index have to go before the column does. The adoption tests
 * start from a database made with raw DDL and declare the same trait.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, withProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const TRAIT = `import { index, sql, t } from "okmodel/pg";
import { trait } from "okmodel/traits";

export const search = (spec: {
  fields: Record<string, number>;
  embed?: Record<string, { dims: number }>;
}) =>
  trait("okeSearch", {
    fields: {
      __oke_tsv: t
        .tsvector()
        .nullable()
        .generated((c) => {
          const letters = [sql\`'D'\`, sql\`'B'\`, sql\`'A'\`];
          const parts = Object.entries(spec.fields).map(
            ([field, weight]) =>
              sql\`setweight(to_tsvector('simple', coalesce(\${c[field]!}, '')), \${letters[weight]!})\`,
          );
          return parts.reduce((left, right) => sql\`\${left} || \${right}\`);
        }),
      __oke_emb_body: t.real().array().nullable().hidden().guarded(),
      __oke_lsh_body: t.bigint().nullable().hidden().guarded(),
    },
    indexes: (c) => [
      index(c.__oke_tsv).using("gin").name("posts___oke_tsv_gin"),
      index(c.__oke_lsh_body).name("posts___oke_lsh_body_btree"),
    ],
    meta: spec,
  });
`;

const V1 = `import { schema, table, t } from "okmodel/pg";
import { search } from "./search.js";

const posts = table(
  "posts",
  { id: t.integer().primaryKey(), title: t.text(), body: t.text() },
  { traits: [search({ fields: { title: 2, body: 1 }, embed: { body: { dims: 384 } } })] },
);

export default schema({ tables: [posts] });
`;

/** Drops `body`, which the search trait reads, so the generated column and its indexes go first. */
const V2 = `import { schema, table, t } from "okmodel/pg";

const posts = table("posts", { id: t.integer().primaryKey(), title: t.text() });

export default schema({ tables: [posts] });
`;

const RAW_DDL = [
  `create table posts (id integer primary key, title text not null, body text not null)`,
  `alter table posts add column __oke_tsv tsvector generated always as (setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(body, '')), 'B')) stored`,
  `alter table posts add column __oke_emb_body real[]`,
  `alter table posts add column __oke_lsh_body bigint`,
  `create index posts___oke_tsv_gin on posts using gin (__oke_tsv)`,
  `create index posts___oke_lsh_body_btree on posts (__oke_lsh_body)`,
];

async function scalar(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return Object.values(rows[0] ?? {})[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "search trait: generate, apply, check, verify, pull, then a v2 that drops a source column",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(V1, database.url, {
        files: { "search.ts": TRAIT },
        evolve: {
          seed: [
            `insert into posts (id, title, body) select g, 'title ' || g, 'body ' || g from generate_series(1, 20) g`,
          ],
          next: V2,
          generate: ["--ack", "OKM1512=retire the body search source"],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(await scalar(database.url, `select count(*) from posts`)).toBe("20");
      expect(
        await scalar(
          database.url,
          `select count(*) from information_schema.columns where table_name = 'posts' and (column_name like '\\_\\_oke\\_%' or column_name = 'body')`,
        ),
      ).toBe("0");
      expect(
        await scalar(database.url, `select count(*) from pg_indexes where tablename = 'posts'`),
      ).toBe("1");
    } finally {
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "search trait: the six-step loop on version 1 pulls the indexes back and checks clean",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(V1, database.url, { files: { "search.ts": TRAIT } });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const pulled = Object.values(outcome.pulled).join("\n");
      expect(pulled).toContain("posts___oke_tsv_gin");
      expect(pulled).toContain("posts___oke_lsh_body_btree");
      expect(pulled).toContain("tsvector");
      expect(
        await scalar(
          database.url,
          `select count(*) from pg_indexes where indexname like 'posts___oke_%'`,
        ),
      ).toBe("2");
      const plan = outcome.outputs["migrate verify"] ?? "";
      expect(plan).not.toContain("OKM1520");
    } finally {
      await database.close();
    }
  },
  120_000,
);

const CONFIG = `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  migrations: "./migrations",
  database: process.env.DATABASE_URL!,
});
`;

const UNDECLARED = `import { schema, table, t } from "okmodel/pg";

export default schema({
  tables: [table("posts", { id: t.integer().primaryKey(), title: t.text(), body: t.text() })],
});
`;

/** A database made with the raw DDL, then `generate init`, `migrate baseline`, and `check`. */
async function adopt(files: Record<string, string>) {
  const database = await createIsolatedDatabase();
  try {
    const sql = openPostgres(database.url);
    try {
      for (const statement of RAW_DDL) await sql.unsafe(statement);
    } finally {
      await sql.end({ timeout: 5 });
    }
    return await withProject(
      database.url,
      { ...files, "okmodel.config.ts": CONFIG },
      async (project) => {
        // The database came from raw DDL, so the first migration is recorded, not run.
        expect((await project.run(["generate", "init"])).status).toBe(0);
        expect((await project.run(["migrate", "baseline"])).status).toBe(0);
        return project.run(["check"]);
      },
    );
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "adoption: raw __oke_* DDL plus the declared trait passes check",
  async () => {
    const declared = await adopt({ "search.ts": TRAIT, "schema.ts": V1 });
    expect(declared.out).not.toContain("OKM1520");
    expect(declared.status).toBe(0);
  },
  120_000,
);

postgresTest(
  gate,
  "adoption: raw __oke_* columns on an app that does not declare the trait are OKM1520",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withProject(
        database.url,
        { "schema.ts": UNDECLARED, "okmodel.config.ts": CONFIG },
        async (project) => {
          expect((await project.run(["generate", "init"])).status).toBe(0);
          expect((await project.run(["migrate", "apply"])).status).toBe(0);
          const sql = openPostgres(database.url);
          try {
            for (const statement of RAW_DDL.slice(1)) await sql.unsafe(statement);
          } finally {
            await sql.end({ timeout: 5 });
          }
          const undeclared = await project.run(["check"]);
          expect(undeclared.out).toContain("OKM1520");
          expect(undeclared.status).not.toBe(0);
        },
      );
    } finally {
      await database.close();
    }
  },
  120_000,
);
