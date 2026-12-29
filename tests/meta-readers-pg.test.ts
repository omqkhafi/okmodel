/**
 * Every managed role besides the migration role can read what `connect()` reads.
 *
 * `connect()` reads the stored catalog hash in `okm_meta` at startup, and four columns of
 * `okm_history` when the hash is not the app's, to see whether every migration since its build
 * is an expand one. A role without either grant cannot connect.
 */

import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { quoteIdent } from "../src/dialects/pg/quote.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withProject, type Project } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** `people` with `id` and these nullable columns, in schema `home` when set. */
function program(columns: readonly string[], home?: string): string {
  const extra = columns.map((name) => `, ${name}: t.text().nullable()`).join("");
  const placed = home === undefined ? "" : `, { namespace: ${JSON.stringify(home)} }`;
  return `import { schema, table, t } from "okmodel/pg";
export default schema({ tables: [table("people", { id: t.identity()${extra} }${placed})] });
`;
}

type Names = {
  readonly mig: string;
  readonly app: string;
  readonly report: string;
  readonly login: string;
};

type Setup = {
  /** `namespace` in the config. */
  readonly namespace?: string;
  /** `namespace` on the table. */
  readonly home?: string;
  /** Runs `okm` as a `noinherit` member of the migration role, not as the superuser. */
  readonly noinherit?: boolean;
};

type Context = {
  readonly project: Project;
  readonly sql: ReturnType<typeof openPostgres>;
  readonly names: Names;
  readonly url: string;
};

/** Creates the roles, applies the schema with them, and hands the project to a body. */
async function appliedWithRoles(
  setup: Setup,
  body: (context: Context) => Promise<void>,
): Promise<void> {
  const { namespace, home: placed } = setup;
  const id = randomBytes(4).toString("hex");
  const names = {
    mig: `okm_mr_mig_${id}`,
    app: `okm_mr_app_${id}`,
    report: `okm_mr_rep_${id}`,
    login: `okm_mr_login_${id}`,
  };
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    await sql.unsafe(`create role ${quoteIdent(names.mig)} nosuperuser nocreatedb nocreaterole`);
    for (const role of [names.app, names.report]) {
      await sql.unsafe(
        `create role ${quoteIdent(role)} login password 'secret' nosuperuser nocreatedb nocreaterole`,
      );
    }
    await sql.unsafe(
      `create role ${quoteIdent(names.login)} login noinherit password 'secret' in role ${quoteIdent(names.mig)}`,
    );
    const dbname = new URL(database.url).pathname.slice(1);
    await sql.unsafe(`grant create on database ${quoteIdent(dbname)} to ${quoteIdent(names.mig)}`);
    const home = namespace ?? "public";
    if (namespace !== undefined) {
      await sql.unsafe(`create schema ${quoteIdent(namespace)}`);
      // `okm roles apply` grants it.
      await sql.unsafe(
        `grant usage on schema ${quoteIdent(namespace)} to ${quoteIdent(names.app)}, ${quoteIdent(names.report)}`,
      );
    }
    await sql.unsafe(`alter schema ${quoteIdent(home)} owner to ${quoteIdent(names.mig)}`);
    await withProject(
      setup.noinherit === true ? as(database.url, names.login) : database.url,
      {
        "schema.ts": program(["email"], placed),
        "okmodel.config.ts": `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  database: process.env.DATABASE_URL!,${namespace === undefined ? "" : `\n  namespace: ${JSON.stringify(namespace)},`}
  roles: {
    migration: { name: ${JSON.stringify(names.mig)} },
    app: { name: ${JSON.stringify(names.app)} },
    reporting: { name: ${JSON.stringify(names.report)} },
  },
});
`,
      },
      async (project) => {
        await okm(project, "generate", "init");
        await okm(project, "migrate", "apply");
        await body({ project, sql, names, url: database.url });
      },
    );
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
    const cleanup = openPostgres();
    try {
      for (const role of Object.values(names)) {
        await cleanup.unsafe(`drop role if exists ${quoteIdent(role)}`);
      }
    } finally {
      await cleanup.end({ timeout: 5 });
    }
  }
}

