/**
 * Signed session keys on real Postgres: rotation through `okm migrate apply` with live clients, a
 * missing key refused before apply can delete one, and the startup check that a session role
 * cannot read or write the signing keys (OKM1710), with `okm doctor --production` and `okm check` agreeing.
 */

import { cpSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import "../src/dialects/pg/policy.js";
import { OkmError } from "../src/contracts/error.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { open, connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const TA = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const TB = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const K1 = "rotation-key-one-0123456789abcdefghij";
const K2 = "rotation-key-two-0123456789abcdefghij";
const PASSWORD = "keysapp";

/** A schema module that reads its keys from the environment, the way a deployment does. */
const SOURCE = (keys: string): string => `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { sessionSettings } from "okmodel/session";

const session = sessionSettings(
  { principal: { type: "text" } },
  { signed: { keys: ${keys}, maxAge: "30s" } },
);
const payments = table("payments", { id: t.integer().primaryKey(), amount: t.integer() });

export default schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), session, tables: [payments] });
`;

const FROM_ENV = SOURCE("JSON.parse(process.env.SIGN_KEYS!)");

/** The same schema, built in the test with the keys a client holds. */
function client(keys: readonly string[]) {
  const session = sessionSettings(
    { principal: { type: "text" } },
    { signed: { keys: [...keys], maxAge: "30s" } },
  );
  const payments = table("payments", { id: t.integer().primaryKey(), amount: t.integer() });
  const built = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session,
    tables: [payments],
  });
  return { session, built };
}

function appUrl(url: string): string {
  const next = new URL(url);
  next.username = "keys_app";
  next.password = PASSWORD;
  return next.toString();
}

