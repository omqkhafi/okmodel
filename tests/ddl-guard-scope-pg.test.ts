/**
 * What `guardDdl({ block: Guard.roles, schemas })` refuses and what `enableRls` covers.
 *
 * Every schema change goes through the CLI. Creating an event trigger needs a superuser, so the
 * migration role here is one, and `member` is a plain login that holds it. `outsider` is not a
 * member: it owns what it touches through `owner`, so only the guard can stop it.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import {
  createIsolatedDatabase,
  openPostgres,
  ownerUrl,
} from "../packages/harness/src/postgres.js";
import { linkPackage } from "./closed-loop.js";
import { runOkm } from "./okm-run.js";

const gate = await loadPostgresGate();

const MIGRATOR = "okm_scope_migrator";
const MEMBER = "okm_scope_member";
const OUTSIDER = "okm_scope_outsider";
const OWNER = "okm_scope_owner";

const CONFIG = `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  migrations: "./migrations",
  database: process.env.DATABASE_URL!,
  roles: { migration: { name: "${MIGRATOR}" }, app: { name: "okm_scope_app" } },
});
`;

/** The guard watches `app`. `data` and `fresh` get row security, and are not guarded. */
const TRIGGERS = `triggers: [
    guardDdl({ block: [Guard.roles, Guard.drops, Guard.rewrites], allow: ["migration"], schemas: ["app"] }),
    enableRls({ schemas: ["data", "fresh"] }),
  ]`;

const PRESETS = `import { schema, table, t } from "okmodel/pg";
import { enableRls, guardDdl, Guard } from "okmodel/event";

const orders = table("orders", { id: t.identity(), note: t.text() }, { grants: { app: "write" } });
const scratch = table("scratch", { id: t.identity() });

export default schema({
  tables: [orders, scratch],
  ${TRIGGERS},
});
`;

/** A grant, a revoke, a drop, and a rewrite, for a plain member to apply. */
const CHANGED = `import { schema, table, t } from "okmodel/pg";
import { enableRls, guardDdl, Guard } from "okmodel/event";

const orders = table("orders", { id: t.bigint().primaryKey(), note: t.text(), total: t.integer().nullable() }, { grants: { app: "read" } });

export default schema({
  tables: [orders],
  ${TRIGGERS},
});
`;

/** The functions and triggers the presets made before this change, declared by hand. */
const OLD = `import { schema, sql, table, t } from "okmodel/pg";
import { eventTriggerType, fn, trigger } from "okmodel/fn";
import { guardDdl, Guard } from "okmodel/event";

const orders = table("orders", { id: t.identity(), note: t.text() }, { grants: { app: "write" } });
const scratch = table("scratch", { id: t.identity() });

const manual = fn("okm_guard_manual", {
  returns: eventTriggerType,
  language: "plpgsql",
  searchPath: "pg_catalog, pg_temp",
  body: sql\`begin
  if tg_tag = 'DROP EVENT TRIGGER' then return; end if;
  if not exists (select 1 from pg_event_trigger_ddl_commands() c where c.schema_name in ('app')) then return; end if;
  if exists (select 1 from pg_roles where rolname = session_user and rolsuper) then return; end if;
  if pg_has_role(session_user, '{okm_role:migration}', 'member') then return; end if;
  raise exception 'okm_guard_manual refuses % for %', tg_tag, session_user using errcode = '42501';
end\`,
});
const rls = fn("okm_enable_rls", {
  returns: eventTriggerType,
  language: "plpgsql",
  searchPath: "pg_catalog, pg_temp",
  body: sql\`declare cmd record;
begin
  for cmd in select * from pg_event_trigger_ddl_commands() loop
    if cmd.schema_name in ('data', 'fresh') and cmd.command_tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') then
      execute format('alter table %s enable row level security', cmd.object_identity);
    end if;
  end loop;
end\`,
});

export default schema({
  tables: [orders, scratch],
  functions: [manual, rls],
  triggers: [
    guardDdl({ block: [Guard.drops, Guard.rewrites] }),
    trigger("okm_guard_manual", { kind: "event", event: "ddl_command_end", calls: manual }),
    trigger("okm_enable_rls", { kind: "event", event: "ddl_command_end", tags: ["CREATE TABLE", "CREATE TABLE AS", "SELECT INTO"], calls: rls }),
  ],
});
`;

