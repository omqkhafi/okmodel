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
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { okmWithin } from "./cli-output-harness.js";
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

/** The schema of the 0.12.4 state below. */
const HELD = `import { schema, table, t } from "okmodel/pg";
import { coalesce } from "okmodel/expr";
import { sequence } from "okmodel/seq";

export const billed = table("billed", {
  id: t.identity(),
  team: t.text(),
  paid: t.boolean().nullable(),
  number: sequence().column({ scope: ["team"], when: (c) => coalesce(c.paid, false) }),
});
export default schema({ tables: [billed] });
`;

/** The head 0.12.4 recorded for {@link HELD}: its snapshot holds the placeholder. */
const HASH_0_12_4 = "abe6d587ed0fe300c0fc2546247483221dc496cbb34152d40d608d731cfae0a7";

/**
 * Rewrites what this version prints into what 0.12.4 wrote as the condition: `#`, U+E000, and
 * an index. A snapshot escapes the character; the SQL and the live functions hold it raw.
 */
function as0124(text: string): string {
  const printed = JSON.stringify('coalesce("paid", false)');
  return text.startsWith("{")
    ? text.replaceAll(printed, '"#\\ue0000"')
    : text
        .replaceAll(printed, '"#\ue0000"')
        .replaceAll('not (coalesce(NEW."paid", false))', "not (#\ue0000)");
}

/**
 * Runs a body on a fresh database and a project with {@link HELD}.
 *
 * Each command is its own `okm` process, because that is what these tests prove: the stored
 * index is 0, and in a new process slot 0 is the condition of this same schema.
 */
async function held(
  body: (
    must: (...argv: string[]) => Promise<string>,
    sql: ReturnType<typeof openPostgres>,
    dir: string,
  ) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    await withProject(
      database.url,
      { "okmodel.config.ts": CONFIG, "schema.ts": HELD },
      async (project) => {
        const env = { DATABASE_URL: database.url, NO_COLOR: "1" };
        const must = async (...argv: string[]): Promise<string> => {
          const ran = await okmWithin(project.dir, argv, env, 60_000);
          const out = `${ran.stderr}\n${ran.stdout}`;
          expect(ran.code, out).toBe(0);
          return out;
        };
        await body(must, sql, project.dir);
      },
    );
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

const insertPaid = `insert into billed (team, paid) values ('a', true) returning number::text`;

/** The state is the broken one: the recorded head is 0.12.4's, and no insert passes. */
async function expectBroken(sql: ReturnType<typeof openPostgres>): Promise<void> {
  const [head] = await sql.unsafe(`select catalog_hash from okm_meta where id = 'head'`);
  expect(head?.catalog_hash).toBe(HASH_0_12_4);
  const refused = await sql.unsafe(insertPaid).then(
    () => undefined,
    (error: Error) => error.message,
  );
  // The column it names is U+E000 then `0`. A terminal prints only the `0`.
  expect(refused).toBe('column "\ue0000" does not exist');
}

postgresTest(
  gate,
  "migration files from 0.12.4 with a placeholder counter condition are repaired by generate",
  async () => {
    await held(async (must, sql, dir) => {
      await must("generate", "init");
      const migrations = join(dir, "migrations");
      for (const file of ["0001_init.sql", "0001_init.catalog.json"]) {
        const path = join(migrations, file);
        const rewritten = as0124(readFileSync(path, "utf8"));
        expect(rewritten).toContain(file.endsWith(".json") ? "#\\ue0000" : "#\ue0000");
        writeFileSync(path, rewritten);
      }
      await must("migrate", "apply");
      await expectBroken(sql);

      expect(await must("generate")).not.toContain("no changes");
      await must("migrate", "apply");
      expect(await must("check")).toContain("ok");
      expect(await must("migrate", "status")).toContain("current");
      await must("migrate", "verify");
      expect(await must("generate")).toContain("no changes");
      expect((await sql.unsafe(insertPaid))[0]?.number).toBe("1");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "okm push repairs a database from 0.12.4 with a placeholder counter condition, once",
  async () => {
    await held(async (must, sql) => {
      await must("push");
      const functions = await sql.unsafe(
        `select pg_get_functiondef(oid) as body from pg_proc
         where pronamespace = 'public'::regnamespace and proname like 'okm\\_%billed%'`,
      );
      expect(functions).toHaveLength(2);
      // The body of 0.12.4 compiles: PL/pgSQL reads the condition when a row arrives.
      for (const row of functions) await sql.unsafe(as0124(row.body as string));
      await sql.unsafe(`update okm_meta set catalog_hash = '${HASH_0_12_4}' where id = 'head'`);
      await sql.unsafe(`update okm_history set catalog_hash = '${HASH_0_12_4}'`);
      await expectBroken(sql);

      expect(await must("push")).toContain("applied");
      expect(await must("push")).toContain("no changes");
      expect((await sql.unsafe(insertPaid))[0]?.number).toBe("1");
    });
  },
  240_000,
);
