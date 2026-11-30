/**
 * Removing or reordering the labels of an enum that a column default uses.
 *
 * PostgreSQL cannot cast a default to the recreated type, so the plan drops
 * the default before the type swap and sets it again after, in the same
 * transaction. Each case is the evolution closed loop from `closed-loop.ts`
 * with rows in the table.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

function source(labels: readonly string[], withDefault: boolean): string {
  const list = labels.map((label) => JSON.stringify(label)).join(", ");
  return `import { schema, table, t } from "okmodel/pg";

const u = table("u", {
  id: t.identity(),
  status: t.enum("u_status", [${list}])${withDefault ? '.default("draft")' : ""},
});

export default schema({ tables: [u] });
`;
}

const SEED = [`insert into u (status) values ('draft'), ('ok'), ('banned')`];

const REPLACE = ["--replace", "u.status.banned=ok"];
const ALLOW = ["--allow", "OKM1513=reason"];

async function rows(url: string, text: string): Promise<Record<string, string | null>[]> {
  const sql = openPostgres(url);
  try {
    return (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "removing an enum label from a column with a default applies, backfills the rows, and keeps the default",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source(["draft", "ok", "banned"], true), database.url, {
        evolve: {
          next: source(["draft", "ok"], true),
          seed: SEED,
          generate: [...REPLACE, ...ALLOW],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const counts = await rows(
        database.url,
        `select status::text as status, count(*)::text as n from u group by 1 order by 1`,
      );
      expect(counts).toEqual([
        { status: "draft", n: "1" },
        { status: "ok", n: "2" },
      ]);
      const [fallback] = await rows(
        database.url,
        `select pg_get_expr(adbin, adrelid) as d from pg_attrdef where adrelid = 'u'::regclass`,
      );
      expect(fallback?.d).toContain("draft");
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "reordering the labels of an enum on a column with a default applies and keeps the default",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source(["draft", "ok", "banned"], true), database.url, {
        evolve: {
          next: source(["banned", "ok", "draft"], true),
          seed: SEED,
          generate: ALLOW,
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const labels = await rows(
        database.url,
        `select string_agg(enumlabel, ',' order by enumsortorder) as l from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'u_status'`,
      );
      expect(labels[0]?.l).toBe("banned,ok,draft");
      expect(
        (await rows(database.url, `select count(*)::text as n from u where status = 'draft'`))[0]
          ?.n,
      ).toBe("1");
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "removing an enum label from a column without a default applies and the loop closes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source(["draft", "ok", "banned"], false), database.url, {
        evolve: {
          next: source(["draft", "ok"], false),
          seed: SEED,
          generate: [...REPLACE, ...ALLOW],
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
  "a failed removal leaves the default and the old type, and a retry after the blocker is dropped applies",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(
        database.url,
        source(["draft", "ok", "banned"], true),
        async (project) => {
          expect((await project.run("generate", "init")).status).toBe(0);
          expect((await project.run("migrate", "apply")).status).toBe(0);
          await seedRows(database.url, SEED);
          project.write(source(["draft", "ok"], true));
          expect((await project.run("generate", ...REPLACE, ...ALLOW)).status).toBe(0);
          // A view on the column makes the type change fail after the backfill committed.
          await seedRows(database.url, [`create view u_status_view as select status from u`]);
          const failed = await project.run("migrate", "apply");
          expect(failed.status).not.toBe(0);
          // The type group rolled back as one: the old default and the old labels are still there.
          const [still] = await rows(
            database.url,
            `select pg_get_expr(adbin, adrelid) as d from pg_attrdef where adrelid = 'u'::regclass`,
          );
          expect(still?.d).toContain("draft");
          const [labels] = await rows(
            database.url,
            `select count(*)::text as n from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'u_status'`,
          );
          expect(labels?.n).toBe("3");
          await seedRows(database.url, [`drop view u_status_view`]);
          const retried = await project.run("migrate", "apply");
          expect(retried.status).toBe(0);
          expect((await project.run("check")).status).toBe(0);
        },
      );
    } finally {
      await database.close();
    }
  },
  240_000,
);