/** Objects the commands below name. Made by the superuser, which every guard lets through. */
const FIXTURE = [
  `grant create, usage on schema public to ${OWNER}`,
  `create schema app authorization ${OWNER}`,
  `create schema data authorization ${OWNER}`,
  `create schema other authorization ${OWNER}`,
  `set role ${OWNER}`,
  "create table app.t (id int primary key, v text)",
  "create function app.touch() returns trigger language plpgsql as 'begin return new; end'",
  "create trigger touched before insert on app.t for each row execute function app.touch()",
  "create policy seen on app.t using (true)",
  "create table other.t (id int primary key, v text)",
  "create trigger touched before insert on other.t for each row execute function app.touch()",
  "create policy seen on other.t using (true)",
  "create table other.loose (id int)",
  "create table other.parted (id int) partition by list (id)",
  "create table data.parent (id int) partition by list (id)",
  "create table data.open (id int)",
  "alter table data.open disable row level security",
  "reset role",
];

/** A non-member is refused each of these. */
const REFUSED = [
  "grant select on app.t to okm_scope_app",
  "revoke select on app.t from okm_scope_app",
  "grant usage on schema app to okm_scope_app",
  "alter default privileges in schema app grant select on tables to okm_scope_app",
  // PostgreSQL names no object for a grant, so one outside the list is refused too.
  "grant select on other.t to okm_scope_app",
  "drop table app.t",
  "drop schema app cascade",
  "drop trigger touched on app.t",
  "drop policy seen on app.t",
  "alter table app.t drop column v",
  "do $$ begin execute 'drop table app.t'; end $$",
  `drop owned by ${OWNER}`,
  "create table app.more (id int)",
  "create policy more on app.t using (true)",
  "alter policy seen on app.t using (false)",
  "alter table app.t disable trigger touched",
  // Postgres reports the new name alone for these.
  "alter table app.t set schema public",
  "alter table app.t set schema data",
  "alter schema app rename to gone",
  "alter table other.loose set schema app",
];

/** Outside `app`, where Postgres names the schema, a non-member is free. */
const FREE = [
  "create table other.more (id serial primary key, parent int references other.t)",
  "create table if not exists other.t (id int)",
  "create schema if not exists other",
  "alter table other.t add column n int",
  "alter table other.t rename to u",
  "alter table other.loose set schema public",
  "create policy more on other.t using (true)",
  "create trigger more before update on other.t for each row execute function app.touch()",
  "comment on trigger touched on other.t is 'x'",
  "drop trigger touched on other.t",
  "drop policy seen on other.t",
  "alter table other.t drop column v",
  "drop table other.t",
  "create temp table kept (id int); drop table kept",
];

/** Each way a table appears in a listed schema, and the table. */
const COVERED: readonly (readonly [string, string])[] = [
  ["create table data.plain (id int)", "data.plain"],
  ["create table data.copied as select 1 as id", "data.copied"],
  ["select 1 as id into data.selected", "data.selected"],
  ["create schema fresh create table inside (id int)", "fresh.inside"],
  ["create table data.part partition of data.parent for values in (1)", "data.part"],
  [
    "create table data.part_of_other partition of other.parted for values in (1)",
    "data.part_of_other",
  ],
  ["create table data.child (x int) inherits (other.t)", "data.child"],
  ["do $$ begin create table data.from_do (id int); end $$", "data.from_do"],
  [
    "create function public.make() returns void language plpgsql as 'begin create table data.from_fn (id int); end'; select public.make()",
    "data.from_fn",
  ],
  ["alter table other.loose set schema data", "data.loose"],
  ["alter schema other rename to fresh", "fresh.loose"],
];

