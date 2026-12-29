/**
 * The read-only client on real Postgres, with a login that has BYPASSRLS.
 *
 * Row-level security applies through the view role, every refused call sends nothing, a typed
 * `readSql()` text cannot leave its READ ONLY unit, and the startup check refuses each way to write.
 * On a column or composite tenancy, `readSql()` runs on `unscoped(reason)` alone.
 * The session-role cases (a root client is wrapped, and the login cannot read the signing keys) are
 * here too.
 */

import { expect } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { raw as rawSql, trusted } from "../src/dialects/pg/ops/lane.js";
import { guarded } from "../src/contracts/guard.js";
import { attachRoles } from "../src/dialects/pg/role/index.js";
import { connect as connectBun, open as openBun } from "../src/runtime/pg/bun.js";
import { listen } from "../src/runtime/pg/listen.js";
import { connect, open } from "../src/runtime/pg/postgresjs.js";
import { installSafetyHook } from "../src/runtime/safety-hook.js";
import { compositeTenancy } from "../src/runtime/tenancy/composite.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { keyRows } from "../src/runtime/session/signed.js";
import { watch } from "../src/runtime/pg/watch.js";
import { columnTenancy, global, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();

const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const KEY = "read-only-test-key-0123456789abcdefghij";
const PASSWORD = "readonlypw";

const session = sessionSettings(
  { principal: { type: "text" } },
  { signed: { keys: [KEY], maxAge: "30s" } },
);

const docs = table("docs", { id: t.integer().primaryKey(), status: t.text() }, { watch: watch() });
const countries = table(
  "countries",
  { id: t.integer().primaryKey(), name: t.text() },
  { tenancy: global("shared") },
);
const built = schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  session,
  tables: [docs, countries],
});

type Names = { mig: string; app: string; report: string; console: string };

function names(): Names {
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return { mig: `mig_${id}`, app: `app_${id}`, report: `rep_${id}`, console: `con_${id}` };
}

function urlAs(base: string, user: string): string {
  const url = new URL(base);
  url.username = user;
  url.password = PASSWORD;
  return url.href;
}

/**
 * The statements that stop and start the login inheriting the writing role. A membership takes the
 * option from PostgreSQL 16. Before it, only the login's own INHERIT attribute does.
 */
async function inheritance(admin: any, n: Names): Promise<{ off: string; on: string }> {
  const [row] = await admin.unsafe("select current_setting('server_version_num') as v");
  if (Number(row.v) < 160_000) {
    return { off: `alter role ${n.console} noinherit`, on: `alter role ${n.console} inherit` };
  }
  const grant = `grant ${n.app} to ${n.console} with inherit`;
  return { off: `${grant} false`, on: `${grant} true` };
}

