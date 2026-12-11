/**
 * Where the migration ledger lives.
 *
 * `okm_meta`, `okm_history`, `okm_backfill`, and `okm_steps` belong to the
 * configured namespace, whatever search path the database, the role, or the
 * session carries.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { closedLoop, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const V1 = `import { schema, table, t } from "okmodel/pg";

const notes = table("notes", { id: t.identity(), title: t.text() });

export default schema({ tables: [notes] });
`;

const V2 = `import { schema, table, t } from "okmodel/pg";

const notes = table("notes", { id: t.identity(), title: t.text(), body: t.text().nullable() });

export default schema({ tables: [notes] });
`;

const LEDGER = ["okm_backfill", "okm_history", "okm_meta", "okm_steps"];

/** The schemas each ledger table is in, as `schema.table`. */
async function ledgerPlaces(url: string): Promise<string[]> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe<{ place: string }[]>(
      `select n.nspname || '.' || c.relname as place from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relname in ('okm_meta','okm_history','okm_backfill','okm_steps') and c.relkind = 'r' order by 1`,
    );
    return rows.map((row) => row.place);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Sets the database default search path to a schema that is not the namespace. */
async function otherPath(url: string, schemaName: string, path: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    const name = (await sql.unsafe<{ d: string }[]>(`select current_database() as d`))[0]?.d;
    await sql.unsafe(`create schema if not exists ${schemaName}`);
    await sql.unsafe(`alter database "${name}" set search_path = ${path}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "with a database search path that starts at another schema the ledger is in public and the evolution loop closes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await otherPath(database.url, "qa_other", "qa_other, public");
      const outcome = await closedLoop(V1, database.url, {
        pullArgs: ["--namespace", "public"],
        evolve: { next: V2, seed: [`insert into notes (title) values ('a')`] },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(await ledgerPlaces(database.url)).toEqual(LEDGER.map((name) => `public.${name}`));
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a runtime role whose search path is public still runs the startup hash check on the ledger",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await otherPath(database.url, "qa_other", "qa_other, public");
      await withLoopProject(database.url, V1, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        // The schema moved on and nothing was applied: the hash must not match.
        project.write(V2);
        const built = (await import(`${project.dir}/schema.ts`)) as { default: never };
        const db = connect(database.url, {
          schema: built.default,
          max: 1,
          searchPath: "public",
        }) as unknown as {
          notes: { find(options: { limit: number }): Promise<readonly unknown[]> };
          close(): Promise<void>;
        };
        try {
          let caught: unknown;
          try {
            await db.notes.find({ limit: 1 });
          } catch (error) {
            caught = error;
          }
          expect(caught).toMatchObject({ code: "OKM1520" });
        } finally {
          await db.close();
        }
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "with a role search path that starts at another schema the ledger is in public",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await seedRows(database.url, [
        `create schema qa_role_path`,
        `alter role current_user set search_path = qa_role_path, public`,
      ]);
      try {
        const outcome = await closedLoop(V1, database.url, {
          pullArgs: ["--namespace", "public"],
          evolve: { next: V2, seed: [`insert into notes (title) values ('a')`] },
        });
        if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
        expect(await ledgerPlaces(database.url)).toEqual(LEDGER.map((name) => `public.${name}`));
      } finally {
        await seedRows(database.url, [`alter role current_user reset search_path`]);
      }
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "with a configured namespace and a database search path elsewhere the ledger is in the namespace",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await otherPath(database.url, "qa_other", "qa_other, public");
      const outcome = await closedLoop(V1, database.url, {
        config: `namespace: "qa_ns"`,
        pullArgs: ["--namespace", "qa_ns"],
        evolve: { next: V2, seed: [`insert into qa_ns.notes (title) values ('a')`] },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(await ledgerPlaces(database.url)).toEqual(LEDGER.map((name) => `qa_ns.${name}`));
    } finally {
      await database.close();
    }
  },
  240_000,
);
