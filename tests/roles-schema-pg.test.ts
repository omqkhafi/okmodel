/**
 * `okm roles apply` gives the migration role `CREATE` on the schema and the app role `USAGE`.
 *
 * It used to create both roles and stop. `okm migrate apply` as the migration login then failed with
 * `permission denied for schema public` (PostgreSQL 15 and later revoke `CREATE` on `public` from
 * PUBLIC), or `permission denied for database` for a `namespace` schema that did not exist.
 *
 * Each case is the closed loop: `roles apply`, `migrate apply` as the migration login, then the app
 * login reads and writes. Ownership moves only for a schema owned by the admin role or by
 * `pg_database_owner`, and only with `--transfer-schema-ownership` or a yes at the terminal.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { quoteIdent } from "../src/dialects/pg/quote.js";
import { OkmError } from "../src/contracts/error.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import type { MigrateConfig } from "../src/tooling/migrate/config.js";
import { run } from "../src/tooling/migrate/commands.js";
import { applyRoles, roleStatus } from "../src/tooling/migrate/roles-cmd.js";
import { beginGrantBatch } from "../src/dialects/pg/role/grant-slot.js";
import { grantSchemaAccess, verify } from "../src/tooling/migrate/roles-schema.js";

const gate = await loadPostgresGate();
const root = join(import.meta.dir, "..");
const PASSWORD = "role-password-role-password-1";

type Admin = "superuser" | "createrole-owner" | "createrole";

type Fixture = {
  readonly database: string;
  readonly cwd: string;
  readonly schema: string;
  readonly mig: string;
  readonly app: string;
  readonly report: string;
  readonly admin: string;
  readonly adminEnv: string;
  readonly migEnv: string;
  readonly appEnv: string;
  readonly superEnv: string;
  /** Superuser connection to the new database. */
  readonly sql: ReturnType<typeof openPostgres>;
  readonly urlAs: (role: string) => string;
};

type Options = {
  readonly admin?: Admin;
  readonly namespace?: string;
  readonly reporting?: boolean;
  /** An identity primary key, so the config namespace holds a sequence grant. */
  readonly identity?: boolean;
  /** Runs as the superuser before `roles apply`. */
  readonly before?: (fixture: Fixture) => Promise<void>;
};

