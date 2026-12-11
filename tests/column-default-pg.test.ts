/**
 * Column defaults compare as the server prints them.
 *
 * `-5` on an integer is stored as `'-5'::integer`, and a literal the schema
 * wrote never matched that text. Each case is one default form on its own
 * table: `okm push`, `okm check`, a second `okm push` that finds no changes,
 * then the closed loop (`generate init`, `migrate apply`, `check`, `migrate
 * check`, `pull`, and `check` on the pulled project).
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { closedLoop, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** One default form each: the test title and the column builder. */
const FORMS: readonly (readonly [string, string])[] = [
  ["an integer default of 5", "t.integer().default(5)"],
  ["a negative integer default of -5", "t.integer().default(-5)"],
  ["a negative smallint default of -1", "t.smallint().default(-1)"],
  ["a bigint default of 7", 't.bigint().default("7")'],
  ["a bigint default above int4 of 5000000000", 't.bigint().default("5000000000")'],
  ["a bigint default below int4 of -5000000000", 't.bigint().default("-5000000000")'],
  ["a numeric default of 0", 't.numeric().default("0")'],
  ["a negative numeric(10, 2) default of -1.50", 't.numeric(10, 2).default("-1.50")'],
  ["a real default of 1.5", "t.real().default(1.5)"],
  ["a negative double default of -2.5", "t.double().default(-2.5)"],
  ["a large double default of 1e21", "t.double().default(1e21)"],
  ["a text default of hello", 't.text().default("hello")'],
  ["an empty text default", 't.text().default("")'],
  ["a text default with a single quote", 't.text().default("it\'s")'],
  ["a varchar(10) default", 't.varchar(10).default("x")'],
  ["a char(3) default", 't.char(3).default("ab")'],
  ["a true boolean default", "t.boolean().default(true)"],
  ["a false boolean default", "t.boolean().default(false)"],
  ["a uuid literal default", 't.uuid().default("00000000-0000-0000-0000-000000000000")'],
  ["a gen_random_uuid() defaultSql", "t.uuid().default(sql`gen_random_uuid()`)"],
  ["a bytea default", "t.bytea().default(new Uint8Array([1, 2]))"],
  ["a json object default", "t.json().default({ a: 1 })"],
  ["a jsonb object default", "t.jsonb().default({ a: 1 })"],
  ["a jsonb array default", "t.jsonb().default([1, 2])"],
  ["a timestamptz literal default", 't.timestamptz().default("2024-01-01T10:00:00Z")'],
  ["a timestamptz defaultNow", "t.timestamptz().defaultNow()"],
  ["a timestamp literal default", 't.timestamp().default("2024-01-01T10:00:00")'],
  ["a date default", 't.date().default("2024-01-01")'],
  ["a time default", 't.time().default("10:00:00")'],
  ["a timetz default", 't.timetz().default("10:00:00+00")'],
  ["an interval default of 1h30m", 't.interval().default("1h30m")'],
  ["an empty text array default", "t.text().array().default([])"],
  ["a text array default of a and b", 't.text().array().default(["a", "b"])'],
  ["an integer array default of [1]", "t.integer().array().default([1])"],
  ["an integer array default of [-1]", "t.integer().array().default([-1])"],
  ["a defaultSql of 1 + 1", "t.integer().default(sql`1 + 1`)"],
  ["an inet default", 't.inet().default("10.0.0.1")'],
  ["a point default", "t.point().default({ x: 1, y: 2 })"],
  ["an int4range default", "t.int4range().default([1, 5])"],
  ["an enum default", 't.enum("mood", ["happy", "sad"]).default("happy")'],
];

function source(column: string): string {
  return `import { schema, table, t, sql } from "okmodel/pg";

const d = table("d", { id: t.identity(), v: ${column} });

export default schema({ tables: [d] });
`;
}

for (const [title, column] of FORMS) {
  postgresTest(
    gate,
    `${title} passes push, check, a second push with no changes, migrate verify, and pull`,
    async () => {
      const pushed = await createIsolatedDatabase();
      try {
        await withLoopProject(pushed.url, source(column), async (project) => {
          expect((await project.run("push")).status).toBe(0);
          const check = await project.run("check");
          expect(check.out).not.toContain("OKM1520");
          expect(check.status).toBe(0);
          const again = await project.run("push");
          expect(again.status).toBe(0);
          expect(again.out).toContain("no changes");
        });
      } finally {
        await pushed.close();
      }
      const looped = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(source(column), looped.url);
        if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      } finally {
        await looped.close();
      }
    },
    240_000,
  );
}

function domainSource(fallback: string): string {
  return `import { schema, sql, table, t } from "okmodel/pg";

const d = table("d", {
  id: t.identity(),
  v: t.domain("short", t.text(), sql\`VALUE <> ''\`).default(${JSON.stringify(fallback)}),
});

export default schema({ tables: [d] });
`;
}

postgresTest(
  gate,
  "changing the default of a domain column on a table with rows applies with alter column set default and the loop closes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(domainSource("a"), database.url, {
        evolve: { next: domainSource("b"), seed: [`insert into d (v) values ('x')`] },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(outcome.outputs["evolve generate"]).toBeDefined();
    } finally {
      await database.close();
    }
  },
  240_000,
);
