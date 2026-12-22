/**
 * What still read only the catalog schema after the table `namespace` option.
 *
 * Every test puts a table in `oke_console` beside one in `public` and asks a different reader:
 * startup without a build artifact, `check`, `partitions maintain`, `pull`, the fleet, the
 * planner, and the signed-session key checks.
 */

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import "../src/dialects/pg/policy.js";
import { OkmError } from "../src/contracts/error.js";
import { schema as buildSchema, t, table } from "../src/dialects/pg/index.js";
import { assertCompatible } from "../src/runtime/drift.js";
import { open, connect } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { statusFleet } from "../src/tooling/migrate/fleet-engine.js";
import { assertTargetKeys, readSessionKeyFacts } from "../src/tooling/migrate/session-key-check.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withLoopProject, withPulledProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const HEADER = `import { index, schema, sql, t, table } from "okmodel/pg";
import "okmodel/policy";
`;

const TWO = `${HEADER}
const accounts = table("accounts", { id: t.identity(), name: t.text() });
const events = table(
  "engine_events",
  { id: t.identity(), account_id: t.bigint().references("accounts"), kind: t.text() },
  { namespace: "oke_console", indexes: (c) => [index(c.kind)] },
);

export default schema({ tables: [accounts, events] });
`;

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe<Record<string, unknown>[]>(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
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

async function installed<T>(
  source: string,
  fn: (project: LoopProject, url: string) => Promise<T>,
  config?: string,
): Promise<T> {
  return withDatabase((url) =>
    withLoopProject(
      url,
      source,
      async (project) => {
        await must(project, "generate", "init");
        await must(project, "migrate", "apply");
        return fn(project, url);
      },
      config,
    ),
  );
}

function migrationSql(project: LoopProject, prefix: string): string {
  const directory = join(project.dir, "migrations");
  const file = readdirSync(directory).find((n) => n.startsWith(prefix) && n.endsWith(".sql"));
  return readFileSync(join(directory, file ?? ""), "utf8");
}

type Db = {
  accounts: { insert(row: object): Promise<{ id: number }> };
  engine_events: {
    insert(row: object): Promise<unknown>;
    find(options: object): Promise<readonly { kind: string }[]>;
  };
  close(): Promise<void>;
};

async function readsAndWrites(url: string, built: never, catalogDir: string): Promise<void> {
  const db = connect(url, { schema: built, catalogDir, max: 1 }) as unknown as Db;
  try {
    const account = await db.accounts.insert({ name: "x" });
    await db.engine_events.insert({ account_id: account.id, kind: "boot" });
    expect((await db.engine_events.find({ limit: 10 })).map((row) => row.kind)).toContain("boot");
  } finally {
    await db.close();
  }
}

/** A pool that fails on any statement: equal hashes never read history. */
const NO_STATEMENT = {
  execute: () => Promise.reject(new Error("the hashes differ: history was read")),
} as never;

postgresTest(
  gate,
  "startup with no .okm artifact reads and writes both namespaces, at the artifact's hash",
  async () => {
    await installed(TWO, async (project, url) => {
      await must(project, "build");
      const artifact = readFileSync(join(project.dir, ".okm", "catalog.hash"), "utf8").trim();
      const built = ((await import(`${project.dir}/schema.ts`)) as { default: never }).default;
      rmSync(join(project.dir, ".okm"), { recursive: true, force: true });
      // The hash `connect` takes from `schema()` is the one `okm build` wrote.
      await assertCompatible(
        NO_STATEMENT,
        built,
        artifact,
        { catalogDir: join(project.dir, ".okm") },
        undefined,
        "public",
      );
      await readsAndWrites(url, built, join(project.dir, ".okm"));
    });
  },
  300_000,
);

postgresTest(
  gate,
  "check names an invalid index, the fleet sees drift, and pull reads oke_console",
  async () => {
    await installed(TWO, async (project, url) => {
      const fleet = { targets: { one: { url } } };
      const state = async (): Promise<string | undefined> =>
        (await statusFleet(fleet, { cwd: project.dir, drift: true })).rows[0]?.state;
      expect(await state()).toBe("current");

      // No --namespace: the schema file declares both.
      await must(project, "pull", "--out", "again");
      const tables = join(project.dir, "again", "tables");
      const files = readdirSync(tables).map((name) => readFileSync(join(tables, name), "utf8"));
      expect(files.join("\n")).toContain(`namespace: "oke_console"`);
      expect(files).toHaveLength(2);

      // No schema file: the namespaces that hold a table of the ledger's owner. Another role's
      // schema is left alone.
      await query(
        url,
        "do $$ begin create role ns_other; exception when duplicate_object then null; end $$",
      );
      await query(url, "create schema elsewhere");
      await query(url, "create table elsewhere.theirs (id int primary key)");
      await query(url, "alter table elsewhere.theirs owner to ns_other");
      // A schema that repeats a table name cannot be in the same catalog.
      await query(url, "create schema copy");
      await query(url, "create table copy.accounts (like public.accounts)");
      await withPulledProject(url, (pulled) => {
        const text = Object.values(pulled.pull.files).join("\n");
        expect(pulled.pull.status).toBe(0);
        expect(text).toContain(`namespace: "oke_console"`);
        expect(text).not.toContain("theirs");
        expect(pulled.pull.out).toContain("notice: pull left out copy:");
        return Promise.resolve();
      });

      await query(url, "insert into public.accounts (name) values ('a')");
      await query(
        url,
        "insert into oke_console.engine_events (account_id, kind) values (1, 'x'), (1, 'x')",
      );
      await expect(
        query(
          url,
          "create unique index concurrently stuck_idx on oke_console.engine_events (kind)",
        ),
      ).rejects.toThrow();
      const check = await project.run("check");
      expect(check.status).not.toBe(0);
      expect(check.out).toContain(`Index "oke_console"."stuck_idx" is INVALID`);

      await query(url, "drop index oke_console.stuck_idx");
      await query(url, "drop index oke_console.engine_events_kind_idx");
      expect(await state()).toBe("drifted");
    });
  },
  300_000,
);

const PARTITIONED = `import { schema, t, table } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const accounts = table("accounts", { id: t.identity(), name: t.text() });
const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz() },
  {
    namespace: "oke_console",
    primaryKey: ["id", "occurredAt"],
    partition: partition({
      by: "range",
      key: "occurredAt",
      width: "month",
      timeZone: "UTC",
      origin: "2026-01-01",
      ahead: 1,
      retain: { for: "2 months", then: "detach" },
    }),
  },
);

