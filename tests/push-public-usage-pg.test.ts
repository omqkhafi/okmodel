/**
 * `USAGE` that a role holds through `PUBLIC` satisfies a declared schema grant and never
 * makes a revoke, so `okm check` and `okm push` settle. A `USAGE` the role holds itself and
 * the schema does not declare is still revoked.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { cliProject, source, type CliProject } from "./cli-project.js";

const gate = await loadPostgresGate();

const HEAD = `import { schema, t, table } from ${source("dialects/pg/index.ts")};`;

/** Every table in `oke`, so the schema declares nothing for a role on `public`. */
const AWAY = `${HEAD}
export default schema({ tables: [table("notes", { id: t.identity(), title: t.text() }, { namespace: "oke" })] });
`;

/** The app role, the reporting role, and a custom role each hold a declared `USAGE`. */
const BOTH = `${HEAD}
export default schema({ tables: [
  table("notes", { id: t.identity(), title: t.text() }, { grants: { auditor: "read" } }),
  table("runs", { id: t.identity() }, { namespace: "oke" }),
] });
`;

type Roles = { migration: string; app: string; reporting: string; auditor: string };

/** A database whose `public` schema the migration role owns, and a project on it. */
async function withProject(
  schema: () => string,
  body: (project: CliProject, roles: Roles, admin: (sql: string) => Promise<void>) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const roles: Roles = {
    migration: `pu_mig_${id}`,
    app: `pu_app_${id}`,
    reporting: `pu_rep_${id}`,
    auditor: `pu_aud_${id}`,
  };
  const cluster = openPostgres();
  const sql = openPostgres(database.url);
  const url = new URL(database.url);
  url.username = roles.migration;
  url.password = "publicusage";
  const declared = Object.entries(roles)
    .map(([key, name]) => `${key}: { name: "${name}" }`)
    .join(", ");
  const project = cliProject(url.href, schema(), `roles: { ${declared} },`);
  try {
    for (const name of Object.values(roles)) {
      await cluster.unsafe(`create role ${name} login password 'publicusage'`);
    }
    await sql.unsafe(`alter schema public owner to ${roles.migration}`);
    await sql.unsafe(`grant create on database ${url.pathname.slice(1)} to ${roles.migration}`);
    await body(project, roles, async (text) => {
      await sql.unsafe(text);
    });
  } finally {
    project.remove();
    await sql.end({ timeout: 5 });
    await database.close();
    for (const name of Object.values(roles)) await cluster.unsafe(`drop role if exists ${name}`);
    await cluster.end({ timeout: 5 });
  }
}

/** `check` is clean and two pushes in a row plan nothing. */
async function settled(project: CliProject): Promise<void> {
  expect(await project.ok("check")).toEndWith("ok");
  expect(await project.ok("push")).toContain("no changes");
  expect(await project.ok("push")).toContain("no changes");
}

postgresTest(
  gate,
  "PUBLIC's USAGE is not revoked from a reporting role, and its own USAGE is",
  async () => {
    await withProject(
      () => AWAY,
      async (project, roles, admin) => {
        await project.ok("generate", "init");
        await project.ok("migrate", "apply");
        await settled(project);
        await admin(`grant usage on schema public to ${roles.reporting}, ${roles.auditor}`);
        const reported = await project.fails("check");
        for (const role of [roles.reporting, roles.auditor]) {
          expect(reported).toContain(`revoke usage on schema "public" from "${role}"`);
        }
        await project.ok("push");
        await settled(project);
      },
    );
  },
  240_000,
);

postgresTest(
  gate,
  "a declared USAGE is satisfied through PUBLIC, and granted where PUBLIC has none",
  async () => {
    await withProject(
      () => BOTH,
      async (project, roles, admin) => {
        const declared = [
          ["public", roles.auditor],
          ["public", roles.reporting],
          ["oke", roles.app],
          ["oke", roles.reporting],
        ] as const;
        await project.ok("generate", "init");
        await project.ok("migrate", "apply");
        await settled(project);
        await admin("grant usage on schema oke to public");
        for (const [schema, role] of declared) {
          await admin(`revoke usage on schema ${schema} from ${role}`);
        }
        await settled(project);
        await admin("revoke usage on schema public, oke from public");
        const reported = await project.fails("check");
        for (const [schema, role] of declared) {
          expect(reported).toContain(`grant usage on schema "${schema}" to "${role}"`);
        }
        await project.ok("push");
        await settled(project);
      },
    );
  },
  240_000,
);