/** The URL with another login. */
function as(url: string, role: string): string {
  const next = new URL(url);
  next.username = role;
  next.password = "secret";
  return next.toString();
}

/** Runs `okm` and requires exit 0. */
async function okm(project: Project, ...argv: string[]): Promise<string> {
  const ran = await project.run(argv);
  expect(ran.status, `${argv.join(" ")}: ${ran.out}`).toBe(0);
  return ran.out;
}

/** Keeps the schema and the `.okm` folder as they are now: the app that is already deployed. */
async function deploy(project: Project, home?: string): Promise<void> {
  await okm(project, "build");
  writeFileSync(join(project.dir, "deployed.ts"), program(["email"], home));
  cpSync(join(project.dir, ".okm"), join(project.dir, "deployed"), { recursive: true });
}

/** Opens the deployed app as `role`. Returns `connected`, or the code, the message, and the fix. */
async function restart({ project, url }: Context, role: string): Promise<string> {
  const ran = await project.script(`import { connect } from "okmodel/pg/postgresjs";
import app from "./deployed.ts";

const db = connect(${JSON.stringify(as(url, role))}, { schema: app, catalogDir: "./deployed", requireMeta: true });
try {
  await db.connected;
  console.log("connected");
} catch (error) {
  console.log(error.code, error.message, error.fix?.summary);
}
await db.close();
`);
  expect(ran.status, ran.out).toBe(0);
  return ran.out.trim();
}

/** Writes the schema with these columns, generates, and applies. */
async function migrate(
  project: Project,
  columns: readonly string[],
  home?: string,
  ...generate: string[]
): Promise<void> {
  writeFileSync(join(project.dir, "schema.ts"), program(columns, home));
  await okm(project, "generate", ...generate);
  await okm(project, "migrate", "apply");
}

/** What `role` holds on the ledger in `schema`: each grant on a table, and each on a column. */
async function ledgerGrants(
  { sql }: Context,
  role: string,
  schema = "public",
): Promise<readonly string[]> {
  const rows = await sql`
    select c.relname || ' ' || a.privilege_type as held
      from pg_class c, aclexplode(c.relacl) a
      where c.relnamespace = ${schema}::regnamespace and c.relname like 'okm%'
        and a.grantee = ${role}::regrole
    union all
    select c.relname || '.' || t.attname || ' ' || a.privilege_type
      from pg_attribute t join pg_class c on c.oid = t.attrelid, aclexplode(t.attacl) a
      where c.relnamespace = ${schema}::regnamespace and c.relname like 'okm%'
        and a.grantee = ${role}::regrole
    order by 1`;
  return rows.map((row) => String(row["held"]));
}

const READER_GRANTS = [
  "okm_history.catalog_hash SELECT",
  "okm_history.class SELECT",
  "okm_history.migration_id SELECT",
  "okm_history.step_index SELECT",
  "okm_meta SELECT",
];

/** The state 0.12.4 left: `okm_meta` is granted and the history is not. */
async function revokeHistory({ sql, names }: Context): Promise<void> {
  for (const role of [names.app, names.report]) {
    await sql.unsafe(
      `revoke select (migration_id, step_index, class, catalog_hash) on okm_history from ${quoteIdent(role)}`,
    );
  }
}

postgresTest(
  gate,
  "a deployed app restarts as the app and reporting roles after an expand migration, not after a contract one",
  async () => {
    await appliedWithRoles({}, async (context) => {
      const { project, names } = context;
      await deploy(project);
      await migrate(project, ["email", "phone"]);
      for (const role of [names.app, names.report]) {
        expect(await restart(context, role)).toBe("connected");
      }
      await migrate(project, ["phone"], undefined, "drop", "--ack", "OKM1512=no reader");
      for (const role of [names.app, names.report]) {
        expect(await restart(context, role)).toStartWith(
          "OKM1520 The database is ahead by contract migration ",
        );
      }
    });
  },
  240_000,
);

