/**
 * `okm migrate verify --provision` installs the snapshot and replays the history into two
 * scratch schemas and compares them.
 *
 * The verifier of a signed session names its key table with its schema, so each install has
 * its own scratch name there. Roles belong to the cluster, so one that comes or goes between
 * the two reads is not a difference.
 */

import { expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { parseCatalog } from "../src/contracts/catalog/document.js";
import { loadMigrations } from "../src/tooling/migrate/files.js";
import { proveCheckSnapshot } from "../src/tooling/migrate/sandbox.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";
import { OLD, program } from "./signed-project.js";

const gate = await loadPostgresGate();

const PLAIN = `import { schema, table, t } from "okmodel/pg";
export default schema({ tables: [table("notes", { id: t.integer().primaryKey() })] });
`;

async function withSigned(
  config: string | undefined,
  body: (project: LoopProject, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(
      database.url,
      program([OLD]),
      async (project) => {
        await ok(project, "generate", "init");
        await body(project, database.url);
      },
      config,
    );
  } finally {
    await database.close();
  }
}

async function ok(project: LoopProject, ...argv: string[]): Promise<void> {
  const ran = await project.run(...argv);
  expect(ran.status, `okm ${argv.join(" ")}\n${ran.out}`).toBe(0);
}

/** The migrations of the project, as `verify` reads them. */
function history(project: LoopProject) {
  const directory = join(project.dir, "migrations");
  const files = readdirSync(directory);
  return loadMigrations(directory).map((migration) => {
    const file = files.find((name) => name === `${migration.id}.catalog.json`)!;
    return {
      id: migration.id,
      steps: migration.steps,
      catalog: parseCatalog(readFileSync(join(directory, file), "utf8")),
    };
  });
}

const scratch = (): string => `okm_check_t${crypto.randomUUID().replaceAll("-", "")}`;

for (const [where, config] of [
  ["public", undefined],
  ["a namespace", `namespace: "app"`],
] as const) {
  postgresTest(
    gate,
    `verify --provision passes for a signed session in ${where}`,
    async () => {
      await withSigned(config, async (project) => {
        await ok(project, "migrate", "verify", "--provision");
      });
    },
    120_000,
  );
}

postgresTest(
  gate,
  "a verifier whose body differs between the snapshot and the history is still a difference",
  async () => {
    await withSigned(undefined, async (project, url) => {
      const migrations = history(project);
      let changed = 0;
      const edited = migrations.map((migration) => ({
        ...migration,
        steps: migration.steps.map((step) => {
          if (!/function\s+"public"\."okm_ctx"\(/i.test(step.sql)) return step;
          changed += 1;
          return { ...step, sql: step.sql.replace(/\bbegin\b/i, "begin\n  perform 1;") };
        }),
      }));
      expect(changed).toBe(1);
      const difference = await proveCheckSnapshot(
        url,
        scratch(),
        scratch(),
        { schema: "schema.ts" },
        false,
        edited,
      );
      expect(difference).toContain("okm_ctx");
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a role that is there for one of the two reads only is not a difference",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
    const [migration, app] = [`provision_mig_${id}`, `provision_app_${id}`];
    const names = [migration, app];
    try {
      const provided = scratch();
      const stray = `stray_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      // The role is made in the transaction that installs the snapshot and rolls back with it,
      // so only that read sees it.
      await admin.unsafe(`create function public.make_stray() returns event_trigger language plpgsql as $$
begin
  if exists (select 1 from pg_event_trigger_ddl_commands() where object_identity = '${provided}') then
    create role ${stray};
  end if;
end $$`);
      await admin.unsafe(
        "create event trigger make_stray on ddl_command_end when tag in ('CREATE SCHEMA') execute function public.make_stray()",
      );
      for (const role of names) await admin.unsafe(`create role ${role}`);
      await withLoopProject(
        database.url,
        PLAIN,
        async (project) => {
          await ok(project, "generate", "init");
          const difference = await proveCheckSnapshot(
            database.url,
            provided,
            scratch(),
            { schema: "schema.ts", roles: { migration: { name: migration }, app: { name: app } } },
            false,
            history(project),
          );
          expect(difference).toBeUndefined();
        },
        `roles: { migration: { name: "${migration}" }, app: { name: "${app}" } }`,
      );
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
      const cluster = openPostgres();
      try {
        for (const role of names) await cluster.unsafe(`drop role if exists ${role}`);
      } finally {
        await cluster.end({ timeout: 5 });
      }
    }
  },
  120_000,
);
