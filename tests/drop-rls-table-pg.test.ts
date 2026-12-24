/**
 * Removing a table that has row security on writes a migration that applies.
 *
 * The drop takes the row security with it, so the plan turns nothing off and `generate` asks only
 * about the table (OKM1511). The neighbors are here too: a table that stays and loses its policies
 * is turned off, a renamed or moved table keeps what it had, and a name a view takes over gets no
 * statement meant for the table.
 *
 * An earlier `generate` wrote the toggle after the drop. Those files still exist, so the last tests
 * say what finishes one.
 */

import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const DROP = ["--ack", "OKM1511=the table is retired"] as const;

const IMPORTS = `import { schema, sql, t, table } from "okmodel/pg";
import "okmodel/policy";
import { rlsTenancy } from "okmodel/tenancy";
import { view } from "okmodel/view";
`;

const COLUMNS = `{ id: t.uuid().primaryKey(), title: t.text() }`;

const POLICIES = `policies: () => ({ open: { for: "select", to: "public", using: { title: "first" } } })`;

/** A module with a `notes` table that stays and whatever else it declares. */
function program(more: string, tables: string, rest = ""): string {
  return `${IMPORTS}
const notes = table("notes", ${COLUMNS});
${more}
export default schema({ tables: [${tables}]${rest} });
`;
}

type Database = {
  readonly project: LoopProject;
  readonly query: (text: string) => Promise<readonly Record<string, unknown>[]>;
  /** Runs `okm` and fails the test with its output when it exits non-zero. */
  readonly must: (...argv: string[]) => Promise<string>;
  /** Writes the next schema, generates, and returns the migration's SQL file. */
  readonly evolve: (next: string, ...args: string[]) => Promise<string>;
};

/** An empty database with `first` applied. */
async function applied(
  first: string,
  body: (database: Database) => Promise<void>,
  config?: string,
  prepare?: (query: Database["query"]) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const connection = openPostgres(database.url);
  const query = (text: string) => connection.unsafe<Record<string, unknown>[]>(text);
  try {
    await prepare?.(query);
    await withLoopProject(
      database.url,
      first,
      async (project) => {
        const must = async (...argv: string[]): Promise<string> => {
          const ran = await project.run(...argv);
          if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
          return ran.out;
        };
        await must("generate", "init");
        await must("migrate", "apply");
        const evolve = async (next: string, ...args: string[]): Promise<string> => {
          project.write(next);
          await must("generate", "next", ...args);
          const directory = join(project.dir, "migrations");
          const file = readdirSync(directory)
            .filter((name) => name.endsWith("next.sql"))
            .at(-1);
          return readFileSync(join(directory, file ?? ""), "utf8");
        };
        await body({ project, query, must, evolve });
      },
      config,
    );
  } finally {
    await connection.end({ timeout: 5 });
    await database.close();
  }
}

/** Applies what `generate` wrote, then reads the database twice. */
async function settles(database: Database): Promise<void> {
  await database.must("migrate", "apply");
  await database.must("check");
  await database.must("migrate", "verify");
}

/** The two row-security flags of one relation, or `undefined` when it is gone. */
async function flags(database: Database, relation: string): Promise<unknown> {
  const [row] = await database.query(
    `select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = to_regclass('${relation}')`,
  );
  return row;
}

const REMOVED = [
  ["rls: true", program(`const b = table("b", ${COLUMNS}, { rls: true });`, "notes, b"), ""],
  [
    "forced row security",
    program(
      `const b = table("b", ${COLUMNS}, { rls: { enable: true, force: true } });`,
      "notes, b",
    ),
    "",
  ],
  [
    "an explicit policy",
    program(`const b = table("b", ${COLUMNS}, { ${POLICIES} });`, "notes, b"),
    "",
  ],
  [
    "rlsTenancy",
    program(
      `const b = table("b", ${COLUMNS});`,
      "notes, b",
      `, tenancy: rlsTenancy({ key: "tenantId", type: "uuid" })`,
    ),
    `, tenancy: rlsTenancy({ key: "tenantId", type: "uuid" })`,
  ],
] as const;

