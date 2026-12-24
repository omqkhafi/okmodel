/**
 * `parallel` on a function, from `fn()` to the database and back: generate, apply, check, verify,
 * introspect, and pull. A live marking the schema does not state is information, not drift.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const PROGRAM = `import { schema, sql, t } from "okmodel/pg";
import { fn } from "okmodel/fn";

const double = fn("double_it", {
  arguments: [{ name: "n", type: t.integer() }],
  returns: t.integer(),
  language: "sql",
  volatility: "immutable",
  parallel: "safe",
  body: sql\`select n * 2\`,
});
const half = fn("half_it", {
  arguments: [{ name: "n", type: t.integer() }],
  returns: t.integer(),
  language: "sql",
  parallel: "restricted",
  body: sql\`select n / 2\`,
});
const plain = fn("same_it", {
  arguments: [{ name: "n", type: t.integer() }],
  returns: t.integer(),
  language: "sql",
  body: sql\`select n\`,
});

export default schema({ tables: [], functions: [double, half, plain] });
`;

postgresTest(
  gate,
  "parallel survives generate, apply, verify, and pull, and an unstated one is information",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const marks = async (): Promise<Record<string, string>> =>
      Object.fromEntries(
        (
          await admin.unsafe(
            "select proname, proparallel from pg_proc where pronamespace = 'public'::regnamespace and proname like '%\\_it'",
          )
        ).map((row) => [String(row.proname), String(row.proparallel)]),
      );
    try {
      await withLoopProject(database.url, PROGRAM, async (project) => {
        const okm = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          expect(ran.status, ran.out).toBe(0);
          return ran.out;
        };
        await okm("generate", "init");
        await okm("migrate", "apply");
        expect(await marks()).toEqual({ double_it: "s", half_it: "r", same_it: "u" });
        expect(await okm("check")).not.toContain("OKM2107");
        await okm("migrate", "verify");

        await admin.unsafe("alter function same_it(integer) parallel safe");
        expect(await okm("check")).toContain("OKM2107 function same_it is parallel safe");

        // A stated marking that the database does not have is drift.
        await admin.unsafe("alter function double_it(integer) parallel unsafe");
        const drifted = await project.run("check");
        expect(drifted.status).not.toBe(0);
        expect(drifted.out).toContain("parallel safe");
        await admin.unsafe("alter function double_it(integer) parallel safe");

        await withPulledProject(database.url, async ({ pull }) => {
          expect(pull.status, pull.out).toBe(0);
          const source = Object.values(pull.files).join("\n");
          const written = (name: string): string =>
            source.slice(source.indexOf(`fn("${name}"`)).split("\n});")[0] as string;
          expect(written("double_it")).toContain('parallel: "safe"');
          expect(written("half_it")).toContain('parallel: "restricted"');
          expect(written("same_it")).toContain('parallel: "safe"');
          expect(source).not.toContain("unverified");
        });
      });
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  300_000,
);
