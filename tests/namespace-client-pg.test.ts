import { Neon } from "../src/adapters/pg/neon.js";
/**
 * R3-03: a client for a non-public namespace never touches another schema.
 *
 * `.okm/namespace` names the schema. Every database below also has a
 * `public.notes` with the same shape and a sentinel row, so a statement that
 * lands in `public` is visible as a count that is not the one expected.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { fragment, raw, schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectNeon } from "../src/runtime/pg/neon.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { topology } from "../src/runtime/pg/topology.js";

const gate = await loadPostgresGate();

const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
const app = schema({ tables: [notes] });

class PathRow {
  path = "";
}
class CountRow {
  n = "";
}
class FirstRow {
  first = "";
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A `.okm` directory that records `namespace`, as `okm build` does. */
function catalogDir(namespace: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-ns-client-"));
  dirs.push(dir);
  if (namespace !== undefined) writeFileSync(join(dir, "namespace"), `${namespace}\n`);
  return dir;
}

const TABLE = "(id integer primary key, title text not null)";

/** Schemas `alpha` and `beta`, and a `public.notes` with one sentinel row. */
async function seed(url: string): Promise<void> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe("create schema alpha");
    await sql.unsafe("create schema beta");
    for (const where of ["alpha", "beta", "public"]) {
      await sql.unsafe(`create table ${where}.notes ${TABLE}`);
    }
    await sql.unsafe("insert into public.notes values (900, 'sentinel')");
  } finally {
    await sql.end({ timeout: 1 });
  }
}

/** Row count of `notes` in each schema, read on a connection of its own. */
async function counts(url: string): Promise<Record<string, number>> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const out: Record<string, number> = {};
    for (const where of ["alpha", "beta", "public"]) {
      const rows = await sql.unsafe(`select count(*)::int as n from ${where}.notes`);
      out[where] = Number(rows[0]?.n);
    }
    return out;
  } finally {
    await sql.end({ timeout: 1 });
  }
}

async function withDatabase(run: (url: string) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await seed(database.url);
    await run(database.url);
  } finally {
    await database.close();
  }
}

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

