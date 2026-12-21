/**
 * A table's `namespace` option: one schema, one config, one ledger across schemas.
 *
 * The tables of one declared schema live in `public` and in `oke_console`. One config places
 * them, one ledger records them, and `check`, `verify`, and `pull` read both namespaces.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import "../src/dialects/pg/policy.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import { index, schema as buildSchema, t, table } from "../src/dialects/pg/index.js";
import { external } from "../src/dialects/pg/external.js";
import { schemaTables } from "../src/runtime/validate/tables.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const accounts = (extra = "") =>
  `const accounts = table("accounts", { id: t.identity(), name: t.text() }${extra});`;

/** Two namespaces, a foreign key across them, an index, and a policy. */
function two(options = `{ namespace: "oke_console" }`, grants = ""): string {
  return `import { index, schema, table, t } from "okmodel/pg";

${accounts(grants === "" ? "" : `, { grants: { app: "read", reader: "read" } }`)}
const events = table("engine_events", {
  id: t.identity(),
  account_id: t.bigint().references("accounts"),
  kind: t.text(),
}, ${options});

export default schema({ tables: [accounts, events] });
`;
}

const WITH_OPTIONS = (namespace: string): string =>
  `{ namespace: "${namespace}", indexes: (c) => [index(c.kind)], policies: () => ({ own: { using: true } }) }`;

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe<Record<string, unknown>[]>(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function where(url: string, name: string): Promise<string[]> {
  const rows = await query(
    url,
    `select n.nspname as s from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relname = '${name}' and c.relkind = 'r' order by 1`,
  );
  return rows.map((r) => String(r.s));
}

async function must(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

async function withDatabase<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const database = await createIsolatedDatabase();
  try {
    return await fn(database.url);
  } finally {
    await database.close();
  }
}

const DOCS_ROLES = `roles: {
    migration: { name: "okm_docs_migrator" },
    app: { name: "okm_docs_app" },
    reporting: { name: "okm_docs_reporting" },
    reader: { name: "okm_docs_reader" },
  }`;

/** The docs roles, the public schema handed to the migrator, and the extra schemas it may create in. */
async function prepareRoles(url: string, schemas: readonly string[] = []): Promise<void> {
  const sql = openPostgres(url);
  try {
    for (const role of ["migrator", "app", "reporting", "reader"]) {
      await sql.unsafe(`create role okm_docs_${role}`).catch(() => undefined);
    }
    await sql.unsafe("alter schema public owner to okm_docs_migrator");
    for (const name of schemas)
      await sql.unsafe(`create schema ${name} authorization okm_docs_migrator`);
    // `create schema if not exists` asks for CREATE on the database even when the schema exists.
    await sql
      .unsafe("grant create on database current_database() to okm_docs_migrator")
      .catch(async () => {
        const name =
          (await sql.unsafe<{ name: string }[]>("select current_database() as name"))[0]?.name ??
          "";
        await sql.unsafe(`grant create on database "${name}" to okm_docs_migrator`);
      });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "the closed loop passes with a table in another namespace, and pull round-trips the option",
  async () => {
    await withDatabase(async (url) => {
      const outcome = await closedLoop(two(), url, {
        pullArgs: ["--namespace", "public", "--namespace", "oke_console"],
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      const pulled = Object.entries(outcome.pulled).find(([path]) =>
        path.includes("engine_events"),
      );
      expect(pulled?.[1]).toContain(`namespace: "oke_console"`);
      const accountsFile = Object.entries(outcome.pulled).find(([path]) =>
        path.includes("accounts"),
      );
      expect(accountsFile?.[1]).not.toContain("namespace:");
    });
  },
  300_000,
);

postgresTest(
  gate,
  "one ledger, a cross-namespace key, rows, and the app role refused the namespace it has no grants in",
  async () => {
    await withDatabase(async (url) => {
      await prepareRoles(url, ["oke_console"]);
      const source = `import { schema, table, t } from "okmodel/pg";

const accounts = table("accounts", { id: t.identity(), name: t.text() }, { grants: { app: "read", reader: "read" } });
const events = table("engine_events", {
  id: t.identity(),
  account_id: t.bigint().references("accounts"),
  kind: t.text(),
}, { namespace: "oke_console", grants: { app: [], reader: "read" } });

export default schema({ tables: [accounts, events] });
`;
      await withLoopProject(
        url,
        source,
        async (project) => {
          for (const argv of [
            ["generate", "init"],
            ["migrate", "apply"],
            ["check"],
            ["migrate", "verify"],
          ]) {
            await must(project, ...argv);
          }
          await query(url, "insert into public.accounts (name) values ('a')");
          await query(
            url,
            "insert into oke_console.engine_events (account_id, kind) values (1, 'boot')",
          );
          await expect(
            query(url, "insert into oke_console.engine_events (account_id, kind) values (99, 'x')"),
          ).rejects.toThrow();

          // One ledger: the four tables exist only beside the catalog namespace.
          const ledger = await query(
            url,
            `select n.nspname as s, c.relname as r from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where c.relname in ('okm_meta','okm_history','okm_steps','okm_backfill') and c.relkind = 'r'`,
          );
          expect(new Set(ledger.map((r) => r.s))).toEqual(new Set(["public"]));

          // USAGE follows the namespace of the grants.
          const usage = await query(
            url,
            `select has_schema_privilege('okm_docs_app', 'oke_console', 'USAGE') as app,
                  has_schema_privilege('okm_docs_reader', 'oke_console', 'USAGE') as reader`,
          );
          expect(usage[0]).toEqual({ app: false, reader: true });
          const message = await query(
            url,
            "set role okm_docs_app; select 1 from oke_console.engine_events",
          ).then(
            () => "",
            (error: Error) => error.message,
          );
          expect(message).toContain("permission denied for schema oke_console");
        },
        DOCS_ROLES,
      );
    });
  },
  300_000,
);

postgresTest(
  gate,
  "moving a table between namespaces keeps its rows, indexes, and policies",
  async () => {
    await withDatabase(async (url) => {
      await query(
        url,
        "do $$ begin create role app nologin; exception when duplicate_object then null; end $$",
      );
      await query(url, "create schema if not exists oke_console");
      await withLoopProject(url, two(WITH_OPTIONS("oke_console")), async (project) => {
        await must(project, "generate", "init", "--ack", "OKM1550=test");
        await must(project, "migrate", "apply");
        await query(url, "insert into public.accounts (name) values ('a')");
        await query(
          url,
          "insert into oke_console.engine_events (account_id, kind) values (1, 'boot')",
        );
        expect(await where(url, "engine_events")).toEqual(["oke_console"]);

        project.write(two(WITH_OPTIONS("engine")));
        await must(project, "generate");
        const generated = readFileSync(
          join(project.dir, "migrations", "0002_migration.sql"),
          "utf8",
        );
        expect(generated).toContain("-- kind: set-table-schema");
        expect(generated).toContain(
          `alter table "oke_console"."engine_events" set schema "engine"`,
        );
        expect(generated).not.toMatch(/drop table|create table/i);
        await must(project, "migrate", "apply");
        expect(await where(url, "engine_events")).toEqual(["engine"]);
        const rows = await query(url, "select kind from engine.engine_events");
        expect(rows).toEqual([{ kind: "boot" }]);
        const indexes = await query(
          url,
          "select schemaname as s from pg_indexes where tablename = 'engine_events' and indexname = 'engine_events_kind_idx'",
        );
        expect(indexes.map((r) => r.s)).toEqual(["engine"]);
        const policies = await query(
          url,
          "select schemaname as s from pg_policies where tablename = 'engine_events'",
        );
        expect(policies.map((r) => r.s)).toEqual(["engine"]);
        await must(project, "check");
        await must(project, "migrate", "verify");
        // The old namespace is never dropped.
        const old = await query(
          url,
          "select 1 as one from pg_namespace where nspname = 'oke_console'",
        );
        expect(old.length).toBe(1);
      });
    });
  },
  300_000,
);

postgresTest(
  gate,
  "a connection with only public on the search path reads and writes both namespaces",
  async () => {
    await withDatabase(async (url) => {
      await withLoopProject(url, two(), async (project) => {
        await must(project, "generate", "init");
        await must(project, "migrate", "apply");
        await must(project, "build");
        const built = (await import(`${project.dir}/schema.ts`)) as { default: never };
        type Db = {
          accounts: { insert(row: object): Promise<{ id: number }> };
          engine_events: {
            insert(row: object): Promise<unknown>;
            find(options: object): Promise<readonly { kind: string }[]>;
          };
          close(): Promise<void>;
        };
        // Nothing but `public` is on the search path: every table is printed with its namespace.
        const db = connect(url, {
          schema: built.default,
          catalogDir: join(project.dir, ".okm"),
          max: 1,
          searchPath: "public",
        }) as unknown as Db;
        try {
          const account = await db.accounts.insert({ name: "x" });
          await db.engine_events.insert({ account_id: account.id, kind: "boot" });
          expect((await db.engine_events.find({ limit: 10 })).map((row) => row.kind)).toEqual([
            "boot",
          ]);
        } finally {
          await db.close();
        }
      });
    });
  },
  300_000,
);

postgresTest(
  gate,
  "adopting two configs: the merged config baselines and plans no create statement",
  async () => {
    await withDatabase(async (url) => {
      // Two configs built it: public with its ledger, and oke_console with its own.
      await query(url, "create schema oke_console");
      await query(
        url,
        "create table public.accounts (id bigint generated always as identity primary key, name text not null)",
      );
      await query(
        url,
        `create table oke_console.engine_events (id bigint generated always as identity primary key,
           account_id bigint not null references public.accounts (id), kind text not null)`,
      );
      await withLoopProject(url, two(), async (project) => {
        await must(project, "generate", "init");
        await must(project, "migrate", "baseline");
        const status = await project.run("check");
        expect(status.out).not.toMatch(/create table/i);
        expect(status.status).toBe(0);
      });
    });
  },
  300_000,
);

postgresTest(
  gate,
  "a declared namespace that holds another catalog's okm_meta is refused at apply",
  async () => {
    await withDatabase(async (url) => {
      await query(url, "create schema oke_console");
      await query(url, "create table oke_console.okm_meta (k text)");
      await withLoopProject(url, two(), async (project) => {
        await must(project, "generate", "init");
        const ran = await project.run("migrate", "apply");
        expect(ran.status).not.toBe(0);
        expect(ran.out).toContain("OKM1826");
      });
    });
  },
  300_000,
);

postgresTest(
  gate,
  "roles status and apply cover the extra namespace",
  async () => {
    await withDatabase(async (url) => {
      await prepareRoles(url, ["oke_console"]);
      await withLoopProject(
        url,
        two(),
        async (project) => {
          await must(project, "generate", "init");
          await must(project, "migrate", "apply");
          const status = await project.run("roles", "status");
          expect(status.out).toContain("oke_console");
        },
        DOCS_ROLES,
      );
    });
  },
  300_000,
);

test("schemaTables exposes namespace only when the table sets it", () => {
  const plain = table("plain_rows", { id: t.identity() });
  const placed = table("placed_rows", { id: t.identity() }, { namespace: "oke_console" });
  const tables = schemaTables(buildSchema({ tables: [plain, placed] })) as unknown as Record<
    string,
    object
  >;
  expect("namespace" in (tables.plain_rows ?? {})).toBe(false);
  expect((tables.placed_rows as { namespace?: string }).namespace).toBe("oke_console");
});

test("the option is refused when it is not an identifier, a template, or on external()", () => {
  for (const bad of [
    "",
    "has space\n",
    "x".repeat(64),
    "pg_hidden",
    "{tenant}",
    3 as unknown as string,
  ]) {
    expect(() => table("bad_rows", { id: t.identity() }, { namespace: bad })).toThrow(
      expect.objectContaining({ code: "OKM1120" }),
    );
  }
  const base = table("ext_rows", { id: t.identity() }, { namespace: "oke_console" });
  expect(() => external(base)).toThrow(expect.objectContaining({ code: "OKM1120" }));
});

test("the catalog hash of a schema without the option is the one origin/main computed", () => {
  const accountsTable = table("accounts", { id: t.identity(), name: t.text() });
  const eventsTable = table(
    "events",
    { id: t.identity(), account_id: t.bigint().references("accounts"), kind: t.text() },
    { indexes: (c) => [index(c.kind)], policies: () => ({ own: { using: true } }) },
  );
  const hash = catalogHash(buildSchema({ tables: [accountsTable, eventsTable] }).catalog);
  // Computed on origin/main before the option existed.
  expect(hash).toBe("2770571548aff3998afba8348e9ca14327701d650aaeb92f4328febb59960ef1");
});