export default schema({ tables: [accounts, events] });
`;

postgresTest(
  gate,
  "partitions maintain works in oke_console, and check keeps the children it retired",
  async () => {
    await installed(PARTITIONED, async (project, url) => {
      await must(project, "partitions", "maintain", "events");
      const retired = await query(
        url,
        "select id from public.okm_meta where id like 'retired:%' order by id",
      );
      expect(retired.length).toBeGreaterThan(0);
      const detached = await query(
        url,
        `select c.relispartition as part from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'oke_console' and c.relname = 'events_2026_01'`,
      );
      expect(detached).toEqual([{ part: false }]);
      await must(project, "check");
      await must(project, "partitions", "events");
    });
  },
  300_000,
);

const events = (name: string, namespace: string, extra = ""): string => `${HEADER}
const accounts = table("accounts", { id: t.identity(), name: t.text() });
const events = table(
  "${name}",
  { id: t.identity(), account_id: t.bigint().references("accounts"), kind: t.text() },
  {
    namespace: "${namespace}",${extra}
    indexes: (c) => [index(c.kind)],
    policies: () => ({ own: { to: "public", using: true } }),
  },
);

export default schema({ tables: [accounts, events] });
`;

postgresTest(
  gate,
  "renaming and moving a table in one change is one plan that keeps rows, indexes, and policies",
  async () => {
    await withDatabase((url) =>
      withLoopProject(url, events("engine_events", "oke_console"), async (project) => {
        await must(project, "generate", "init", "--ack", "OKM1550=test");
        await must(project, "migrate", "apply");
        await query(url, "insert into public.accounts (name) values ('a')");
        await query(
          url,
          "insert into oke_console.engine_events (account_id, kind) values (1, 'boot')",
        );
        project.write(events("engine_log", "engine", `\n    renamedFrom: "engine_events",`));
        await must(project, "generate", "--ack", "OKM1523=test");
        const sql = migrationSql(project, "0002");
        expect(sql).toContain("set schema");
        expect(sql).toContain("rename to");
        expect(sql).not.toMatch(/drop table|create table/i);
        await must(project, "migrate", "apply");
        expect(await query(url, "select kind from engine.engine_log")).toEqual([{ kind: "boot" }]);
        const indexes = await query(
          url,
          "select count(*)::int as n from pg_indexes where schemaname = 'engine' and tablename = 'engine_log'",
        );
        expect(indexes).toEqual([{ n: 2 }]);
        const policies = await query(
          url,
          "select policyname from pg_policies where schemaname = 'engine' and tablename = 'engine_log'",
        );
        expect(policies).toEqual([{ policyname: "own" }]);
        // renamedFrom comes off once the migration that used it has been applied.
        project.write(events("engine_log", "engine"));
        await must(project, "check");
        await must(project, "migrate", "verify");
      }),
    );
  },
  300_000,
);

const ACROSS = `${HEADER}import { view } from "okmodel/view";

