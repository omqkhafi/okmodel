/**
 * The scratch schema that seals views.
 *
 * A custom range type and any view used to leave `okm_view_seal` behind and
 * break every planner command. Each case runs the real CLI on a real server.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

function source(range: "custom" | "built-in" | "none", withView: boolean, extra = ""): string {
  const column =
    range === "custom" ? "during: span," : range === "built-in" ? "during: t.int4range()," : "";
  return `import { schema, table, t } from "okmodel/pg";
import { rangeType } from "okmodel/pg/range";
import { view } from "okmodel/view";

const span = rangeType("span", { subtype: t.integer() });

const marks = table("marks", { id: t.identity(), ${column} title: t.text()${extra} });
${
  withView
    ? `const allMarks = view("all_marks", { tables: [marks] }, (q) =>
  q.marks.find({ select: ["id", "title"] }),
);`
    : ""
}

export default schema({ tables: [marks]${withView ? ", views: [allMarks]" : ""} });
`;
}

async function scratchSchemas(url: string): Promise<string[]> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe<{ nspname: string }[]>(
      `select nspname from pg_namespace where nspname = 'okm_view_seal'`,
    );
    return rows.map((row) => row.nspname);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "a custom range type with a view closes the evolution loop and leaves no scratch schema",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source("custom", true), database.url, {
        evolve: {
          next: source("custom", true, `, note: t.text().nullable()`),
          seed: [`insert into marks (during, title) values ('[1,5)'::span, 'a')`],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(await scratchSchemas(database.url)).toEqual([]);
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a custom range type without a view closes the evolution loop",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source("custom", false), database.url, {
        evolve: {
          next: source("custom", false, `, note: t.text().nullable()`),
          seed: [`insert into marks (during, title) values ('[1,5)'::span, 'a')`],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a built-in range type with a view closes the evolution loop and leaves no scratch schema",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source("built-in", true), database.url, {
        evolve: {
          next: source("built-in", true, `, note: t.text().nullable()`),
          seed: [`insert into marks (during, title) values ('[1,5)', 'a')`],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(await scratchSchemas(database.url)).toEqual([]);
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "okm push, check and migrate verify with a custom range type and a view leave no scratch schema",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, source("custom", true), async (project) => {
        expect((await project.run("push")).status).toBe(0);
        expect((await project.run("check")).status).toBe(0);
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "verify")).status).toBe(0);
        expect((await project.run("generate")).out).toContain("no changes");
      });
      expect(await scratchSchemas(database.url)).toEqual([]);
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a string function body that calls a function by name does not fail the view scratch",
  async () => {
    const database = await createIsolatedDatabase();
    // `aa` is created first, and the scratch needs only its signature to print the view.
    const body = (name: string, text: string): string =>
      `const ${name} = fn("${name}", { returns: t.integer(), language: "sql", volatility: "stable", body: sql\`${text}\` });`;
    const schema = `import { schema, sql, table, t } from "okmodel/pg";
import { fn } from "okmodel/fn";
import { view } from "okmodel/view";

${body("aa", " select public.ff() ")}
${body("ff", " select 7 ")}
const marks = table("marks", { id: t.identity() });
const allMarks = view("all_marks", { tables: [marks] }, (q) => q.marks.find({ select: ["id"] }));

export default schema({ tables: [marks], functions: [aa, ff], views: [allMarks] });
`;
    const sql = openPostgres(database.url);
    try {
      await withLoopProject(database.url, schema, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        await sql.unsafe(
          `create function ff() returns int language sql stable as $$ select 7 $$;
           create function aa() returns int language sql stable as $$ select public.ff() $$;
           create table marks (
             id bigint generated always as identity constraint marks_pkey primary key
           );
           create view all_marks as select id from marks`,
        );
        const pushed = await project.run("push");
        expect(pushed.out).not.toContain("does not exist");
        expect(pushed.status).toBe(0);
      });
      expect(await scratchSchemas(database.url)).toEqual([]);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "a scratch schema that okm left behind is removed on the next run",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, source("custom", true), async (project) => {
        expect((await project.run("push")).status).toBe(0);
        // The state a failed run leaves: the schema, a table copy, the marker comment.
        await seedRows(database.url, [
          `create schema okm_view_seal`,
          `create table okm_view_seal.marks (id bigint, title text)`,
          `comment on schema okm_view_seal is 'okm: scratch schema for sealing views. okm removes it.'`,
        ]);
        expect((await project.run("check")).status).toBe(0);
      });
      expect(await scratchSchemas(database.url)).toEqual([]);
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a schema named okm_view_seal that okm did not create is refused and left alone",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, source("custom", true), async (project) => {
        expect((await project.run("push")).status).toBe(0);
        await seedRows(database.url, [
          `create schema okm_view_seal`,
          `create table okm_view_seal.theirs (id int)`,
        ]);
        const ran = await project.run("check");
        expect(ran.status).not.toBe(0);
        expect(ran.out).toContain("okm_view_seal");
      });
      const sql = openPostgres(database.url);
      try {
        const rows = await sql.unsafe(`select 1 from okm_view_seal.theirs`);
        expect(rows.length).toBe(0);
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  240_000,
);