for (const [title, first, rest] of REMOVED) {
  postgresTest(
    gate,
    `a removed table with ${title} is only dropped`,
    async () => {
      await applied(first, async (database) => {
        const migration = await database.evolve(program("", "notes", rest), ...DROP);
        expect(migration).toContain(`drop table "public"."b"`);
        expect(migration).not.toContain("row level security");
        expect(migration).not.toContain("OKM1550");
        await settles(database);
        expect(await flags(database, "public.b")).toBeUndefined();
      });
    },
    120_000,
  );
}

postgresTest(
  gate,
  "a removed table with a policy, grants, a comment, and watch triggers leaves nothing behind",
  async () => {
    const b = `const b = table("b", ${COLUMNS}, { ${POLICIES}, comment: "going", grants: { app: "read" }, watch: watch() });`;
    const watching = `import { watch } from "okmodel/pg/watch";\n`;
    await applied(
      `${watching}${program(b, "notes, b")}`,
      async (database) => {
        const migration = await database.evolve(
          `${watching}${program("", "notes")}`,
          ...DROP,
          "--ack",
          "OKM1515=the watch functions go with the table",
        );
        const [, afterDrop = ""] = migration.split(`drop table "public"."b"`);
        expect(afterDrop).not.toContain(`"public"."b"`);
        await settles(database);
        expect(await flags(database, "public.b")).toBeUndefined();
      },
      `roles: { migration: { name: "okm_dropped_migrator" }, app: { name: "okm_dropped_app" } }`,
      async (query) => {
        // Roles belong to the cluster, so an earlier run may have made them.
        for (const role of ["migrator superuser", "app"]) {
          await query(`create role okm_dropped_${role}`).catch(() => undefined);
        }
        await query("alter schema public owner to okm_dropped_migrator");
      },
    );
  },
  120_000,
);

postgresTest(
  gate,
  "a table that stays and loses its policies is turned off, and asks OKM1550",
  async () => {
    await applied(
      program(`const b = table("b", ${COLUMNS}, { ${POLICIES} });`, "notes, b"),
      async (database) => {
        const migration = await database.evolve(
          program(`const b = table("b", ${COLUMNS});`, "notes, b"),
          "--ack",
          "OKM1550=the table is open again",
        );
        expect(migration).toContain(`alter table "public"."b" disable row level security`);
        await settles(database);
        expect(await flags(database, "public.b")).toEqual({ enabled: false, forced: false });
      },
    );
  },
  120_000,
);