async function install(url: string, n: Names): Promise<void> {
  const admin = openPostgres(url);
  try {
    await admin.unsafe(`create role ${n.mig} nosuperuser nobypassrls`);
    for (const login of [n.app, n.report]) {
      await admin.unsafe(`create role ${login} login password '${PASSWORD}' nobypassrls`);
    }
    await admin.unsafe(`create role ${n.console} login password '${PASSWORD}' bypassrls`);
    const declared = attachRoles(
      built.catalog,
      { migration: { name: n.mig }, app: { name: n.app }, reporting: { name: n.report } },
      [],
      new Map(),
    );
    const plan = planMigration({
      before: schema({ tables: [] }).catalog,
      after: declared,
      name: "init",
    });
    for (const step of plan.steps) {
      if (!/^\s*create role/i.test(step.sql)) await admin.unsafe(step.sql);
    }
    for (const sql of sessionKeySql("public", keyRows([KEY]))) await admin.unsafe(sql);
    // As under a project's default privileges: only a named grant executes the verifier.
    await admin.unsafe("revoke execute on all functions in schema public from public");
    await admin.unsafe(`grant select, insert, update, delete on docs, countries to ${n.app}`);
    await admin.unsafe(`grant select on docs, countries to ${n.report}`);
    await admin.unsafe(`grant ${n.report} to ${n.console}`);
    await admin.unsafe(`grant ${n.app} to ${n.console}`);
    await admin.unsafe((await inheritance(admin, n)).off);
    await admin.unsafe(
      `insert into docs (id, "tenantId", status) values (1, '${A}', 'open'), (2, '${A}', 'sealed'), (3, '${B}', 'open'), (4, '${B}', 'sealed')`,
    );
    // A rule the client's predicates cannot imitate.
    await admin.unsafe(
      "create policy docs_open on docs as restrictive for select using (status <> 'sealed')",
    );
    await admin.unsafe("create sequence extra_seq");
    await admin.unsafe("revoke all on sequence extra_seq from public");
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** Runs a test against a fresh database and drops its roles. */
async function withDatabase(body: (url: string, n: Names) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const n = names();
  try {
    await install(database.url, n);
    await body(database.url, n);
  } finally {
    await database.close();
    const admin = openPostgres();
    try {
      for (const role of [n.console, n.app, n.report, n.mig]) {
        await admin.unsafe(`drop role if exists ${role}`);
      }
    } finally {
      await admin.end({ timeout: 5 });
    }
  }
}

async function refusal(run: () => unknown): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** A pool that counts what reaches the driver. */
function counted(pool: DriverPool): { pool: DriverPool; sent: () => number } {
  let sent = 0;
  const seen = Object.assign(Object.create(pool) as DriverPool, pool, {
    execute: (...args: Parameters<DriverPool["execute"]>) => {
      sent += 1;
      return pool.execute(...args);
    },
    batch: (...args: Parameters<DriverPool["batch"]>) => {
      sent += 1;
      return pool.batch(...args);
    },
    reserve: () => {
      sent += 1;
      return pool.reserve!();
    },
  });
  return { pool: seen, sent: () => sent };
}

for (const driver of ["postgresjs", "bun"] as const) {
  postgresTest(
    gate,
    `read-only client on ${driver}: RLS applies, writes are refused, readSql cannot write`,
    async () => {
      await withDatabase(async (url, n) => {
        const target = urlAs(url, n.console);
        const spy = counted(
          driver === "bun" ? openBun({ url: target, max: 1 }) : open({ url: target, max: 1 }),
        );
        const attach = (driver === "bun" ? connectBun : connect) as unknown as (
          pool: DriverPool,
          options: object,
        ) => any;
        const db = attach(spy.pool, { schema: built, session, readOnly: { role: n.report } });
        try {
          const all = db.with({ principal: "u1" }).unscoped("console: browse");
          const ids = (rows: { id: number }[]) => rows.map((row) => row.id).sort((x, y) => x - y);
          expect(ids(await all.docs.find({ limit: 50 }))).toEqual([1, 3]);
          const b = db.for({ tenantId: B }).with({ principal: "u1" });
          expect(ids(await b.docs.find({ limit: 50 }))).toEqual([3]);
          expect(await b.docs.count()).toBe(1);
          // A global table on the root client runs as the view role too.
          expect(await db.countries.count()).toBe(0);
          expect(await b.tx(async (tx: any) => tx.docs.count())).toBe(1);

          const page = await all.readSql("select id, status, id from docs order by id; ", {
            limit: 1,
          });
          expect(page).toEqual({
            columns: ["id", "status", "id"],
            rows: [["1", "open", "1"]],
            truncated: true,
          });
          expect((await b.readSql("select id from docs")).rows).toEqual([["3"]]);
          expect((await db.readSql("select id from docs")).rows).toEqual([]);
          expect(await b.readSql("select id from docs where false -- none")).toEqual({
            columns: ["id"],
            rows: [],
            truncated: false,
          });
          const who = "select current_user, current_setting('transaction_read_only')";
          expect((await all.readSql(who)).rows).toEqual([[n.report, "on"]]);

          const insert = `insert into countries values (9, 'x')`;
          for (const text of [
            `select 1; commit; ${insert}`,
            `select 1) okm_q where $1::boolean; commit; ${insert}; select (1`,
            `with x as (${insert} returning *) select * from x`,
            "set role none",
            "do $$ begin end $$",
            "copy docs to stdout",
            insert,
          ]) {
            expect((await refusal(() => all.readSql(text))).code).toBe("OKM1713");
          }
          // A console offers the write from the field.
          const offered = await refusal(() => all.readSql(`-- add\n ${insert.toUpperCase()}`));
          expect(offered.fields()).toEqual({ sqlstate: "42601", command: "insert" });
          expect(offered.fix.summary).toContain("writeSql()");
          const setting = await refusal(() => all.readSql("set role none"));
          expect(setting.fields()).toEqual({ sqlstate: "42601" });
          expect(setting.fix.summary).not.toContain("writeSql()");
          // Settings and locks the statement takes end with its unit.
          await all.readSql(
            "select set_config('role', 'none', false), set_config('app.x', '1', false), pg_advisory_lock(7), pg_notify('c', 'x')",
          );
          expect((await all.readSql(who)).rows).toEqual([[n.report, "on"]]);
          expect(
            (
              await all.readSql(
                "select coalesce(current_setting('app.x', true), ''), (select count(*) from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database()))",
              )
            ).rows,
          ).toEqual([["", "0"]]);

          const before = spy.sent();
          const row = { id: 9, status: "x" };
          const where = { where: { id: 1 } };
          const calls: [string, () => unknown][] = [
            ["insert", () => b.docs.insert(row)],
            ["upsert", () => b.docs.insert(row, { onConflict: "id" })],
            ["update", () => b.docs.update({ status: "x" }, where)],
            ["delete", () => b.docs.delete(where)],
            [
              "raw",
              () =>
                rawSql(
                  b.docs,
                  class {
                    id = 0;
                  },
                  "read",
                  null,
                ),
            ],
            ["trusted", () => trusted(db, "test")],
            ["batch", () => b.batch([])],
            ["listen", () => listen(db, "c", () => {})],
            ["watch", () => b.docs.watch(() => {})],
            // The client slot `call()` and a procedure's `run()` go through.
            ["call", () => db[Symbol.for("okm.procedure")]({}, {}, undefined)],
          ];
          for (const [operation, run] of calls) {
            const error = await refusal(run);
            expect([operation, error.code, error.fields().operation]).toEqual([
              operation,
              "OKM1711",
              operation,
            ]);
          }
          expect(spy.sent()).toBe(before);
          const inTx = await refusal(() => b.tx(async (tx: any) => tx.docs.insert(row)));
          expect(inTx.code).toBe("OKM1711");

          const admin = openPostgres(url);
          try {
            expect(Number((await admin.unsafe("select count(*) from countries"))[0]?.count)).toBe(
              0,
            );
            expect(Number((await admin.unsafe("select count(*) from docs"))[0]?.count)).toBe(4);
          } finally {
            await admin.end({ timeout: 5 });
          }
        } finally {
          await db.close();
          await spy.pool.close();
        }
      });
    },
    120_000,
  );
}

const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
const plain = sessionSettings({ principal: { name: "app.principal", type: "text" } });

/** One `notes` schema per client-side tenancy, a row for each of two tenants, and `for()` input. */
const filtered = [
  {
    name: "column",
    built: schema({
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      session: plain,
      tables: [notes],
    }),
    closed: schema({
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      session: plain,
      tables: [table("payments", { id: t.integer().primaryKey() }, { unscoped: false })],
    }),
    one: { tenantId: A },
    seed: `insert into notes (id, "tenantId", title) values (1, '${A}', 'a'), (2, '${B}', 'b')`,
  },
  {
    name: "composite",
    built: schema({
      tenancy: compositeTenancy({ key: ["organizationId", "workspaceId"], type: "uuid" }),
      session: plain,
      tables: [notes],
    }),
    closed: undefined,
    one: { organizationId: A, workspaceId: A },
    seed: `insert into notes (id, "organizationId", "workspaceId", title) values (1, '${A}', '${A}', 'a'), (2, '${B}', '${B}', 'b')`,
  },
];

for (const tenancy of filtered) {
  postgresTest(
    gate,
    `read-only client on a ${tenancy.name} tenancy: readSql runs on unscoped() alone`,
    async () => {
      const database = await createIsolatedDatabase();
      const n = names();
      const admin = openPostgres(database.url);
      const count = "select count(*) from notes";
      try {
        await admin.unsafe(`create role ${n.report} nologin`);
        await admin.unsafe(`create role ${n.console} login password '${PASSWORD}' bypassrls`);
        const plan = planMigration({
          before: schema({ tables: [] }).catalog,
          after: tenancy.built.catalog,
          name: "init",
        });
        for (const step of plan.steps) await admin.unsafe(step.sql);
        await admin.unsafe(`grant select on notes to ${n.report}`);
        await admin.unsafe(`grant ${n.report} to ${n.console}`);
        await admin.unsafe(tenancy.seed);

        const spy = counted(open({ url: urlAs(database.url, n.console), max: 1 }));
        const options = { session: plain, readOnly: { role: n.report } };
        const attach = connect as unknown as (pool: DriverPool, options: object) => any;
        const db = attach(spy.pool, { ...options, schema: tenancy.built });
        const recorded: unknown[] = [];
        try {
          await db.connected;
          const before = spy.sent();
          for (const client of [db, db.for(tenancy.one), db.with({ principal: "u" })]) {
            const error = await refusal(() => client.readSql(count));
            expect(error.code).toBe("OKM1702");
            expect(error.message).toContain("cannot be held to one tenant");
          }
          expect(spy.sent()).toBe(before);

          installSafetyHook((_, hatches) => recorded.push(...(hatches ?? [])));
          const all = db.unscoped(" console: sql ");
          for (const client of [
            all,
            all.with({ principal: "u" }),
            db.with({ principal: "u" }).unscoped("console: sql"),
          ]) {
            expect((await client.readSql(count)).rows).toEqual([["2"]]);
          }
          expect(recorded).toEqual(Array(3).fill({ name: "unscoped", reason: "console: sql" }));
          installSafetyHook(undefined);

          const scopes: unknown[] = [];
          const watched = db.use(guarded((call) => scopes.push(call.scope)));
          await watched.unscoped("console: sql").readSql(count);
          expect(scopes).toEqual([{ unscoped: "console: sql" }]);

          const write = `with x as (delete from notes returning *) select * from x`;
          expect((await refusal(() => all.readSql(write))).code).toBe("OKM1713");
          expect((await all.readSql(count)).rows).toEqual([["2"]]);
        } finally {
          installSafetyHook(undefined);
          await db.close();
          await spy.pool.close();
        }

        if (tenancy.closed !== undefined) {
          const shut = counted(open({ url: urlAs(database.url, n.console), max: 1 }));
          const closed = attach(shut.pool, { ...options, schema: tenancy.closed });
          try {
            await closed.connected;
            const before = shut.sent();
            const error = await refusal(() => closed.unscoped("console: sql").readSql(count));
            expect([error.code, error.fields().hatch]).toEqual(["OKM1703", "unscoped"]);
            expect(shut.sent()).toBe(before);
          } finally {
            await closed.close();
            await shut.pool.close();
          }
        }
      } finally {
        await admin.end({ timeout: 5 });
        await database.close();
        const root = openPostgres();
        try {
          for (const role of [n.console, n.report]) {
            await root.unsafe(`drop role if exists ${role}`);
          }
        } finally {
          await root.end({ timeout: 5 });
        }
      }
    },
    120_000,
  );
}

postgresTest(
  gate,
  "read-only client: the startup check refuses each way to write or to skip row security",
  async () => {
    await withDatabase(async (url, n) => {
      const admin = openPostgres(url);
      const check = async (
        user: string,
        readOnly: unknown,
      ): Promise<[string, string | undefined] | "ok"> => {
        const db = connect(urlAs(url, user), {
          schema: built,
          session,
          readOnly: readOnly as true,
        }) as any;
        try {
          await db.with({ principal: "u" }).unscoped("check").docs.count();
          return "ok";
        } catch (error) {
          if (!(error instanceof OkmError)) throw error;
          return [error.code, (error as { reason?: string }).reason];
        } finally {
          await db.close();
        }
      };
      const view = { role: n.report };
      const during = async (grant: string, revoke: string, expected: unknown): Promise<void> => {
        await admin.unsafe(grant);
        expect(await check(n.console, view)).toEqual(expected as "ok");
        await admin.unsafe(revoke);
      };
      try {
        expect(await check(n.console, view)).toBe("ok");
        expect(await check(n.report, true)).toBe("ok");
        expect(await check(n.console, true)).toEqual(["OKM1707", "bypassrls"]);
        await during(
          `grant insert on docs to ${n.report}`,
          `revoke insert on docs from ${n.report}`,
          ["OKM1712", "role-writable"],
        );
        await during(
          `grant update (status) on docs to ${n.report}`,
          `revoke update (status) on docs from ${n.report}`,
          ["OKM1712", "role-writable"],
        );
        await during(
          `grant usage on sequence extra_seq to ${n.report}`,
          `revoke usage on sequence extra_seq from ${n.report}`,
          ["OKM1712", "role-writable"],
        );
        await during(
          "grant delete on countries to public",
          "revoke delete on countries from public",
          ["OKM1712", "role-writable"],
        );
        await during(
          `grant truncate on docs to ${n.console}`,
          `revoke truncate on docs from ${n.console}`,
          ["OKM1712", "login-writable"],
        );
        const inherit = await inheritance(admin, n);
        await during(inherit.on, inherit.off, ["OKM1712", "login-writable"]);
        await during(`alter role ${n.report} bypassrls`, `alter role ${n.report} nobypassrls`, [
          "OKM1707",
          "bypassrls",
        ]);
        await during(`alter role ${n.console} superuser`, `alter role ${n.console} nosuperuser`, [
          "OKM1707",
          "superuser",
        ]);
        await during(
          `alter table countries owner to ${n.console}`,
          "alter table countries owner to current_user",
          ["OKM1707", "owner"],
        );
        await during(`revoke ${n.report} from ${n.console}`, `grant ${n.report} to ${n.console}`, [
          "OKM1923",
          undefined,
        ]);

        // dblink is refused when readSql() is called. Typed reads are unaffected.
        await admin.unsafe("create extension dblink");
        const db = connect(urlAs(url, n.console), {
          schema: built,
          session,
          readOnly: view,
        }) as any;
        try {
          const all = db.with({ principal: "u" }).unscoped("check");
          const error = await refusal(() => all.readSql("select 1"));
          expect([error.code, (error as { reason?: string }).reason]).toEqual([
            "OKM1712",
            "remote",
          ]);
          // readSql() ran the startup check itself. A typed read still answers.
          expect(await all.docs.count()).toBe(2);
        } finally {
          await db.close();
        }
      } finally {
        await admin.end({ timeout: 5 });
      }
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a session role wraps the root client, and its login may not read the signing keys",
  async () => {
    await withDatabase(async (url, n) => {
      const admin = openPostgres(url);
      try {
        // The login may write. The session role may not.
        const plain = sessionSettings({}, { role: n.report });
        const shared = schema({
          session: plain,
          tables: [table("countries", { id: t.integer().primaryKey(), name: t.text() })],
        });
        await admin.unsafe(`grant ${n.report} to ${n.app}`);
        const db = connect(urlAs(url, n.app), { schema: shared, session: plain }) as any;
        try {
          const error = await refusal(() => db.countries.insert({ id: 1, name: "x" }));
          expect(error.sqlstate).toBe("42501");
        } finally {
          await db.close();
        }

        // A schema with no tenancy has no check of its own. The read-only client runs it.
        const viewer = connect(urlAs(url, n.report), {
          schema: shared,
          session: plain,
          readOnly: true,
        }) as any;
        try {
          expect(await viewer.countries.count()).toBe(0);
          expect(await viewer.tx(async (tx: any) => tx.countries.count())).toBe(0);
          expect((await viewer.readSql("table countries")).columns).toEqual(["id", "name"]);
          expect((await refusal(() => viewer.countries.insert({ id: 1, name: "x" }))).code).toBe(
            "OKM1711",
          );
        } finally {
          await viewer.close();
        }
        const writer = connect(urlAs(url, n.app), {
          schema: shared,
          session: plain,
          readOnly: true,
        }) as any;
        try {
          const error = await refusal(() => writer.countries.count());
          expect((error as { reason?: string }).reason).toBe("login-writable");
        } finally {
          await writer.close();
        }

        const signed = sessionSettings(
          { principal: { type: "text" } },
          { role: n.report, signed: { keys: [KEY], maxAge: "30s" } },
        );
        await admin.unsafe(`grant select on okm_session_keys to ${n.app}`);
        const keyed = connect(urlAs(url, n.app), { schema: built, session: signed }) as any;
        try {
          const error = await refusal(() =>
            keyed.with({ principal: "u" }).for({ tenantId: A }).docs.count(),
          );
          expect(error.code).toBe("OKM1710");
          expect(error.message).toContain(`login role "${n.app}"`);
        } finally {
          await keyed.close();
        }
      } finally {
        await admin.end({ timeout: 5 });
      }
    });
  },
  120_000,
);

postgresTest(
  gate,
  "read-only client: the OKM1712 fix for an inherited write is SQL this server runs",
  async () => {
    await withDatabase(async (url, n) => {
      const admin = openPostgres(url);
      const read = async (): Promise<OkmError | undefined> => {
        const db = connect(urlAs(url, n.console), {
          schema: built,
          session,
          readOnly: { role: n.report },
        }) as any;
        try {
          await db.with({ principal: "u" }).unscoped("check").docs.count();
          return undefined;
        } catch (error) {
          if (error instanceof OkmError) return error;
          throw error;
        } finally {
          await db.close();
        }
      };
      try {
        const [row] = await admin.unsafe("select current_setting('server_version_num') as v");
        const before16 = Number(row?.v) < 160_000;
        await admin.unsafe((await inheritance(admin, n)).on);
        const error = await read();
        expect(error?.code).toBe("OKM1712");
        const hint = before16
          ? "alter role <login> noinherit, then grant <role> to <login>"
          : "grant <role> to <login> with inherit false";
        expect(error?.fix?.summary).toContain(`: ${hint}.`);
        for (const statement of hint.split(", then ")) {
          await admin.unsafe(statement.replace("<role>", n.app).replace("<login>", n.console));
        }
        expect(await read()).toBeUndefined();
      } finally {
        await admin.end({ timeout: 5 });
      }
    });
  },
  120_000,
);
