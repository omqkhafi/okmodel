/**
 * A declared rename keeps the comments the database holds, and removes the ones the schema
 * removes in the same change.
 *
 * The planner compares the schema with the last snapshot under the new names. A comment the
 * rename lost there was written again for a table nobody changed, and a removed one was never
 * cleared from the database.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

type Change = {
  /** `orders` is renamed to `invoices`. */
  readonly table?: true;
  /** `title` is renamed to `subject`, on `orders` and on the index, check, policy, and trigger. */
  readonly column?: true;
  /** The schema declares no comment. */
  readonly bare?: true;
  /** The migration is applied, so `renamedFrom` is gone. */
  readonly applied?: true;
};

function program(change: Change): string {
  const name = change.table === true ? "invoices" : "orders";
  const title = change.column === true ? "subject" : "title";
  const renamed = (from: string): string => (change.applied === true ? "" : `, ${from}`);
  const note = (text: string): string => (change.bare === true ? "" : `, comment: "${text}"`);
  const field = (text: string): string => (change.bare === true ? "" : `.comment("${text}")`);
  const numbered = change.bare === true ? "" : `{ comment: "the number sequence" }`;
  const column = change.column === true && change.applied !== true ? `.renamedFrom("title")` : "";
  return `import { fn, trigger, triggerType } from "okmodel/fn";
import { index, schema, sql, table, t } from "okmodel/pg";
import "okmodel/policy";

const orders = table(
  "${name}",
  { id: t.identity(${numbered}), ${title}: t.text()${column}${field("the title column")} },
  {
    indexes: (c) => [index(c.${title})${field("the title index")}],
    checks: { titled: { expression: (c) => sql\`\${c.${title}} <> ''\`${note("the title check")} } },
    policies: () => ({ open: { for: "select", using: { ${title}: "first" }${note("the open policy")} } })${note("the orders table")}${change.table === true ? renamed(`renamedFrom: "orders"`) : ""},
  },
);
const people = table("people", { id: t.uuid().primaryKey(), name: t.text()${field("the name column")} }, { ${change.bare === true ? "" : `comment: "the people table"`} });
const touch = fn("touch", { returns: triggerType, language: "plpgsql", body: sql\`begin return new; end\`, dependsOn: [orders] });

export default schema({
  tables: [orders, people],
  functions: [touch],
  triggers: [
    trigger("touched", { on: orders, timing: "before", events: ["update"], level: "row", updateOf: ["${title}"], calls: touch${note("the touch trigger")} }),
  ],
});
`;
}

/** A policy with no `to` applies to these, so `roles.app` and `roles.reporting` name it. */
const ROLES = `roles: {
    migration: { name: "okm_renamed_migrator" },
    app: { name: "okm_renamed_app" },
    reporting: { name: "okm_renamed_reporting" },
  }`;

/** Roles belong to the cluster, so an earlier run may have made them. */
async function prepareRoles(query: (text: string) => Promise<unknown>): Promise<void> {
  for (const role of ["migrator superuser", "app", "reporting"]) {
    await query(`create role okm_renamed_${role}`).catch(() => undefined);
  }
  await query("alter schema public owner to okm_renamed_migrator");
}

/** Every comment in `public`, by its text. */
const COMMENTS = `select d.description from pg_description d
  where d.objoid in (
    select oid from pg_class where relnamespace = 'public'::regnamespace
    union all select oid from pg_constraint where connamespace = 'public'::regnamespace
    union all select oid from pg_policy
    union all select oid from pg_trigger)
  order by 1`;

const ALL = [
  "the name column",
  "the number sequence",
  "the open policy",
  "the orders table",
  "the people table",
  "the title check",
  "the title column",
  "the title index",
  "the touch trigger",
];

/**
 * Applies the first program, generates and applies the change, and checks the database against
 * the schema.
 *
 * @returns The statements of the second migration and the comments the database is left with
 */
async function evolve(change: Change): Promise<{
  readonly statements: readonly string[];
  readonly comments: readonly string[];
}> {
  const database = await createIsolatedDatabase();
  const connection = openPostgres(database.url);
  const comments = async (): Promise<readonly string[]> =>
    (await connection.unsafe<{ description: string }[]>(COMMENTS)).map((row) => row.description);
  try {
    await prepareRoles((text) => connection.unsafe(text));
    return await withLoopProject(
      database.url,
      program({}),
      async (project) => {
        const must = async (...argv: string[]): Promise<void> => {
          const ran = await project.run(...argv);
          expect(ran.status, `${argv.join(" ")}\n${ran.out}`).toBe(0);
        };
        await must("generate", "init");
        await must("migrate", "apply");
        expect(await comments()).toEqual(ALL);

        project.write(program(change));
        // A table rename is OKM1523, a column rename OKM1519.
        const code = change.table === true ? "OKM1523" : "OKM1519";
        await must("generate", "next", "--ack", `${code}=readers move with the deploy`);
        const directory = join(project.dir, "migrations");
        const file = readdirSync(directory)
          .filter((name) => name.endsWith(".sql"))
          .sort()
          .at(-1);
        const statements = readFileSync(join(directory, file ?? ""), "utf8")
          .split("\n")
          .filter((line) => line !== "" && !line.startsWith("--"));
        await must("migrate", "apply");
        project.write(program({ ...change, applied: true }));
        await must("check");
        await must("migrate", "verify");
        return { statements, comments: await comments() };
      },
      ROLES,
    );
  } finally {
    await connection.end({ timeout: 5 });
    await database.close();
  }
}

for (const [kind, change] of [
  ["table", { table: true }],
  ["column", { column: true }],
] as const) {
  postgresTest(
    gate,
    `a ${kind} rename writes only rename statements and keeps every comment`,
    async () => {
      const { statements, comments } = await evolve(change);
      expect(statements.length).toBeGreaterThan(0);
      expect(statements.filter((line) => !/^alter .* rename /.test(line))).toEqual([]);
      expect(comments).toEqual(ALL);
    },
    240_000,
  );

  postgresTest(
    gate,
    `a ${kind} rename clears every comment the schema removes with it`,
    async () => {
      const { statements, comments } = await evolve({ ...change, bare: true });
      const cleared = statements.filter((line) => /^comment on .* is null;$/i.test(line));
      expect(cleared).toHaveLength(ALL.length);
      expect(comments).toEqual([]);
    },
    240_000,
  );
}