postgresTest(
  gate,
  "a rename keeps the row security of every table, and turns it off when the schema does",
  async () => {
    const first = program(
      `const b = table("b", ${COLUMNS}, { rls: true });
const d = table("d", ${COLUMNS}, { rls: true });`,
      "notes, b, d",
    );
    const next = (renamed: string): string =>
      program(
        `const c = table("c", ${COLUMNS}, { rls: true${renamed} });
const d = table("d", ${COLUMNS});`,
        "notes, c, d",
      );
    await applied(first, async (database) => {
      const migration = await database.evolve(
        next(`, renamedFrom: "b"`),
        "--ack",
        "OKM1550=d is open again",
        "--ack",
        "OKM1523=readers move with the deploy",
      );
      expect(migration).not.toContain("enable row level security");
      expect(migration).toContain(`alter table "public"."d" disable row level security`);
      await database.must("migrate", "apply");
      // `renamedFrom` comes off once its migration is applied.
      database.project.write(next(""));
      await database.must("check");
      await database.must("migrate", "verify");
      expect(await flags(database, "public.c")).toEqual({ enabled: true, forced: false });
      expect(await flags(database, "public.d")).toEqual({ enabled: false, forced: false });
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a table moved to another namespace keeps its row security",
  async () => {
    await applied(
      program(`const b = table("b", ${COLUMNS}, { rls: true });`, "notes, b"),
      async (database) => {
        const migration = await database.evolve(
          program(`const b = table("b", ${COLUMNS}, { rls: true, namespace: "app" });`, "notes, b"),
        );
        expect(migration).not.toContain("drop table");
        expect(migration).not.toContain("row level security");
        await settles(database);
        expect(await flags(database, "app.b")).toEqual({ enabled: true, forced: false });
      },
    );
  },
  120_000,
);

postgresTest(
  gate,
  "a view that takes a dropped table's name gets no row-security statement",
  async () => {
    const taken = `const b = view("b", { tables: [] }, (q) =>
  q.sql({ columns: [{ name: "one", type: t.integer() }], query: sql\`select 1 as one\` }),
);`;
    await applied(
      program(`const b = table("b", ${COLUMNS}, { rls: true });`, "notes, b"),
      async (database) => {
        const migration = await database.evolve(program(taken, "notes", ", views: [b]"), ...DROP);
        expect(migration).not.toContain("row level security");
        await settles(database);
        expect(await flags(database, "public.b")).toEqual({ enabled: false, forced: false });
      },
    );
  },
  120_000,
);

/** The step `generate` used to write after the drop, with its allow. */
const STALE = `
-- class: contract
-- kind: disable-rls
-- action: ddl
-- lock: ACCESS EXCLUSIVE
-- okm-allow OKM1550: written before the planner left it out
alter table "public"."b" disable row level security;
`;

const INDEXED = `{ indexes: (c) => [index(c.title)] }`;

for (const [title, indexed, committed] of [
  ["rolls the drop back", false, false],
  ["keeps a drop that a concurrent index build committed", true, true],
] as const) {
  postgresTest(
    gate,
    `a migration with the old toggle step ${title}, and apply finishes it once the step is gone`,
    async () => {
      const before = program(`const b = table("b", ${COLUMNS}, { rls: true });`, "notes, b");
      const after = indexed
        ? program("", "notes")
            .replace("t, table }", "t, table, index }")
            .replace(`table("notes", ${COLUMNS})`, `table("notes", ${COLUMNS}, ${INDEXED})`)
        : program("", "notes");
      await applied(before, async (database) => {
        await database.evolve(after, ...DROP);
        const directory = join(database.project.dir, "migrations");
        const name = readdirSync(directory).find((file) => file.endsWith("next.sql")) ?? "";
        const file = join(directory, name);
        const written = readFileSync(file, "utf8");
        appendFileSync(file, STALE);

        const failed = await database.project.run("migrate", "apply");
        expect(failed.status).toBe(1);
        expect(failed.out).toContain(`relation "public.b" does not exist`);
        expect(failed.out).toContain("Fix the step and run apply again.");
        expect((await flags(database, "public.b")) === undefined).toBe(committed);

        writeFileSync(file, written);
        await settles(database);
        expect(await flags(database, "public.b")).toBeUndefined();
      });
    },
    120_000,
  );
}

postgresTest(
  gate,
  "a migration that never applied can be deleted and generated again",
  async () => {
    await applied(
      program(`const b = table("b", ${COLUMNS}, { rls: true });`, "notes, b"),
      async (database) => {
        await database.evolve(program("", "notes"), ...DROP);
        const directory = join(database.project.dir, "migrations");
        for (const file of readdirSync(directory).filter((name) => name.includes("next."))) {
          appendFileSync(join(directory, file), file.endsWith(".sql") ? STALE : "");
        }
        expect((await database.project.run("migrate", "apply")).status).toBe(1);
        for (const file of readdirSync(directory).filter((name) => name.includes("next."))) {
          rmSync(join(directory, file));
        }
        await database.must("generate", "next", ...DROP);
        await settles(database);
        expect(await flags(database, "public.b")).toBeUndefined();
      },
    );
  },
  120_000,
);