type Sql = ReturnType<typeof openPostgres>;

type Database = {
  readonly url: string;
  readonly sql: Sql;
  readonly dir: string;
  readonly write: (source: string) => void;
  /** Runs `okm` as `url`'s user, and fails the test with its output when it exits non-zero. */
  readonly must: (argv: readonly string[], url?: string) => Promise<string>;
};

async function onDatabase(source: string, body: (database: Database) => Promise<void>) {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const home = mkdtempSync(join(tmpdir(), "okm-scope-"));
  try {
    // Roles belong to the cluster, so an earlier run may have made them.
    for (const statement of [
      `create role ${MIGRATOR} superuser login password 'okm'`,
      `create role ${MEMBER} login password 'okm'`,
      `create role ${OUTSIDER} login password 'okm'`,
      `create role ${OWNER}`,
      "create role okm_scope_app",
      `grant ${MIGRATOR} to ${MEMBER}`,
      `grant ${OWNER} to ${MEMBER}, ${OUTSIDER}`,
    ]) {
      await sql.unsafe(statement).catch(() => undefined);
    }
    const [current] = await sql<{ name: string }[]>`select current_database() as name`;
    await sql.unsafe(`grant create on database "${String(current?.name)}" to ${OWNER}`);
    await sql.unsafe(`alter schema public owner to ${MIGRATOR}`);
    const dir = join(home, "app");
    mkdirSync(dir);
    linkPackage(home);
    writeFileSync(join(dir, "okmodel.config.ts"), CONFIG);
    const write = (text: string): void => writeFileSync(join(dir, "schema.ts"), text);
    write(source);
    const migrator = ownerUrl(database.url, MIGRATOR);
    await body({
      url: database.url,
      sql,
      dir,
      write,
      async must(argv, url = migrator) {
        const ran = await runOkm(dir, argv, { ...process.env, DATABASE_URL: url, NO_COLOR: "1" });
        if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
        return ran.out;
      },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

/** Both belts pass, so only the role guard and `enableRls` are left to decide. */
async function session(url: string): Promise<Sql> {
  const sql = openPostgres(url);
  await sql.unsafe("set okm.allow_drop = 'true'");
  await sql.unsafe("set okm.allow_rewrite = 'true'");
  return sql;
}

/** Runs one command in a transaction that rolls back. Returns the error, or what `read` saw. */
async function attempt(
  sql: Sql,
  command: string,
  read?: string,
): Promise<{ readonly error: string; readonly rows: readonly Record<string, unknown>[] }> {
  await sql.unsafe("begin");
  try {
    await sql.unsafe(command);
    const rows = read === undefined ? [] : [...(await sql.unsafe(read))];
    return { error: "", rows };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), rows: [] };
  } finally {
    await sql.unsafe("rollback");
  }
}

const rlsOf = (name: string): string =>
  `select relrowsecurity as on from pg_class where oid = '${name}'::regclass`;

/** The boundary and the coverage, as a non-member, a member, and a superuser. */
async function assertGuarded(database: Database): Promise<void> {
  for (const statement of FIXTURE) await database.sql.unsafe(statement);
  const outsider = await session(ownerUrl(database.url, OUTSIDER));
  const member = await session(ownerUrl(database.url, MEMBER));
  const admin = await session(database.url);
  try {
    const open: string[] = [];
    for (const command of REFUSED) {
      const { error } = await attempt(outsider, command);
      if (!error.includes("okm_guard_manual refuses")) open.push(`${command}: ${error}`);
    }
    expect(open).toEqual([]);
    for (const who of [member, admin]) {
      const stopped: string[] = [];
      for (const command of [...REFUSED, ...FREE]) {
        const { error } = await attempt(who, command);
        // `drop owned` also needs the privileges of the owner on every object, which is not the guard.
        if (error.includes("okm_")) stopped.push(`${command}: ${error}`);
      }
      expect(stopped).toEqual([]);
    }
    const stopped: string[] = [];
    for (const command of FREE) {
      const { error } = await attempt(outsider, command);
      if (error !== "") stopped.push(`${command}: ${error}`);
    }
    expect(stopped).toEqual([]);

    for (const who of [outsider, member, admin]) {
      const bare: string[] = [];
      for (const [command, name] of COVERED) {
        const { error, rows } = await attempt(who, command, rlsOf(name));
        if (rows[0]?.["on"] !== true) bare.push(`${command}: ${error || "row security is off"}`);
      }
      expect(bare).toEqual([]);
    }
    // A table that was already there keeps row security off.
    const kept = await attempt(
      outsider,
      "alter table data.open add column n int",
      rlsOf("data.open"),
    );
    expect(kept).toEqual({ error: "", rows: [{ on: false }] });

    // The recovery statement is never refused.
    for (const name of ["okm_guard_manual_drop", "okm_guard_manual_start"]) {
      const { error } = await attempt(admin, `drop event trigger ${name}`);
      expect(error).toBe("");
    }
  } finally {
    await outsider.end({ timeout: 5 });
    await member.end({ timeout: 5 });
    await admin.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "on an empty database the CLI installs the guards, and a member applies under all of them",
  async () => {
    await onDatabase(PRESETS, async (database) => {
      const { sql, url, write, must } = database;
      await must(["generate", "init"]);
      await must(["migrate", "apply"]);
      await must(["check"]);
      await must(["migrate", "verify"]);

      write(CHANGED);
      await must(["generate", "changed", "--ack", "OKM1511=unused"]);
      const member = ownerUrl(url, MEMBER);
      await must(["migrate", "apply", "--allow-protected", "--allow-blocking"], member);
      await must(["check"], member);
      await must(["migrate", "verify"]);
      const [scratch] = await sql<{ name: string | null }[]>`select to_regclass('scratch') as name`;
      expect(scratch?.name).toBeNull();

      await assertGuarded(database);
    });
  },
  300_000,
);

postgresTest(
  gate,
  "a database with the old functions gets the change in its next migration",
  async () => {
    await onDatabase(OLD, async (database) => {
      const { sql, url, dir, write, must } = database;
      await must(["generate", "init"]);
      await must(["migrate", "apply"]);

      // The gaps, on the old functions.
      for (const statement of FIXTURE) await sql.unsafe(statement);
      const outsider = await session(ownerUrl(url, OUTSIDER));
      try {
        for (const command of ["grant select on app.t to okm_scope_app", "drop table app.t"]) {
          expect(await attempt(outsider, command)).toEqual({ error: "", rows: [] });
        }
        const made = await attempt(
          outsider,
          "create schema fresh create table inside (id int)",
          rlsOf("fresh.inside"),
        );
        expect(made.rows).toEqual([{ on: false }]);
      } finally {
        await outsider.end({ timeout: 5 });
      }
      await sql.begin(async (tx) => {
        await tx.unsafe("set local okm.allow_drop = 'true'");
        for (const name of ["app", "data", "other"]) await tx.unsafe(`drop schema ${name} cascade`);
      });

      write(PRESETS);
      await must(["generate", "upgrade"]);
      const folder = join(dir, "migrations");
      const file = readdirSync(folder).find((name) => name.endsWith("upgrade.sql")) ?? "";
      const upgrade = readFileSync(join(folder, file), "utf8");
      for (const name of [
        "okm_guard_manual_drop",
        "okm_guard_manual_start",
        "okm_enable_rls_start",
      ]) {
        expect(upgrade).toContain(`create event trigger "${name}"`);
      }
      await must(["migrate", "apply", "--allow-protected", "--allow-blocking"]);
      await must(["check"]);
      await must(["migrate", "verify"]);

      await assertGuarded(database);
    });
  },
  300_000,
);