const DRIVERS: readonly { readonly name: string; readonly connect: typeof connectPostgres }[] = [
  { name: "postgres.js", connect: connectPostgres },
  { name: "node-postgres", connect: connectPg as unknown as typeof connectPostgres },
  { name: "Bun.sql", connect: connectBun as unknown as typeof connectPostgres },
];

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: two namespaces and a public table of the same name, no searchPath`,
    async () => {
      await withDatabase(async (url) => {
        const a = driver.connect(url, { schema: app, catalogDir: catalogDir("alpha"), max: 2 });
        const b = driver.connect(url, { schema: app, catalogDir: catalogDir("beta"), max: 2 });
        try {
          await a.connected;
          await b.connected;
          await a.notes.insert([
            { id: 1, title: "a1" },
            { id: 2, title: "a2" },
          ]);
          await b.notes.insert([
            { id: 1, title: "b1" },
            { id: 2, title: "b2" },
            { id: 3, title: "b3" },
          ]);
          expect(await counts(url)).toEqual({ alpha: 2, beta: 3, public: 1 });
          expect(
            (await a.notes.find({ limit: 10 })).map((row: { title: string }) => row.title).sort(),
          ).toEqual(["a1", "a2"]);
          expect((await b.notes.find({ limit: 10 })).length).toBe(3);
        } finally {
          await a.close();
          await b.close();
        }
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a searchPath that starts at the namespace is kept untouched`,
    async () => {
      await withDatabase(async (url) => {
        const db = driver.connect(url, {
          schema: app,
          catalogDir: catalogDir("alpha"),
          searchPath: "alpha, public",
          max: 1,
        });
        try {
          await db.connected;
          await db.notes.insert({ id: 1, title: "kept" });
          expect(await counts(url)).toEqual({ alpha: 1, beta: 0, public: 1 });
          const path = await raw(
            db.notes,
            PathRow,
            "read",
            fragment`select current_setting('search_path') as path`,
          );
          expect(path[0]?.path).toBe("alpha, public");
        } finally {
          await db.close();
        }
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: with no .okm/namespace file, searchPath names the schema the docs give`,
    async () => {
      await withDatabase(async (url) => {
        // A runtime with no file system reads no file, which is a catalog directory with none.
        const missing = join(tmpdir(), "okm-no-such-catalog-dir");
        const bare = driver.connect(url, { schema: app, catalogDir: missing, max: 1 });
        try {
          await bare.connected;
          await bare.notes.insert({ id: 1, title: "public" });
        } finally {
          await bare.close();
        }
        expect(await counts(url)).toEqual({ alpha: 0, beta: 0, public: 2 });
        const db = driver.connect(url, {
          schema: app,
          catalogDir: missing,
          searchPath: '"alpha"',
          max: 1,
        });
        try {
          await db.connected;
          await db.notes.insert({ id: 1, title: "alpha" });
        } finally {
          await db.close();
        }
        expect(await counts(url)).toEqual({ alpha: 1, beta: 0, public: 2 });
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a searchPath that does not start at the namespace still writes to the namespace`,
    async () => {
      await withDatabase(async (url) => {
        let id = 0;
        for (const searchPath of ["beta", "public", "public, alpha"]) {
          const db = driver.connect(url, {
            schema: app,
            catalogDir: catalogDir("alpha"),
            searchPath,
            max: 1,
          });
          try {
            await db.connected;
            id += 1;
            await db.notes.insert({ id, title: searchPath });
          } finally {
            await db.close();
          }
        }
        // Statements name their schema, so the path picks no table.
        expect(await counts(url)).toEqual({ alpha: 3, beta: 0, public: 1 });
      });
    },
    60_000,
  );
}

postgresTest(
  gate,
  "a table that exists only in public is not reached from a namespace client",
  async () => {
    await withDatabase(async (url) => {
      const sql = postgres(url, { max: 1 });
      try {
        await sql.unsafe("create table public.legacy (id integer primary key)");
        await sql.unsafe("insert into public.legacy values (1)");
      } finally {
        await sql.end({ timeout: 1 });
      }
      const withLegacy = schema({
        tables: [notes, table("legacy", { id: t.integer().primaryKey() })],
      });
      const db = connectPostgres(url, {
        schema: withLegacy,
        catalogDir: catalogDir("alpha"),
        max: 1,
      });
      try {
        await db.connected;
        const error = await caught(() => db.legacy.find({ limit: 5 }));
        expect(error).toBeInstanceOf(OkmError);
        expect(String((error as OkmError).message)).toContain("legacy");
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "the raw sql handle resolves an unqualified name in the namespace",
  async () => {
    await withDatabase(async (url) => {
      const db = connectPostgres(url, { schema: app, catalogDir: catalogDir("beta"), max: 1 });
      try {
        await db.connected;
        await db.notes.insert([
          { id: 1, title: "x" },
          { id: 2, title: "y" },
        ]);
        const rows = await raw(
          db.notes,
          CountRow,
          "read",
          fragment`select count(*)::text as n from notes`,
        );
        expect(rows[0]?.n).toBe("2");
        const where = await raw(
          db.notes,
          FirstRow,
          "read",
          fragment`select (current_schemas(false))[1] as first`,
        );
        expect(where[0]?.first).toBe("beta");
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

const SETTINGS = sessionSettings({ userId: { name: "app.ns_user", type: "text" } });
const withSettings = schema({ tables: [notes] });

const tenanted = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  tables: [table("notes", { id: t.integer().primaryKey(), title: t.text() })],
});

postgresTest(
  gate,
  "a transaction client and the with() and for() clients write in the namespace",
  async () => {
    await withDatabase(async (url) => {
      const sql = postgres(url, { max: 1 });
      try {
        await sql.unsafe("alter table alpha.notes add column tenant_id text");
        await sql.unsafe("alter table beta.notes add column tenant_id text");
        await sql.unsafe("alter table public.notes add column tenant_id text");
      } finally {
        await sql.end({ timeout: 1 });
      }
      const plain = connectPostgres(url, { schema: app, catalogDir: catalogDir("alpha"), max: 2 });
      const scoped = connectPostgres(url, {
        schema: withSettings,
        session: SETTINGS,
        catalogDir: catalogDir("alpha"),
        max: 2,
      });
      const tenant = connectPostgres(url, {
        schema: tenanted,
        catalogDir: catalogDir("alpha"),
        max: 2,
      });
      try {
        await plain.connected;
        await scoped.connected;
        await tenant.connected;
        await plain.tx(async (tx) => {
          await tx.notes.insert({ id: 1, title: "in tx" });
        });
        await scoped.with({ userId: "u1" }).notes.insert({ id: 2, title: "with" });
        await tenant.for({ tenantId: "acme" }).notes.insert({ id: 3, title: "for" });
        expect(await counts(url)).toEqual({ alpha: 3, beta: 0, public: 1 });
      } finally {
        await plain.close();
        await scoped.close();
        await tenant.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "two clients of two namespaces write concurrently in one process",
  async () => {
    await withDatabase(async (url) => {
      const a = connectPostgres(url, { schema: app, catalogDir: catalogDir("alpha"), max: 4 });
      const b = connectPg(url, { schema: app, catalogDir: catalogDir("beta"), max: 4 });
      try {
        await a.connected;
        await b.connected;
        // The inserts commit before the transactions update their rows. A `tx()` that
        // is not awaited behind an insert may run first: postgres.js 4 leases its own
        // connection for `reserve()` and does not queue it behind earlier statements.
        const inserts: Promise<unknown>[] = [];
        for (let id = 1; id <= 40; id++) {
          inserts.push(a.notes.insert({ id, title: `a${String(id)}` }));
          inserts.push(b.notes.insert({ id, title: `b${String(id)}` }));
        }
        await Promise.all(inserts);
        const updates: Promise<unknown>[] = [];
        for (let id = 10; id <= 40; id += 10) {
          updates.push(
            a.tx(async (tx) => {
              await tx.notes.update({ where: { id }, set: { title: "tx-a" } });
            }),
            b.tx(async (tx) => {
              await tx.notes.update({ where: { id }, set: { title: "tx-b" } });
            }),
          );
        }
        await Promise.all(updates);
        expect(await counts(url)).toEqual({ alpha: 40, beta: 40, public: 1 });
        expect((await a.notes.find({ where: { title: "tx-a" }, limit: 50 })).length).toBe(4);
        expect((await b.notes.find({ where: { title: "tx-b" }, limit: 50 })).length).toBe(4);
      } finally {
        await a.close();
        await b.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "the default namespace sends the same startup SQL and no search path",
  async () => {
    await withDatabase(async (url) => {
      const { versionQuery, versionSql } = await import("../src/runtime/server-check.js");
      expect(versionSql("public")).toBe(versionQuery);
      for (const recorded of [undefined, "public"]) {
        const db = connectPostgres(url, {
          schema: app,
          catalogDir: catalogDir(recorded),
          max: 1,
        });
        try {
          await db.connected;
          await db.notes.insert({ id: 1, title: "default" });
          const path = await raw(
            db.notes,
            PathRow,
            "read",
            fragment`select current_setting('search_path') as path`,
          );
          expect(path[0]?.path).toBe('"$user", public');
          expect(await counts(url)).toEqual({ alpha: 0, beta: 0, public: 2 });
        } finally {
          await db.close();
        }
        const sql = postgres(url, { max: 1 });
        try {
          await sql.unsafe("delete from public.notes where id = 1");
        } finally {
          await sql.end({ timeout: 1 });
        }
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a pool the caller opened without the namespace path writes to the namespace, and so does one opened with it",
  async () => {
    await withDatabase(async (url) => {
      const bare = openPostgres({ url, max: 1 });
      const unpathed = connectPostgres(bare, { schema: app, catalogDir: catalogDir("alpha") });
      try {
        await unpathed.connected;
        await unpathed.notes.insert({ id: 2, title: "bare pool" });
      } finally {
        await bare.close();
      }
      const pool = openPostgres({ url, max: 1, searchPath: '"alpha"' });
      const db = connectPostgres(pool, { schema: app, catalogDir: catalogDir("alpha") });
      try {
        await db.connected;
        await db.notes.insert({ id: 1, title: "own pool" });
        expect(await counts(url)).toEqual({ alpha: 2, beta: 0, public: 1 });
      } finally {
        await pool.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a primary and a replica in a topology both start at the namespace",
  async () => {
    await withDatabase(async (url) => {
      const db = await connectPostgres(topology({ primary: url, replicas: [url] }), {
        schema: app,
        catalogDir: catalogDir("beta"),
        max: 2,
      });
      try {
        await db.connected;
        await db.notes.insert({ id: 1, title: "routed" });
        expect(await counts(url)).toEqual({ alpha: 0, beta: 1, public: 1 });
        expect((await db.notes.find({ limit: 5 })).map((row) => row.title)).toEqual(["routed"]);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

// One test per PGlite boot: a cold boot takes over a second, and three do not fit one test.
test("PGlite starts at the namespace and keeps one session path", async () => {
  const dir = catalogDir("alpha");
  const pool = await openPglite({ searchPath: '"alpha"' });
  try {
    await pool.execute("create schema alpha");
    await pool.execute("create table alpha.notes (id integer primary key, title text not null)");
    await pool.execute("create table public.notes (id integer primary key, title text not null)");
    const db = await connectPglite(pool, { schema: app, catalogDir: dir });
    await db.connected;
    await db.notes.insert({ id: 1, title: "pglite" });
    const path = await raw(
      db.notes,
      PathRow,
      "read",
      fragment`select current_setting('search_path') as path`,
    );
    expect(path[0]?.path).toBe("alpha");
    expect((await pool.execute("select count(*) from alpha.notes")).rows[0]?.[0]).toBe("1");
    expect((await pool.execute("select count(*) from public.notes")).rows[0]?.[0]).toBe("0");
  } finally {
    await pool.close();
  }
});

test("PGlite opened without a search path still writes to the namespace", async () => {
  const dir = catalogDir("alpha");
  const bare = await openPglite({});
  try {
    await bare.execute("create schema alpha");
    await bare.execute("create table alpha.notes (id integer primary key, title text not null)");
    const unpathed = await connectPglite(bare, { schema: app, catalogDir: dir });
    await unpathed.connected;
    await unpathed.notes.insert({ id: 1, title: "bare" });
    expect((await bare.execute("select count(*) from alpha.notes")).rows[0]?.[0]).toBe("1");
  } finally {
    await bare.close();
  }
});

test("a PGlite the client opens itself starts at the namespace", async () => {
  const dir = catalogDir("alpha");
  const own = await connectPglite(undefined, { schema: app, catalogDir: dir });
  await own.connected;
  const path = await raw(
    own.notes,
    PathRow,
    "read",
    fragment`select current_setting('search_path') as path`,
  );
  expect(path[0]?.path).toBe("alpha");
  await own.close();
});

test("Neon over HTTP cannot keep a session path and says so", async () => {
  const url = "postgres://u:p@127.0.0.1:1/db";
  const named = await caught(() =>
    connectNeon(url, {
      schema: app,
      transport: Neon.http,
      catalogDir: catalogDir("alpha"),
    } as never),
  );
  expect(named).toBeInstanceOf(OkmError);
  expect((named as OkmError).code).toBe("OKM1804");
  expect((named as OkmError).message).toBe(
    'The catalog namespace is "alpha", and Neon over HTTP cannot keep a search path: every statement is its own request.',
  );
  const explicit = await caught(() =>
    connectNeon(url, { schema: app, transport: Neon.http, searchPath: "alpha" } as never),
  );
  expect((explicit as OkmError).code).toBe("OKM1111");
  expect((explicit as OkmError).message).toContain("`searchPath`");
});