async function withFixture(
  options: Options,
  body: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const kind = options.admin ?? "superuser";
  const database = `okm_rs_${suffix}`;
  const names = {
    mig: `rs_mig_${suffix}`,
    app: `rs_app_${suffix}`,
    report: `rs_rep_${suffix}`,
    admin: `rs_adm_${suffix}`,
  };
  const envs = {
    adminEnv: `OKM_RS_ADMIN_${suffix}`,
    migEnv: `OKM_RS_MIG_${suffix}`,
    appEnv: `OKM_RS_APP_${suffix}`,
    superEnv: `OKM_RS_SUPER_${suffix}`,
  };
  const base = new URL(primaryUrl());
  const urlAs = (role: string): string => {
    const url = new URL(base);
    url.pathname = `/${database}`;
    if (role !== "") {
      url.username = role;
      url.password = role === base.username ? base.password : PASSWORD;
    }
    return url.href;
  };
  const cluster = openPostgres();
  const cwd = mkdtempSync(join(tmpdir(), "okm-roles-schema-"));
  let sql: ReturnType<typeof openPostgres> | undefined;
  try {
    if (kind !== "superuser") {
      await cluster.unsafe(
        `create role ${names.admin} login password '${PASSWORD}' createrole nosuperuser`,
      );
    }
    await cluster.unsafe(
      `create database ${database}${kind === "createrole-owner" ? ` owner ${names.admin}` : ""}`,
    );
    sql = openPostgres(urlAs(base.username));
    process.env[envs.superEnv] = urlAs(base.username);
    process.env[envs.adminEnv] = kind === "superuser" ? urlAs(base.username) : urlAs(names.admin);
    process.env[envs.migEnv] = urlAs(names.mig);
    process.env[envs.appEnv] = urlAs(names.app);
    const schema = options.namespace ?? "public";
    writeFileSync(
      join(cwd, "schema.ts"),
      [
        `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
        `export const app = schema({ tables: [table("people", { ${options.identity === true ? "id: t.identity(), " : ""}email: t.text() })] });`,
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(cwd, "okmodel.config.ts"),
      [
        `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
        "export default defineConfig({",
        '  schema: "./schema.ts",',
        `  database: ${JSON.stringify(urlAs(base.username))},`,
        options.namespace === undefined ? "" : `  namespace: ${JSON.stringify(options.namespace)},`,
        "  roles: {",
        `    migration: { name: ${JSON.stringify(names.mig)}, env: ${JSON.stringify(envs.migEnv)} },`,
        `    app: { name: ${JSON.stringify(names.app)}, env: ${JSON.stringify(envs.appEnv)} },`,
        options.reporting === true
          ? `    reporting: { name: ${JSON.stringify(names.report)} },`
          : "",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    const fixture: Fixture = { database, cwd, schema, ...names, ...envs, sql, urlAs };
    await options.before?.(fixture);
    // A schema grant that an earlier test file remembered in this process would change the plan.
    beginGrantBatch({});
    await run(["generate", "init"], { cwd, stdout: () => undefined });
    await body(fixture);
  } finally {
    await sql?.end({ timeout: 5 });
    for (const name of Object.values(envs)) delete process.env[name];
    rmSync(cwd, { recursive: true, force: true });
    await cluster.unsafe(`drop database if exists ${database} with (force)`);
    for (const role of [names.mig, names.app, names.report, names.admin, `rs_third_${suffix}`]) {
      await cluster.unsafe(`drop role if exists ${role}`);
    }
    await cluster.end({ timeout: 5 });
  }
}

async function command(fixture: Fixture, argv: readonly string[]): Promise<string> {
  let out = "";
  await run([...argv], { cwd: fixture.cwd, stdout: (text) => (out += text) });
  return out;
}

function rolesApply(
  fixture: Fixture,
  flags: readonly string[] = [],
  env?: string,
): Promise<string> {
  return command(fixture, ["roles", "apply", "--admin-env", env ?? fixture.adminEnv, ...flags]);
}

/** `migrate apply` as the migration login, then the app login writes and reads. */
async function loopCloses(fixture: Fixture): Promise<void> {
  await command(fixture, ["migrate", "apply"]);
  const app = openPostgres(fixture.urlAs(fixture.app));
  try {
    const table = `${quoteIdent(fixture.schema)}.people`;
    await app.unsafe(`insert into ${table} (email) values ('a@example.com')`);
    const rows = await app.unsafe(`select email from ${table}`);
    expect(rows.map((row) => row.email)).toEqual(["a@example.com"]);
  } finally {
    await app.end({ timeout: 5 });
  }
}

async function schemaOwner(fixture: Fixture): Promise<string> {
  const rows = await fixture.sql<{ owner: string }[]>`
    select pg_get_userbyid(nspowner)::text as owner from pg_namespace where nspname = ${fixture.schema}`;
  return rows[0]?.owner ?? "";
}

async function schemaAcl(fixture: Fixture): Promise<string> {
  const rows = await fixture.sql<{ acl: string | null }[]>`
    select nspacl::text as acl from pg_namespace where nspname = ${fixture.schema}`;
  return rows[0]?.acl ?? "";
}

async function roleExists(fixture: Fixture, name: string): Promise<boolean> {
  const rows = await fixture.sql`select 1 from pg_roles where rolname = ${name}`;
  return rows.length > 0;
}

async function failure(work: Promise<unknown>): Promise<Error & { readonly code?: string }> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("expected a failure");
}

/** A failure that is an `OkmError`, so its code is the contract. */
async function okmFailure(work: Promise<unknown>): Promise<OkmError> {
  const error = await failure(work);
  expect(error).toBeInstanceOf(OkmError);
  return error as OkmError;
}

postgresTest(
  gate,
  "public schema, admin is a superuser: roles apply, migrate apply, then the app login works",
  async () => {
    await withFixture({}, async (fixture) => {
      const text = await rolesApply(fixture);
      expect(text).toContain(`schema public: granted ${fixture.mig} USAGE, CREATE`);
      expect(text).toContain(`schema public: granted ${fixture.app} USAGE`);
      // No terminal and no flag: ownership stays, and the text names what remains and the command.
      expect(await schemaOwner(fixture)).toBe("pg_database_owner");
      expect(text).toContain(`owned by pg_database_owner, not by ${fixture.mig}`);
      expect(text).toContain(
        `okm roles apply --admin-env ${fixture.adminEnv} --transfer-schema-ownership`,
      );
      await loopCloses(fixture);
      const again = await rolesApply(fixture);
      expect(again).toContain(`${fixture.mig} has USAGE, CREATE and ${fixture.app} has USAGE`);
      expect(again).not.toContain("granted");
      const config = { namespace: undefined, roles: roleSet(fixture) } as unknown as MigrateConfig;
      const status = await roleStatus(config, fixture.urlAs(fixture.mig));
      const mine = status.rows.find((row) => row.name === fixture.mig);
      expect(mine?.schema).toEqual({
        name: "public",
        owner: "pg_database_owner",
        privileges: ["USAGE", "CREATE"],
      });
      expect(status.rows.find((row) => row.name === fixture.app)?.schema?.privileges).toEqual([
        "USAGE",
      ]);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "custom namespace, admin is a superuser: the schema is created owned by the migration role",
  async () => {
    await withFixture({ namespace: "okm_rs_ns" }, async (fixture) => {
      const text = await rolesApply(fixture);
      expect(text).toContain(`schema okm_rs_ns: created, owned by ${fixture.mig}`);
      expect(await schemaOwner(fixture)).toBe(fixture.mig);
      await loopCloses(fixture);
      // The migration role holds no CREATE on the database, and a schema that exists needs none.
      const held = await fixture.sql`
        select has_database_privilege(${fixture.mig}, current_database(), 'CREATE') as held`;
      expect(held[0]?.held).toBe(false);
      expect(await rolesApply(fixture)).toContain(`${fixture.app} has USAGE`);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "admin is CREATEROLE and owns the database: public and a custom namespace both close the loop",
  async () => {
    await withFixture({ admin: "createrole-owner" }, async (fixture) => {
      const text = await rolesApply(fixture);
      expect(text).toContain(`granted ${fixture.mig} USAGE, CREATE`);
      await loopCloses(fixture);
    });
    await withFixture({ admin: "createrole-owner", namespace: "okm_rs_ns" }, async (fixture) => {
      expect(await rolesApply(fixture)).toContain(`created, owned by ${fixture.mig}`);
      await loopCloses(fixture);
    });
  },
  180_000,
);

postgresTest(
  gate,
  "--transfer-schema-ownership moves a pg_database_owner schema, and a reporting role then applies",
  async () => {
    await withFixture({ reporting: true }, async (fixture) => {
      const text = await rolesApply(fixture, ["--transfer-schema-ownership"]);
      expect(text).toContain(`schema public: owner pg_database_owner -> ${fixture.mig}`);
      expect(text).not.toContain("remaining");
      expect(await schemaOwner(fixture)).toBe(fixture.mig);
      await loopCloses(fixture);
      const reads = await fixture.sql`
        select has_table_privilege(${fixture.report}, 'public.people', 'SELECT') as ok`;
      expect(reads[0]?.ok).toBe(true);
      // PostgreSQL wants CREATE on the database for the new owner. It is not left behind.
      const held = await fixture.sql`
        select has_database_privilege(${fixture.mig}, current_database(), 'CREATE') as held`;
      expect(held[0]?.held).toBe(false);
    });
    await withFixture({ admin: "createrole-owner", reporting: true }, async (fixture) => {
      await rolesApply(fixture, ["--transfer-schema-ownership"]);
      expect(await schemaOwner(fixture)).toBe(fixture.mig);
      await loopCloses(fixture);
    });
  },
  180_000,
);

postgresTest(
  gate,
  "without ownership a reporting role fails with OKM1825, and roles apply said what to run",
  async () => {
    await withFixture({ reporting: true }, async (fixture) => {
      const text = await rolesApply(fixture);
      expect(text).toContain("fail with OKM1825");
      expect(text).toContain("--transfer-schema-ownership");
      const error = await okmFailure(command(fixture, ["migrate", "apply"]));
      expect(error.code).toBe("OKM1825");
      await rolesApply(fixture, ["--transfer-schema-ownership"]);
      await loopCloses(fixture);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a terminal is asked before ownership moves: no leaves it, yes moves it",
  async () => {
    await withFixture({ reporting: true }, async (fixture) => {
      const questions: string[] = [];
      const config = {
        namespace: undefined,
        roles: roleSet(fixture, true),
      } as unknown as MigrateConfig;
      const declined = await applyRoles(config, fixture.adminEnv, {}, true, async (question) => {
        questions.push(question);
        return "n";
      });
      expect(questions).toHaveLength(1);
      expect(questions[0]).toContain("pg_database_owner");
      expect(questions[0]).toContain("OKM1825");
      expect(declined).toContain("--transfer-schema-ownership");
      expect(await schemaOwner(fixture)).toBe("pg_database_owner");
      const accepted = await applyRoles(config, fixture.adminEnv, {}, true, async () => "y");
      expect(accepted).toContain(`owner pg_database_owner -> ${fixture.mig}`);
      expect(await schemaOwner(fixture)).toBe(fixture.mig);
      await loopCloses(fixture);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "admin is CREATEROLE and not the owner: nothing it cannot grant is claimed, and the printed grants finish the job",
  async () => {
    await withFixture({ admin: "createrole" }, async (fixture) => {
      const text = await rolesApply(fixture);
      expect(text).toContain(`created ${fixture.mig}`);
      expect(text).toContain(`${fixture.admin} cannot grant on it`);
      expect(text).toContain(`GRANT USAGE, CREATE ON SCHEMA "public" TO "${fixture.mig}";`);
      expect(text).not.toContain("granted");
      expect(await schemaOwner(fixture)).toBe("pg_database_owner");
      const denied = await failure(command(fixture, ["migrate", "apply"]));
      expect(denied.message).toMatch(/permission denied for schema public/);
      // The flag cannot be honoured by this login. It is refused before another role is touched.
      const refused = await okmFailure(rolesApply(fixture, ["--transfer-schema-ownership"]));
      expect(refused.code).toBe("OKM1914");
      expect(refused.message).toContain("Nothing was changed");
      // The same command with a superuser admin is what the text asks for.
      await rolesApply(fixture, [], fixture.superEnv);
      await loopCloses(fixture);
    });
    await withFixture({ admin: "createrole", namespace: "okm_rs_ns" }, async (fixture) => {
      const text = await rolesApply(fixture);
      expect(text).toContain(`${fixture.admin} cannot create schemas`);
      expect(text).toContain(`CREATE SCHEMA "okm_rs_ns" AUTHORIZATION "${fixture.mig}";`);
      await rolesApply(fixture, [], fixture.superEnv);
      await loopCloses(fixture);
    });
  },
  180_000,
);

postgresTest(
  gate,
  "a schema already owned by the migration role is left as it is",
  async () => {
    await withFixture(
      {
        before: async (fixture) => {
          await fixture.sql.unsafe(`create role ${fixture.mig} login password '${PASSWORD}'`);
          await fixture.sql.unsafe(`create role ${fixture.app} login password '${PASSWORD}'`);
          await fixture.sql.unsafe(`alter schema public owner to ${fixture.mig}`);
        },
      },
      async (fixture) => {
        const text = await rolesApply(fixture, ["--transfer-schema-ownership"]);
        expect(text).toContain(`exists ${fixture.mig}`);
        expect(text).toContain(`schema public: granted ${fixture.app} USAGE`);
        expect(text).not.toContain(`granted ${fixture.mig}`);
        expect(text).not.toContain("->");
        expect(text).not.toContain("remaining");
        expect(await schemaOwner(fixture)).toBe(fixture.mig);
        await loopCloses(fixture);
        const held = await fixture.sql`
          select has_database_privilege(${fixture.mig}, current_database(), 'CREATE') as held`;
        expect(held[0]?.held).toBe(false);
      },
    );
  },
  120_000,
);

postgresTest(
  gate,
  "a schema owned by a third role is refused and nothing changes",
  async () => {
    let third = "";
    await withFixture(
      {
        before: async (fixture) => {
          third = fixture.mig.replace("rs_mig_", "rs_third_");
          await fixture.sql.unsafe(`create role ${third} nologin`);
          await fixture.sql.unsafe(`alter schema public owner to ${third}`);
        },
      },
      async (fixture) => {
        const before = await schemaAcl(fixture);
        const text = await rolesApply(fixture);
        expect(text).toContain(`schema public: owned by ${third}`);
        expect(text).toContain("Left unchanged");
        expect(text).toContain(`Run as ${third} or a superuser`);
        expect(await schemaOwner(fixture)).toBe(third);
        expect(await schemaAcl(fixture)).toBe(before);
        // Asking for the move explicitly is refused before any role is created.
        await fixture.sql.unsafe(`drop role ${fixture.mig}`);
        await fixture.sql.unsafe(`drop role ${fixture.app}`);
        const refused = await okmFailure(rolesApply(fixture, ["--transfer-schema-ownership"]));
        expect(refused.code).toBe("OKM1914");
        expect(refused.message).toContain(`owned by ${third}`);
        expect(await roleExists(fixture, fixture.mig)).toBe(false);
        expect(await roleExists(fixture, fixture.app)).toBe(false);
        expect(await schemaOwner(fixture)).toBe(third);
        expect(await schemaAcl(fixture)).toBe(before);
      },
    );
  },
  120_000,
);

postgresTest(
  gate,
  "a grant that is not in place after roles apply is OKM1825",
  async () => {
    await withFixture({}, async (fixture) => {
      await fixture.sql.unsafe(`create role ${fixture.mig} nologin`);
      await fixture.sql.unsafe(`create role ${fixture.app} nologin`);
      const pool = open({ url: fixture.urlAs(""), max: 1 });
      try {
        const request = {
          schema: "public",
          migrate: fixture.mig,
          app: fixture.app,
          transfer: false,
          terminal: false,
          adminEnv: fixture.adminEnv,
        };
        const error = await okmFailure(
          verify(pool, request, { migrate: ["CREATE"], app: true, owner: false }),
        );
        expect(error.code).toBe("OKM1825");
        expect(error.message).toContain(`${fixture.mig} CREATE`);
        expect(error.message).toContain(`${fixture.app} USAGE`);
        await fixture.sql.unsafe(`grant create on schema public to ${fixture.mig}`);
        await fixture.sql.unsafe(`grant usage on schema public to ${fixture.app}`);
        await verify(pool, request, { migrate: ["CREATE"], app: true, owner: false });
      } finally {
        await pool.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a failed ownership move leaves no CREATE on the database, with and without a reserved connection",
  async () => {
    for (const reserved of [true, false]) {
      await withFixture(
        {
          before: async (fixture) => {
            await fixture.sql.unsafe(`create role ${fixture.mig} nologin`);
            await fixture.sql.unsafe(`create role ${fixture.app} nologin`);
            // A real refusal of the ALTER, after the GRANT has been accepted.
            await fixture.sql.unsafe(`
              create function okm_rs_refuse() returns event_trigger language plpgsql
              as $$ begin raise exception 'ALTER SCHEMA refused for the test'; end $$;
              create event trigger okm_rs_refuse on ddl_command_start
                when tag in ('ALTER SCHEMA') execute function okm_rs_refuse();
            `);
          },
        },
        async (fixture) => {
          const real = open({ url: fixture.urlAs(""), max: 1 });
          const sent: string[] = [];
          const pool: DriverPool = {
            ...real,
            execute: (text, params, options) => {
              sent.push(text);
              return real.execute(text, params, options);
            },
          };
          if (!reserved) delete pool.reserve;
          try {
            const failed = await failure(
              grantSchemaAccess(pool, {
                schema: "public",
                migrate: fixture.mig,
                app: fixture.app,
                transfer: true,
                terminal: false,
                adminEnv: fixture.adminEnv,
              }),
            );
            expect(failed.message).toContain("ALTER SCHEMA refused for the test");
            // Without a reserved connection the GRANT really did commit, then the REVOKE took it back.
            const grant = sent.findIndex((sql) => /^grant create on database/i.test(sql));
            const revoke = sent.findIndex((sql) => /^revoke create on database/i.test(sql));
            if (reserved) expect(grant).toBe(-1);
            else expect(revoke).toBeGreaterThan(grant);
            expect(grant === -1).toBe(reserved);
            const held = await fixture.sql`
              select has_database_privilege(${fixture.mig}, current_database(), 'CREATE') as held`;
            expect(held[0]?.held).toBe(false);
            expect(await schemaOwner(fixture)).toBe("pg_database_owner");
          } finally {
            await real.close();
          }
        },
      );
    }
  },
  120_000,
);

postgresTest(
  gate,
  "check is clean after roles apply when a non-superuser owns the schema",
  async () => {
    await withFixture(
      { admin: "createrole-owner", namespace: "okm_rs_ns", identity: true },
      async (fixture) => {
        await rolesApply(fixture);
        await command(fixture, ["migrate", "apply"]);
        const checked = await command(fixture, ["check"]);
        expect(checked).not.toContain("differs from the schema");
        expect(checked).not.toMatch(/revoke |^grant /m);
        expect(checked.endsWith("ok\n")).toBe(true);
        const sequence = `${quoteIdent(fixture.schema)}.${quoteIdent("people_id_seq")}`;
        await fixture.sql.unsafe(
          `grant update on sequence ${sequence} to ${quoteIdent(fixture.app)}`,
        );
        const sequenceDrift = await okmFailure(command(fixture, ["check"]));
        expect(sequenceDrift.code).toBe("OKM1520");
        expect(sequenceDrift.message).toContain(
          `revoke update on sequence ${sequence} from ${quoteIdent(fixture.app)}`,
        );
        expect(sequenceDrift.message).not.toContain("revoke usage on schema");
        await fixture.sql.unsafe(
          `revoke update on sequence ${sequence} from ${quoteIdent(fixture.app)}`,
        );
        await fixture.sql.unsafe(
          `grant create on schema ${quoteIdent(fixture.schema)} to ${quoteIdent(fixture.app)}`,
        );
        const createDrift = await okmFailure(command(fixture, ["check"]));
        expect(createDrift.code).toBe("OKM1520");
        expect(createDrift.message).toContain(
          `revoke create on schema ${quoteIdent(fixture.schema)} from ${quoteIdent(fixture.app)}`,
        );
        expect(createDrift.message).not.toContain("revoke usage on schema");
      },
    );
    await withFixture({ admin: "createrole-owner" }, async (fixture) => {
      const applied = await rolesApply(fixture);
      expect(applied).toContain(`granted ${fixture.mig} USAGE, CREATE`);
      expect(await schemaOwner(fixture)).toBe("pg_database_owner");
      await command(fixture, ["migrate", "apply"]);
      const checked = await command(fixture, ["check"]);
      expect(checked).not.toContain("revoke usage on schema");
      expect(checked).not.toContain("revoke create on schema");
      expect(checked.endsWith("ok\n")).toBe(true);
    });
  },
  180_000,
);

function roleSet(fixture: Fixture, reporting = false): MigrateConfig["roles"] {
  return {
    migration: { name: fixture.mig, env: fixture.migEnv },
    app: { name: fixture.app, env: fixture.appEnv },
    ...(reporting ? { reporting: { name: fixture.report } } : {}),
  };
}
