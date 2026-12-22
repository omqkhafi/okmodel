/**
 * Dropping a column a generated column reads, through the real CLI, with rows.
 *
 * The generated column and its index go before the column. On Postgres 17 an expression that no
 * longer reads the column is changed with `SET EXPRESSION`, which has to run before the drop and
 * after the columns it starts to read.
 */

import { expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { migrateProject } from "./migrate-project.js";

const gate = await loadPostgresGate();

type Version = {
  readonly columns: string;
  /** Columns the generated `search` reads. None means the column and its index are gone. */
  readonly reads: readonly string[];
};

const V1: Version = { columns: "title: t.text(), body: t.text(),", reads: ["title", "body"] };

function expression(reads: readonly string[]): string {
  const text = reads.map((name) => `coalesce(\${c.${name}!}, '')`).join(" || ' ' || ");
  return `sql\`to_tsvector('simple', ${text})\``;
}

const plain = ({ columns, reads }: Version): string => {
  const search =
    reads.length === 0
      ? ""
      : `search: t.tsvector().nullable().generated((c) => ${expression(reads)}),`;
  const indexes = reads.length === 0 ? "" : `, { indexes: (c) => [index(c.search).using("gin")] }`;
  return `import { index, schema, sql, t, table } from "okmodel/pg";
const docs = table("docs", { id: t.integer().primaryKey(), ${columns} ${search} }${indexes});
export default schema({ tables: [docs] });
`;
};

const traited = ({ columns, reads }: Version): string => {
  const traits =
    reads.length === 0
      ? ""
      : `, { traits: [trait("search", {
    fields: { search: t.tsvector().nullable().generated((c) => {
      const parts = [${reads.map((name) => `sql\`coalesce(\${c["${name}"]!}, '')\``).join(", ")}];
      return sql\`to_tsvector('simple', \${parts.reduce((a, b) => sql\`\${a} || ' ' || \${b}\`)})\`;
    }) },
    indexes: (c) => [index(c.search).using("gin").name("docs_search_idx")],
  })] }`;
  return `import { index, schema, sql, t, table } from "okmodel/pg";
import { trait } from "okmodel/traits";
const docs = table("docs", { id: t.integer().primaryKey(), ${columns} }${traits});
export default schema({ tables: [docs] });
`;
};

const CASES = [
  {
    name: "the generated column and its index leave with a source column",
    next: { columns: "body: t.text(),", reads: [] },
    steps: ["drop index", 'drop column "search"', 'drop column "title"'],
    search: undefined,
  },
  {
    name: "the generated column stops reading the dropped column",
    next: { columns: "body: t.text(),", reads: ["body"] },
    steps: undefined,
    search: "'two':1",
  },
  {
    name: "the generated column starts reading a new column and stops reading a dropped one",
    next: {
      columns: "body: t.text(), headline: t.text().nullable(),",
      reads: ["headline", "body"],
    },
    steps: undefined,
    search: "'two':1",
  },
] as const;

for (const [kind, program] of [
  ["a plain table", plain],
  ["a trait", traited],
] as const) {
  for (const item of CASES) {
    postgresTest(
      gate,
      `${kind}: ${item.name}`,
      async () => {
        const database = await createIsolatedDatabase();
        const project = migrateProject(database.url);
        try {
          project.schema(program(V1));
          await project.cli("generate", "init");
          await project.cli("migrate", "apply");
          await project.query("insert into docs (id, title, body) values (1, 'one', 'two')");
          project.schema(program(item.next));
          await project.cli("generate", "drop_title", "--ack", "OKM1512=test", "--drop-and-add");
          const directory = join(project.cwd, "migrations");
          const file = readdirSync(directory).find((name) => name.endsWith("drop_title.sql"));
          const text = readFileSync(join(directory, file!), "utf8");
          const at = (needle: string): number => text.indexOf(needle);
          if (item.steps !== undefined) {
            const positions = item.steps.map(at);
            expect(positions).not.toContain(-1);
            expect(positions).toEqual([...positions].sort((a, b) => a - b));
          }
          await project.cli("migrate", "apply");
          const columns = await project.query(
            "select column_name from information_schema.columns where table_name = 'docs' order by 1",
          );
          expect(columns.map((row) => row["column_name"])).not.toContain("title");
          if (item.search !== undefined) {
            const rows = await project.query("select search::text as search from docs");
            expect(rows[0]?.["search"]).toBe(item.search);
          }
          await project.cli("check");
          await project.cli("migrate", "verify");
        } finally {
          project.remove();
          await database.close();
        }
      },
      90_000,
    );
  }
}
