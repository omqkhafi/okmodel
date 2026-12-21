/**
 * A table of another schema, a restore, and a session with no search path.
 *
 * Every statement and every feed function names its schema, so none of them
 * reads the session `search_path`. Each test runs in a database of its own.
 */

import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { external, many, one, schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { watch } from "../src/runtime/pg/watch.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { replicationReport } from "../src/tooling/migrate/replication-check.js";

const gate = await loadPostgresGate();
const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const PASSWORD = "namespaceqsecret";

const tenancy = rlsTenancy({ key: "tenantId", type: "uuid" });
const owned = table(
  "oke_signals",
  { id: t.integer().primaryKey(), label: t.text() },
  { relations: { reports: many("reports", "signalId") } },
);
const reports = table(
  "reports",
  { id: t.integer().primaryKey(), signalId: t.integer().references("oke_signals") },
  { relations: { signal: one("oke_signals", "signalId") } },
);
// The owning catalog creates `oke_signals` in schema `oke`.
const bare = table("oke_signals", { id: t.integer().primaryKey(), label: t.text() });
const owner = schema({ casing: "snake", tenancy, tables: [bare] });
// This catalog lives in `public` and declares the table external.
const app = schema({ casing: "snake", tenancy, tables: [external(owned), reports] });

postgresTest(
  gate,
  "an external table in another schema starts with no extra schema on the search path, and a same-named table in public does not shadow it",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    const dir = mkdtempSync(join(tmpdir(), "okm-external-"));
    const role = "okm_qualified_app";
    try {
      await admin.unsafe("create schema oke");
      for (const statement of renderCatalog(owner.catalog, "oke")) await admin.unsafe(statement);
      // The app's own tables, and a `public.oke_signals` the app must not read.
      for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
      await admin.unsafe(
        `create role ${role} login password '${PASSWORD}' nosuperuser nobypassrls`,
      );
      await admin.unsafe(`grant usage on schema public, oke to ${role}`);
      await admin.unsafe(
        `grant select, insert, update, delete on all tables in schema public, oke to ${role}`,
      );
      await admin.unsafe(
        `insert into oke.oke_signals (id, tenant_id, label) values (1, '${TENANT}', 'from oke')`,
      );
      await admin.unsafe(
        `insert into public.oke_signals (id, tenant_id, label) values (1, '${TENANT}', 'from public')`,
      );
      await admin.unsafe(
        `insert into public.reports (id, tenant_id, signal_id) values (7, '${TENANT}', 1)`,
      );
      writeFileSync(join(dir, "externals"), '{"oke_signals":"oke"}\n');
      const url = new URL(database.url);
      url.username = role;
      url.password = PASSWORD;
      const pool = open({ url: url.toString(), max: 2 });
      const db = connect(pool, { schema: app, catalogDir: dir });
      try {
        // The bare name `oke_signals` resolves to the shadow in `public`, which passes the policy check too.
        // Startup must pass on the schema it names, with the default search path.
        await db.connected;
        const path = await pool.execute("show search_path");
        expect(String(path.rows[0]?.[0])).not.toContain("oke");
        const scoped = db.for({ tenantId: TENANT });
        const read = await scoped.oke_signals.find({ limit: 5 });
        expect(read.map((row) => row.label)).toEqual(["from oke"]);
        const sql = await scoped.oke_signals.find({ limit: 5 }).sql();
        expect(sql.text).toContain('"oke"."oke_signals"');
        expect(sql.text).not.toContain('"public"."oke_signals"');
        const joined = await scoped.reports.find({ include: { signal: true }, limit: 5 });
        expect(joined[0]?.signal?.label).toBe("from oke");
        const written = await scoped.oke_signals.insert({ id: 2, label: "new" });
        expect(written).toBeDefined();
        const rows = await admin.unsafe(
          "select (select count(*)::int from oke.oke_signals) as oke, (select count(*)::int from public.oke_signals) as pub",
        );
        expect(Object.fromEntries(Object.entries(rows[0] ?? {}))).toEqual({ oke: 2, pub: 1 });
      } finally {
        await db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await admin.unsafe(`drop owned by ${role} cascade`).catch(() => undefined);
      await admin.unsafe(`drop role if exists ${role}`).catch(() => undefined);
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

const products = table(
  "products",
  { id: t.integer().primaryKey(), name: t.text() },
  { watch: watch({ feed: { keep: "1d" } }) },
);
const fed = schema({ casing: "snake", tables: [products] });

postgresTest(
  gate,
  "an insert with search_path = '' into a feed table succeeds and the feed gets the row",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      for (const statement of renderCatalog(fed.catalog, "public")) await sql.unsafe(statement);
      await sql.begin(async (tx) => {
        await tx.unsafe("set local search_path = ''");
        await tx.unsafe("insert into public.products (id, name) values (1, 'a'), (2, 'b')");
      });
      const changes = await sql.unsafe(
        "select op, key->>'id' as id from public.okm_changes order by seq",
      );
      expect(changes.map((row) => `${String(row.op)}:${String(row.id)}`)).toEqual([
        "insert:1",
        "insert:2",
      ]);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

/**
 * Where the PostgreSQL client programs run: the primary's container, whose version matches the
 * server, or else the host.
 */
async function clientHome(): Promise<"container" | "host" | undefined> {
  try {
    const proc = Bun.spawn(["docker", "exec", "okmodel-primary-1", "pg_restore", "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await proc.exited) === 0) return "container";
  } catch {
    // No docker here.
  }
  return Bun.which("pg_restore") === null ? undefined : "host";
}

/**
 * Runs a PostgreSQL client program against `url`.
 *
 * @param home - Where the program runs
 * @param program - `pg_dump` or `pg_restore`
 * @param url - Database the program connects to
 * @param args - Arguments after the connection flags
 */
async function client(
  home: "container" | "host",
  program: string,
  url: string,
  args: readonly string[],
): Promise<void> {
  const target = new URL(url);
  const password = decodeURIComponent(target.password);
  const user = decodeURIComponent(target.username);
  const command =
    home === "container"
      ? [
          "docker",
          "exec",
          "-e",
          `PGPASSWORD=${password}`,
          "okmodel-primary-1",
          program,
          "-U",
          user,
          "-h",
          "127.0.0.1",
          ...args,
        ]
      : [
          program,
          "-U",
          user,
          "-h",
          target.hostname,
          "-p",
          target.port === "" ? "5432" : target.port,
          ...args,
        ];
  const proc = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PGPASSWORD: password },
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`${program} exited ${String(code)}: ${await new Response(proc.stderr).text()}`);
  }
}

postgresTest(
  gate,
  "pg_restore --data-only restores every row of a feed-watched table and the feed gets them",
  async () => {
    const home = await clientHome();
    if (home === undefined) {
      console.warn("pg_restore is not available here; the restore guard did not run.");
      return;
    }
    const source = await createIsolatedDatabase();
    const target = await createIsolatedDatabase();
    const from = openPostgres(source.url);
    const to = openPostgres(target.url);
    const archive = `/tmp/okm-restore-${crypto.randomUUID()}.dump`;
    try {
      for (const statement of renderCatalog(fed.catalog, "public")) {
        await from.unsafe(statement);
        await to.unsafe(statement);
      }
      await from.unsafe(
        "insert into public.products (id, name) select g, 'p' || g from generate_series(1, 50) g",
      );
      // pg_restore opens its session with an empty search_path, so a trigger body that names no schema fails.
      await client(home, "pg_dump", source.url, [
        "-Fc",
        "--data-only",
        "-t",
        "products",
        "-f",
        archive,
        new URL(source.url).pathname.slice(1),
      ]);
      await client(home, "pg_restore", target.url, [
        "--data-only",
        "--exit-on-error",
        "-d",
        new URL(target.url).pathname.slice(1),
        archive,
      ]);
      const rows = await to.unsafe("select count(*)::int as n from public.products");
      expect(rows[0]?.n).toBe(50);
      const feed = await to.unsafe(
        "select op, count(*)::int as n from public.okm_changes group by op order by op",
      );
      expect(feed.map((row) => `${String(row.op)}:${String(row.n)}`)).toEqual(["insert:50"]);
    } finally {
      rmSync(archive, { force: true });
      await from.end({ timeout: 5 });
      await to.end({ timeout: 5 });
      await source.close();
      await target.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "the replication guards read a real catalog: a publication fails, a disabled watch trigger is reported",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const pool = open({ url: database.url, max: 1 });
    try {
      for (const statement of renderCatalog(fed.catalog, "public")) await sql.unsafe(statement);
      const clean = await replicationReport(pool, "public");
      expect(clean).toEqual({ findings: [], information: [] });

      await sql.unsafe("alter table public.products disable trigger okm_watch_insert");
      const disabled = await replicationReport(pool, "public");
      expect(disabled.information).toEqual([
        "watch trigger okm_watch_insert on products is disabled. The table writes no wake and no feed row until it is enabled: alter table public.products enable trigger okm_watch_insert.",
      ]);
      await sql.unsafe("alter table public.products enable trigger okm_watch_insert");

      await sql.unsafe("create publication app_rows for table public.products");
      expect((await replicationReport(pool, "public")).findings).toEqual([]);
      await sql.unsafe("alter publication app_rows add table public.okm_changes");
      const refused = await replicationReport(pool, "public").catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(OkmError);
      expect((refused as OkmError).code).toBe("OKM1807");
      expect((refused as OkmError).message).toContain("okm_changes in publication app_rows");
      // Another schema's tables are not this catalog's.
      expect((await replicationReport(pool, "other")).findings).toEqual([]);
    } finally {
      await pool.close();
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);