postgresTest(
  gate,
  "the readers hold okm_meta and four history columns, and check, generate, and pull do not report it",
  async () => {
    await appliedWithRoles({}, async (context) => {
      const { project, sql, names, url } = context;
      expect(await ledgerGrants(context, names.app)).toEqual(READER_GRANTS);
      expect(await ledgerGrants(context, names.report)).toEqual(READER_GRANTS);

      const app = openPostgres(as(url, names.app));
      try {
        const columns = "migration_id, step_index, class, catalog_hash";
        expect(await app.unsafe(`select ${columns} from okm_history`)).toHaveLength(1);
        for (const refused of [
          "select * from okm_history",
          "select applied_at from okm_history",
          "insert into okm_history (migration_id) values ('x')",
          "select * from okm_steps",
          "select * from okm_backfill",
        ]) {
          const code = await app.unsafe(refused).then(
            () => "allowed",
            (error: { code?: string }) => error.code,
          );
          expect(code, refused).toBe("42501");
        }
      } finally {
        await app.end({ timeout: 5 });
      }

      await okm(project, "check");
      const before = Object.keys(project.files()).sort();
      await okm(project, "generate", "again");
      expect(Object.keys(project.files()).sort()).toEqual(before);

      // Only the ledger grants are left, so pull has no grant to list.
      const granted = await okm(project, "pull", "--out", "before");
      for (const role of [names.app, names.report]) {
        await sql.unsafe(`revoke all on okm_meta, okm_history from ${quoteIdent(role)}`);
      }
      const bare = await okm(project, "pull", "--out", "after");
      const count = (text: string): string | undefined => /^ {2}grants: \d+/m.exec(text)?.[0];
      expect(count(granted)).toBeDefined();
      expect(count(granted)).toBe(count(bare));
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a configured namespace and a table namespace give the readers the same grants",
  async () => {
    for (const setup of [{ namespace: "ledger_ns" }, { home: "side" }]) {
      const ledger = setup.namespace ?? "public";
      await appliedWithRoles(setup, async (context) => {
        const { project, names } = context;
        await deploy(project, setup.home);
        await migrate(project, ["email", "phone"], setup.home);
        for (const role of [names.app, names.report]) {
          expect(await ledgerGrants(context, role, ledger)).toEqual(READER_GRANTS);
          expect(await restart(context, role), JSON.stringify(setup)).toBe("connected");
        }
        await okm(project, "check");
      });
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a noinherit login grants the history columns through the migration role",
  async () => {
    await appliedWithRoles({ noinherit: true }, async (context) => {
      const { project, sql, names } = context;
      const owner = await sql`
        select pg_get_userbyid(relowner) as owner from pg_class where relname = 'okm_history'`;
      expect(owner[0]).toEqual({ owner: names.mig });
      await deploy(project);
      await migrate(project, ["email", "phone"]);
      expect(await ledgerGrants(context, names.app)).toEqual(READER_GRANTS);
      expect(await restart(context, names.app)).toBe("connected");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a database without the history grant names it at connect, and the next apply or push adds it",
  async () => {
    await appliedWithRoles({}, async (context) => {
      const { project, sql, names } = context;
      await deploy(project);
      await migrate(project, ["email", "phone"]);
      for (const upgrade of [["migrate", "apply"], ["push"]]) {
        await revokeHistory(context);
        const refused = await restart(context, names.app);
        expect(refused).toStartWith(
          'OKM1825 The connected role lacks SELECT (migration_id, step_index, class, catalog_hash) on "public"."okm_history"',
        );
        expect(refused).toContain("Run okm migrate apply");
        expect(refused).not.toContain("behind");
        // Nothing is pending and nothing is planned.
        expect(await okm(project, ...upgrade)).not.toContain("applied ");
        expect(await ledgerGrants(context, names.app)).toEqual(READER_GRANTS);
        expect(await ledgerGrants(context, names.report)).toEqual(READER_GRANTS);
        expect(await restart(context, names.app)).toBe("connected");
      }

      // The statement in the fix works as printed, for a role that is not in the config.
      await revokeHistory(context);
      const fix = /GRANT SELECT .*<role>;/.exec(await restart(context, names.app))?.[0] ?? "";
      await sql.unsafe(fix.replace("<role>", quoteIdent(names.app)));
      expect(await ledgerGrants(context, names.app)).toEqual(READER_GRANTS);
      expect(await restart(context, names.app)).toBe("connected");
    });
  },
  240_000,
);
