/**
 * A scoped `sequence()` counter is generated: nothing writes it but the database.
 *
 * An explicit `number = 2` was accepted, the next automatic insert got 1, and the one after
 * failed `Unique violation on docs (team, number)`. An update of the number was not refused
 * either. Both are OKM1120 now, like an always-identity column. `okm push` of a schema whose
 * only feature is a scoped counter also needed `--allow-protected` (OKM1850, "grants or
 * revokes PUBLIC") for a REVOKE on a table the same migration creates.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { seedRows, withProject, type Project } from "./closed-loop.js";

const gate = await loadPostgresGate();

const SCHEMA = `import { schema, table, t } from "okmodel/pg";
import { sequence } from "okmodel/seq";

const docNo = sequence("doc_no", { start: 1 });
export const docs = table("docs", {
  id: t.identity(),
  team: t.text(),
  number: docNo.column({ scope: ["team"] }),
});
export default schema({ tables: [docs] });
`;

const CONFIG = `import { defineConfig } from "okmodel/migrate";

export default defineConfig({ schema: "./schema.ts", database: process.env.DATABASE_URL! });
`;

/** Runs a body in a project with the counter schema applied by `migrate apply`. */
async function applied(body: (project: Project, url: string) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withProject(
      database.url,
      { "okmodel.config.ts": CONFIG, "schema.ts": SCHEMA },
      async (project) => {
        for (const argv of [
          ["generate", "init"],
          ["migrate", "apply"],
        ]) {
          const ran = await project.run(argv);
          expect(ran.status, ran.out).toBe(0);
        }
        await body(project, database.url);
      },
    );
  } finally {
    await database.close();
  }
}

/** A script that prints the outcome of each statement as JSON, one value per line. */
function script(statements: string): string {
  return `import { connect } from "okmodel/pg/postgresjs";
import app from "./schema.ts";

await using db = connect(process.env.DATABASE_URL!, { schema: app });
await db.connected;
const settle = async (run: () => Promise<unknown>) => {
  try {
    return { ok: await run() };
  } catch (error) {
    return { code: (error as { code?: string }).code ?? String(error) };
  }
};
${statements}
`;
}

type Outcome = { readonly ok?: unknown; readonly code?: string };

function outcomes(output: string): Outcome[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("OUT "))
    .map((line) => JSON.parse(line.slice(4)) as Outcome);
}

postgresTest(
  gate,
  "an explicit insert into a scoped sequence column is OKM1120",
  async () => {
    await applied(async (project) => {
      const ran = await project.script(
        script(
          `console.log("OUT " + JSON.stringify(await settle(() => db.docs.insert({ team: "a", number: 2 } as never))));
console.log("OUT " + JSON.stringify(await settle(() => db.docs.insert({ team: "a" }))));`,
        ),
      );
      expect(ran.status, ran.out).toBe(0);
      const [explicit, automatic] = outcomes(ran.out);
      expect(explicit?.code).toBe("OKM1120");
      expect(automatic?.ok).toMatchObject({ team: "a", number: "1" });
    });
  },
  240_000,
);

postgresTest(
  gate,
  "an update of a scoped sequence column is OKM1120",
  async () => {
    await applied(async (project) => {
      const ran = await project.script(
        script(
          `const row = await db.docs.insert({ team: "a" });
console.log("OUT " + JSON.stringify(await settle(() => db.docs.update({ where: { id: row.id }, set: { number: 9 } } as never))));
console.log("OUT " + JSON.stringify({ ok: await db.docs.find({ where: { id: row.id }, limit: 1 }) }));`,
        ),
      );
      expect(ran.status, ran.out).toBe(0);
      const [update, after] = outcomes(ran.out);
      expect(update?.code).toBe("OKM1120");
      expect(after?.ok).toMatchObject([{ number: "1" }]);
    });
  },
  240_000,
);

postgresTest(
  gate,
  "an automatic insert after an automatic insert takes the next number in its scope",
  async () => {
    await applied(async (project) => {
      const ran = await project.script(
        script(
          `const numbers = [];
for (const team of ["a", "a", "b", "a", "b"]) {
  numbers.push((await db.docs.insert({ team })).number);
}
console.log("OUT " + JSON.stringify({ ok: numbers }));`,
        ),
      );
      expect(ran.status, ran.out).toBe(0);
      expect(outcomes(ran.out)[0]?.ok).toEqual(["1", "2", "1", "3", "2"]);
    });
  },
  240_000,
);

postgresTest(
  gate,
  "okm push of a schema with only a scoped counter needs no --allow-protected",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withProject(
        database.url,
        { "okmodel.config.ts": CONFIG, "schema.ts": SCHEMA },
        async (project) => {
          const pushed = await project.run(["push"]);
          expect(pushed.out).not.toContain("OKM1850");
          expect(pushed.status, pushed.out).toBe(0);
          const checked = await project.run(["check"]);
          expect(checked.status, checked.out).toBe(0);
        },
      );
    } finally {
      await database.close();
    }
  },
  240_000,
);

/** A counter condition written with a helper is held until it is printed (it was `#0`). */
const CONDITIONAL = `import { schema, sql, table, t } from "okmodel/pg";
import { coalesce, or } from "okmodel/expr";
import { sequence } from "okmodel/seq";

const big = table("big", {
  id: t.identity(),
  team: t.text(),
  n: t.integer(),
  number: sequence().column({ scope: ["team"], when: (c) => or([sql\`\${c.n} > 1\`]) }),
});
const billed = table("billed", {
  id: t.identity(),
  team: t.text(),
  paid: t.boolean().nullable(),
  number: sequence().column({ scope: ["team"], when: (c) => coalesce(c.paid, false) }),
});
export default schema({ tables: [big, billed] });
`;

postgresTest(
  gate,
  "a counter condition written with or() and coalesce() counts only the rows it lets in",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withProject(
        database.url,
        { "okmodel.config.ts": CONFIG, "schema.ts": CONDITIONAL },
        async (project) => {
          const must = async (...argv: string[]): Promise<string> => {
            const ran = await project.run(argv);
            expect(ran.status, ran.out).toBe(0);
            return ran.out;
          };
          await must("generate", "init");
          await must("migrate", "apply");
          expect(await must("check")).toContain("ok");
          await must("migrate", "verify");
          expect(await must("generate")).toContain("no changes");

          await seedRows(database.url, [
            `insert into big (team, n) values ('a', 2), ('a', 1), ('a', 3)`,
            `insert into billed (team, paid) values ('a', true), ('a', null), ('a', false), ('a', true)`,
          ]);
          // `connect()` prints the conditions before it compares the catalog hash.
          const connected = await project.script(
            script(`console.log("OUT " + JSON.stringify({ ok: "connected" }));`),
          );
          expect(connected.status, connected.out).toBe(0);
          expect(outcomes(connected.out)[0]?.ok).toBe("connected");

          const sql = openPostgres(database.url);
          try {
            for (const [name, numbers] of [
              ["big", ["1", null, "2"]],
              ["billed", ["1", null, null, "2"]],
            ] as const) {
              const rows = await sql.unsafe(`select number::text from ${name} order by id`);
              expect(rows.map((row) => row.number)).toEqual([...numbers]);
            }
          } finally {
            await sql.end({ timeout: 5 });
          }
        },
      );
    } finally {
      await database.close();
    }
  },
  240_000,
);