async function admin<T>(url: string, run: (sql: ReturnType<typeof openPostgres>) => Promise<T>) {
  const sql = openPostgres(url);
  try {
    return await run(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Generates, applies with these keys, and creates the app role with the grants an app needs. */
async function install(project: LoopProject, url: string, keys: readonly string[]): Promise<void> {
  process.env.SIGN_KEYS = JSON.stringify(keys);
  for (const argv of [
    ["generate", "init"],
    ["migrate", "apply"],
  ]) {
    const ran = await project.run(...argv);
    if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}: ${ran.out}`);
  }
  await admin(url, async (sql) => {
    await sql.unsafe("drop role if exists keys_app");
    await sql.unsafe(`create role keys_app login password '${PASSWORD}' nosuperuser nobypassrls`);
    await sql.unsafe("grant usage on schema public to keys_app");
    await sql.unsafe("grant select, insert, update, delete on payments to keys_app");
    await sql.unsafe("grant select on okm_meta, okm_history to keys_app");
    await sql.unsafe(
      `insert into payments (id, "tenantId", amount) values (1, '${TA}', 10), (2, '${TA}', 20), (3, '${TB}', 30)`,
    );
  });
}

async function keyCount(url: string): Promise<number> {
  return admin(url, async (sql) =>
    Number((await sql.unsafe("select count(*) from okm_session_keys"))[0]?.count),
  );
}

async function refusal(promise: Promise<unknown>): Promise<OkmError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

postgresTest(
  gate,
  "key rotation through okm migrate apply: both keys read, then only the new key",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, FROM_ENV, async (project) => {
        await install(project, database.url, [K1]);
        const a = client([K1]);
        const b = client([K2, K1]);
        const url = appUrl(database.url);
        const dbA = connect(open({ url, max: 2 }), { schema: a.built, session: a.session });
        const dbB = connect(open({ url, max: 2 }), { schema: b.built, session: b.session });
        const as = (db: unknown, tenant: string) =>
          (db as { with(v: object): { for(v: object): any } })
            .with({ principal: "u" })
            .for({ tenantId: tenant })
            .payments.count() as Promise<number>;
        try {
          expect(await as(dbA, TA)).toBe(2);
          // A client deployed before apply signs with a key the database does not hold yet.
          const early = await refusal(as(dbB, TB));
          expect(early.kind).toBe("forbidden");
          expect(early.fields()).toEqual({ reason: "key" });
          // Add the new key first. Apply keeps K1 so the running client still verifies.
          process.env.SIGN_KEYS = JSON.stringify([K2, K1]);
          const both = await project.run("migrate", "apply");
          expect(both.status).toBe(0);
          expect(await keyCount(database.url)).toBe(2);
          expect(await as(dbA, TA)).toBe(2);
          expect(await as(dbB, TB)).toBe(1);
          // Drop the old key. The client that still signs with it is refused, the new one reads.
          process.env.SIGN_KEYS = JSON.stringify([K2]);
          const only = await project.run("migrate", "apply");
          expect(only.status).toBe(0);
          expect(await keyCount(database.url)).toBe(1);
          const denied = await refusal(as(dbA, TA));
          expect(denied.kind).toBe("forbidden");
          expect(denied.fields()).toEqual({ reason: "key" });
          expect(denied.fix.summary).toContain("okm migrate apply");
          expect(await as(dbB, TB)).toBe(1);
        } finally {
          await (dbA as any).close?.();
          await (dbB as any).close?.();
        }
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);

postgresTest(
  gate,
  "a missing key is refused at schema build, and apply deletes no key row",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const build = (key: unknown) => () =>
        sessionSettings({ p: { type: "text" } }, { signed: { keys: [key as string] } });
      for (const key of [undefined, ""]) {
        const caught = (() => {
          try {
            build(key)();
          } catch (error) {
            return error as OkmError;
          }
          throw new Error("expected a refusal");
        })();
        expect(caught.code).toBe("OKM1709");
        expect(caught.message).toContain("missing");
      }
      expect(build("short")).toThrow(/shorter than 32 bytes/);
      await withLoopProject(
        database.url,
        SOURCE("[process.env.OKM_ROTATION_MISSING!]"),
        async (project) => {
          process.env.OKM_ROTATION_MISSING = K1;
          for (const argv of [
            ["generate", "init"],
            ["migrate", "apply"],
          ]) {
            const ran = await project.run(...argv);
            if (ran.status !== 0) throw new Error(ran.out);
          }
          const before = await admin(database.url, (sql) =>
            sql.unsafe("select kid from okm_session_keys"),
          );
          expect(before).toHaveLength(1);
          for (const value of [undefined, ""]) {
            if (value === undefined) delete process.env.OKM_ROTATION_MISSING;
            else process.env.OKM_ROTATION_MISSING = value;
            const ran = await project.run("migrate", "apply");
            expect(ran.status).not.toBe(0);
            expect(ran.out).toContain("OKM1709");
            expect(ran.out).toContain("missing");
            const after = await admin(database.url, (sql) =>
              sql.unsafe("select kid from okm_session_keys"),
            );
            expect(after.map((row) => row.kid)).toEqual(before.map((row) => row.kid));
          }
        },
      );
    } finally {
      delete process.env.OKM_ROTATION_MISSING;
      await database.close();
    }
  },
  300_000,
);

/** The first scoped statement of a client that signs with `keys`, as the app role. */
async function startup(url: string, keys: readonly string[] = [K1]): Promise<unknown> {
  const c = client(keys);
  const db = connect(open({ url, max: 2 }), { schema: c.built, session: c.session });
  try {
    return await (db as any).with({ principal: "u" }).for({ tenantId: TA }).payments.count();
  } finally {
    await (db as any).close?.();
  }
}

postgresTest(
  gate,
  "startup refuses a session role that reaches the keys, and doctor and check report the same",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, FROM_ENV, async (project) => {
        await install(project, database.url, [K1]);
        const url = appUrl(database.url);
        const owner = await admin(database.url, async (sql) =>
          String((await sql.unsafe("select current_user as who"))[0]?.who),
        );
        // A project on the app login, with the same migrations, for check and doctor.
        await withLoopProject(url, FROM_ENV, async (onApp) => {
          cpSync(join(project.dir, "migrations"), join(onApp.dir, "migrations"), {
            recursive: true,
          });
          const reports = async (): Promise<{
            doctor: string;
            check: string;
            checkStatus: number;
          }> => {
            const doctor = await onApp.run("doctor", "--production", "--json");
            const check = await onApp.run("check");
            const finding = JSON.parse(
              doctor.out.slice(doctor.out.indexOf("{")),
            ).data.production.findings.find((item: { id: string }) => item.id === "session-keys");
            return {
              doctor: `${finding.severity} ${finding.code ?? ""}`,
              check: check.out,
              checkStatus: check.status,
            };
          };
          const cases = [
            {
              name: "grant to the role",
              on: "grant select on okm_session_keys to keys_app",
              off: "revoke select on okm_session_keys from keys_app",
              reason: "readable",
              fix: "revoke select on",
            },
            {
              name: "grant to public",
              on: "grant select on okm_session_keys to public",
              off: "revoke select on okm_session_keys from public",
              reason: "readable",
              fix: "revoke select on",
            },
            {
              name: "grant insert",
              on: "grant insert on okm_session_keys to keys_app",
              off: "revoke insert on okm_session_keys from keys_app",
              reason: "writable",
              fix: "revoke insert on",
            },
            {
              name: "grant update",
              on: "grant update on okm_session_keys to keys_app",
              off: "revoke update on okm_session_keys from keys_app",
              reason: "writable",
              fix: "revoke update on",
            },
            {
              name: "member of the migration role",
              on: `grant "${owner}" to keys_app`,
              off: `revoke "${owner}" from keys_app`,
              reason: "member",
              fix: `revoke "${owner}"`,
            },
          ];
          // Clean: starts, doctor is ok, check does not name OKM1710.
          expect(await startup(url)).toBe(2);
          const clean = await reports();
          expect(clean.doctor).toBe("ok ");
          expect(clean.check).not.toContain("OKM1710");
          for (const item of cases) {
            await admin(database.url, (sql) => sql.unsafe(item.on));
            const error = await refusal(startup(url));
            expect(error.code, item.name).toBe("OKM1710");
            expect((error as OkmError & { reason: string }).reason).toBe(item.reason);
            expect(error.message).toContain('"keys_app"');
            expect(error.message).toContain('"public"."okm_session_keys"');
            expect(error.fix.summary).toContain(item.fix);
            const seen = await reports();
            expect(seen.doctor, item.name).toBe("fail OKM1710");
            expect(seen.checkStatus, item.name).not.toBe(0);
            expect(seen.check, item.name).toContain("OKM1710");
            await admin(database.url, (sql) => sql.unsafe(item.off));
            expect(await startup(url), `${item.name} after revoke`).toBe(2);
            const after = await reports();
            expect(after.doctor).toBe("ok ");
            expect(after.check).not.toContain("OKM1710");
          }
        });
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);

postgresTest(
  gate,
  "signed startup with no key table refuses with the apply fix",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, FROM_ENV, async (project) => {
        await install(project, database.url, [K1]);
        await admin(database.url, async (sql) => {
          await sql.unsafe("drop function okm_ctx() cascade").catch(() => undefined);
          await sql.unsafe("drop table okm_session_keys cascade");
        });
        const error = await refusal(startup(appUrl(database.url)));
        expect(error.code).toBe("OKM1710");
        expect((error as OkmError & { reason: string }).reason).toBe("missing");
        expect(error.fix.summary).toContain("okm migrate apply");
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);

const UNSIGNED = `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";

const payments = table("payments", { id: t.integer().primaryKey(), amount: t.integer() });

export default schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), tables: [payments] });
`;

/** Every statement a client sends to a fresh database up to and including its first scoped read. */
async function startupStatements(source: string, signed: boolean): Promise<readonly string[]> {
  const database = await createIsolatedDatabase();
  try {
    return await withLoopProject(database.url, source, async (project) => {
      await install(project, database.url, [K1]);
      const raw = open({ url: appUrl(database.url), max: 2 });
      const seen: string[] = [];
      const pool = new Proxy(raw, {
        get(target, prop) {
          const value = Reflect.get(target, prop) as unknown;
          if (prop !== "execute") return typeof value === "function" ? value.bind(target) : value;
          return (sql: string, ...rest: unknown[]) => {
            seen.push(sql);
            return (value as Function).call(target, sql, ...rest);
          };
        },
      });
      try {
        const c = client([K1]);
        const plain = schema({
          tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
          tables: [table("payments", { id: t.integer().primaryKey(), amount: t.integer() })],
        });
        const db = signed
          ? connect(pool, { schema: c.built, session: c.session })
          : connect(pool, { schema: plain });
        const scoped = signed ? (db as any).with({ principal: "u" }) : (db as any);
        expect(await scoped.for({ tenantId: TA }).payments.count()).toBe(2);
      } finally {
        await raw.close();
      }
      return seen;
    });
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "an unsigned schema sends no key statement at startup, and a signed one adds no round trip",
  async () => {
    const unsigned = await startupStatements(UNSIGNED, false);
    const signed = await startupStatements(FROM_ENV, true);
    const checks = (list: readonly string[]) => list.filter((sql) => sql.includes("pg_roles"));
    expect(checks(unsigned)).toHaveLength(1);
    expect(checks(signed)).toHaveLength(1);
    expect(unsigned.join("\n")).not.toContain("okm_session_keys");
    expect(unsigned.join("\n")).not.toContain("pg_has_role");
    expect(checks(signed)[0]).toContain("okm_session_keys");
    expect(signed).toHaveLength(unsigned.length);
  },
  300_000,
);