const people = table("people", { id: t.identity() });
const accounts = table(
  "accounts",
  { id: t.identity(), name: t.text() },
  { policies: () => ({ seen: { to: "public", using: sql\`exists (select 1 from "engine_events")\` } }) },
);
const events = table(
  "engine_events",
  { id: t.identity(), kind: t.text() },
  {
    namespace: "oke_console",
    policies: () => ({ known: { to: "public", using: sql\`exists (select 1 from "people")\` } }),
  },
);
const kinds = view("event_kinds", { tables: [events] }, (q) =>
  q.engine_events.find({ select: ["id", "kind"] }),
);

export default schema({ tables: [people, accounts, events], views: [kinds] });
`;

postgresTest(
  gate,
  "a policy or a view that reads a table across namespaces prints its schema, both ways",
  async () => {
    await withDatabase((url) =>
      withLoopProject(url, ACROSS, async (project) => {
        await must(project, "generate", "init");
        const sql = migrationSql(project, "0001");
        expect(sql).toContain(`from "oke_console"."engine_events")`);
        expect(sql).toContain(`from "public"."people")`);
        expect(sql).toContain(`from "oke_console"."engine_events" t`);
        await must(project, "migrate", "apply");
      }),
    );
  },
  300_000,
);

const VIEWED = `import { schema, t, table } from "okmodel/pg";
import { view } from "okmodel/view";

const events = table(
  "engine_events",
  { id: t.identity(), kind: t.text() },
  { namespace: "oke_console" },
);
const kinds = view("event_kinds", { tables: [events] }, (q) =>
  q.engine_events.find({ select: ["id", "kind"] }),
);

export default schema({ tables: [events], views: [kinds] });
`;

postgresTest(
  gate,
  "check and migrate verify pass for a view that reads a table in another namespace",
  async () => {
    await installed(VIEWED, async (project) => {
      await must(project, "check");
      await must(project, "migrate", "verify");
    });
  },
  300_000,
);

const KEY = "namespace-gaps-signing-key-0123456789abc";
const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const PASSWORD = "nsgapsapp";

const SIGNED = `import { schema, t, table } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { sessionSettings } from "okmodel/session";

const session = sessionSettings(
  { principal: { type: "text" } },
  { signed: { keys: ["${KEY}"], maxAge: "30s" } },
);
const payments = table("payments", { id: t.integer().primaryKey(), amount: t.integer() });

export default schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), session, tables: [payments] });
`;

function signedClient() {
  const session = sessionSettings(
    { principal: { type: "text" } },
    { signed: { keys: [KEY], maxAge: "30s" } },
  );
  const payments = table("payments", { id: t.integer().primaryKey(), amount: t.integer() });
  const built = buildSchema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session,
    tables: [payments],
  });
  return { session, built };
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
  "a signed session whose catalog is not in public: the key table is found, and a column grant is OKM1710",
  async () => {
    await installed(
      SIGNED,
      async (project, url) => {
        await must(project, "build");
        const keys = `appns.okm_session_keys`;
        const app = "ns_gaps_app";
        await query(
          url,
          `do $$ begin create role ${app} login password '${PASSWORD}'; exception when duplicate_object then null; end $$`,
        );
        await query(url, `grant usage on schema appns to ${app}`);
        await query(url, `grant select on appns.payments, appns.okm_meta to ${app}`);
        await query(
          url,
          `insert into appns.payments (id, "tenantId", amount) values (1, '${TENANT}', 10)`,
        );
        const target = new URL(url);
        target.username = app;
        target.password = PASSWORD;
        const read = async (): Promise<unknown> => {
          const c = signedClient();
          const db = connect(open({ url: target.toString(), max: 2 }), {
            schema: c.built,
            session: c.session,
            catalogDir: join(project.dir, ".okm"),
          });
          try {
            return await (db as any)
              .with({ principal: "u" })
              .for({ tenantId: TENANT })
              .payments.count();
          } finally {
            await (db as any).close?.();
          }
        };
        expect(await read()).toBe(1);
        await must(project, "check");

        for (const [grant, reason, revoke] of [
          ["select (kid)", "readable", `revoke select (kid) on "appns"."okm_session_keys"`],
          ["insert (kid, ikey)", "writable", "revoke insert (kid, ikey) on"],
          ["update (okey)", "writable", "revoke update (okey) on"],
        ] as const) {
          await query(url, `grant ${grant} on ${keys} to ${app}`);
          const error = await refusal(read());
          expect(error.code).toBe("OKM1710");
          expect((error as { reason?: string }).reason).toBe(reason);
          expect(error.fix?.summary).toContain(revoke);
          // `okm check` and `okm doctor` read the same facts, as the login role of the target.
          const pool = open({ url: target.toString(), max: 1 });
          try {
            const facts = await readSessionKeyFacts(pool, `"appns"."okm_session_keys"`);
            expect(() => assertTargetKeys(facts)).toThrow(
              expect.objectContaining({ code: "OKM1710" }),
            );
          } finally {
            await pool.close();
          }
          await query(url, `revoke ${grant} on ${keys} from ${app}`);
        }
        expect(await read()).toBe(1);

        await query(url, `drop table ${keys}`);
        const missing = await refusal(read());
        expect(missing.message).toContain(`"appns"."okm_session_keys"`);
      },
      `namespace: "appns"`,
    );
  },
  300_000,
);

test("the schema() hash of a schema without the option is not placed", async () => {
  const built = buildSchema({ tables: [table("plain", { id: t.identity() })] });
  const { catalogHash } = await import("../src/contracts/catalog/document.js");
  await assertCompatible(NO_STATEMENT, built, catalogHash(built.catalog), {}, undefined, "appns");
  expect(built.catalog.objects.length).toBeGreaterThan(0);
});
