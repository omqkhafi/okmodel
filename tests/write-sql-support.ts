/**
 * The database of the `writeSql()` tests: a `docs` table two tenants share, an audit trigger, and a
 * login that is a member of the role it works as.
 */

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { attachRoles } from "../src/dialects/pg/role/index.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { keyRows } from "../src/runtime/session/signed.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const KEY = "write-sql-test-key-0123456789abcdefghijk";
const PASSWORD = "writesqlpw";

/** A table of its own per schema: a tenancy keeps what it added on the table. */
const docs = () => table("docs", { id: t.integer().primaryKey(), title: t.text() });
const tenancy = () => rlsTenancy({ key: "tenantId", type: "text" });
const hatches = { by: "kind", trusted: ["operator"] } as const;

/** The two sessions a console may have. `actor` is how a trigger reads the operator. */
export const MODES = {
  plain: {
    actor: "current_setting('app.user_id', true)",
    session: (role: string) =>
      sessionSettings(
        {
          kind: { name: "app.kind", type: "text" },
          userId: { name: "app.user_id", type: "text" },
        },
        { role, hatches },
      ),
    schema: (session: any) =>
      schema({ casing: "snake", tenancy: tenancy(), session, tables: [docs()] }),
  },
  signed: {
    actor: "okm_ctx_user_id()",
    session: (role: string) =>
      sessionSettings(
        { kind: { type: "text" }, userId: { type: "text" } },
        { role, hatches, signed: { keys: [KEY], maxAge: "30s" } },
      ),
    schema: (session: any) =>
      schema({ casing: "snake", tenancy: tenancy(), session, tables: [docs()] }),
  },
} as const;

/** One installed database. */
export type Installed = {
  /** URL of the application login, which is a member of `role` and owns nothing. */
  readonly url: string;
  /** Options `connect` takes, `writeSql` included. */
  readonly options: { readonly schema: any; readonly session: any; readonly writeSql: true };
  readonly login: string;
  readonly role: string;
  /** Runs SQL as the superuser. */
  readonly admin: (sql: string) => Promise<any>;
};

/** Rows 1 to 3 belong to acme, 4 to beta. */
export const SEED = [
  ["1", "acme", "one"],
  ["2", "acme", "two"],
  ["3", "acme", "three"],
  ["4", "beta", "four"],
];

/** Runs `body` on a fresh database of one mode, and drops its roles. */
export async function withConsole(
  mode: keyof typeof MODES,
  body: (db: Installed) => Promise<void>,
): Promise<void> {
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const [mig, role, login] = [`wmig_${id}`, `wrole_${id}`, `wlogin_${id}`];
  const { actor, session: open, schema: build } = MODES[mode];
  const session = open(role);
  const built = build(session);
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  try {
    await admin.unsafe(`create role ${mig} nologin`);
    await admin.unsafe(`create role ${role} nologin`);
    await admin.unsafe(`create role ${login} login password '${PASSWORD}'`);
    await admin.unsafe(`grant ${role} to ${login}`);
    const plan = planMigration({
      before: schema({ tables: [] }).catalog,
      after: attachRoles(
        built.catalog,
        { migration: { name: mig }, app: { name: role } },
        [],
        new Map(),
      ),
      name: "init",
    });
    for (const step of plan.steps) {
      if (!/^\s*create role/i.test(step.sql)) await admin.unsafe(step.sql);
    }
    if (mode === "signed") {
      for (const sql of sessionKeySql("public", keyRows([KEY]))) await admin.unsafe(sql);
    }
    for (const sql of [
      `insert into docs (id, tenant_id, title) values ${SEED.map(([a, b, c]) => `(${a}, '${b}', '${c}')`).join(", ")}`,
      "create table audit (id serial, who text, op text)",
      `create function audit_docs() returns trigger language plpgsql as $$ begin
         insert into audit (who, op) values (${actor}, tg_op); perform pg_notify('docs_changed', tg_op); return null; end $$`,
      "create trigger audit_docs after insert or update or delete on docs for each row execute function audit_docs()",
      "create table remarks (id int primary key, tenant_id text, doc_id int, foreign key (tenant_id, doc_id) references docs (tenant_id, id) deferrable initially deferred)",
      "insert into remarks values (1, 'acme', 3)",
      "create table log_calls (kind text)",
      "create table kinds (id int, j json, b bytea, n numeric, f boolean)",
      `insert into kinds values (1, '{"a": 1}', '\\x00ff', 1.50, true)`,
      // The application's own functions: one that forgets to put a setting back, one that does not.
      `create function leaves_kind() returns text language plpgsql as $$ begin
         perform set_config('app.tenant', 'beta', true); perform set_config('okm.ctx', '', true); return 'x'; end $$`,
      `create function restores_kind() returns text language plpgsql set app.tenant = 'beta' set okm.ctx = '' as $$ begin return 'x'; end $$`,
      `grant select, insert, update, delete on docs, audit, remarks, log_calls, kinds to ${role}`,
      `grant usage on sequence audit_id_seq to ${role}`,
    ]) {
      await admin.unsafe(sql);
    }
    const url = new URL(database.url);
    url.username = login;
    url.password = PASSWORD;
    await body({
      url: url.href,
      options: { schema: built, session, writeSql: true },
      login,
      role,
      admin: (sql) => admin.unsafe(sql),
    });
  } finally {
    await admin.end({ timeout: 5 });
    await database.close();
    const cluster = openPostgres();
    try {
      for (const name of [login, role, mig]) await cluster.unsafe(`drop role if exists ${name}`);
    } finally {
      await cluster.end({ timeout: 5 });
    }
  }
}

/** Every row of `docs`, in the shape of {@link SEED}. */
export async function docsOf(db: Installed): Promise<string[][]> {
  const rows = await db.admin("select id::text, tenant_id, title from docs order by id");
  return rows.map((row: any) => [row.id, row.tenant_id, row.title]);
}

/** The OkmError `run` rejects with. */
export async function refusal(run: () => unknown): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}
