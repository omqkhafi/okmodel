/**
 * What changed between postgres.js 3 and 4.2, one proof each, on a real server.
 *
 * postgres.js 4 rewrote the pool, the connection and the protocol layer. The
 * adapter sends every value as wire text, so the changes that touch JS types
 * (a `Date` outside UTC, `sql.array()`, an epoch number for a timestamp) never
 * reach it. These tests say so, and pin the changes that do:
 *
 * - `watch` keeps one listen connection, and `stop` leaves no stray backend
 * - a transaction the server rolls back at COMMIT rejects with the server's error
 * - a statement on a handle after COMMIT or ROLLBACK rejects and writes nothing
 * - `Date`, `bigint`, array, `jsonb`, and domain values round-trip
 * - a JS number for a timestamp column is refused, not read as epoch milliseconds
 * - the first run of a statement (one more round trip) does not break named caching
 * - `sql.array()` (removed in postgres.js 4) is not used in `src`
 * - `ssl: "require"` against a server without TLS is `unavailable` (`SSL_NOT_SUPPORTED`)
 */

import { expect } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { withClient } from "../packages/harness/src/client-matrix.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { repoRoot } from "../scripts/root.js";
import { OkmError } from "../src/contracts/error.js";
import {
  bigint,
  date,
  fragment,
  integer,
  jsonb,
  raw,
  schema,
  t,
  table,
  text,
  timestamp,
  timestamptz,
} from "../src/dialects/pg/index.js";
import { connect, Ssl } from "../src/runtime/pg/postgresjs.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();
const test = driverTest(gate, "postgres.js");

/** What the tests use of a transaction handle. */
type Handle = {
  readonly notes: {
    insert(row: { id: number; title: string }): Promise<unknown>;
  };
};

class Count {
  n = 0;
}

const orders = table("orders", { id: integer().primaryKey(), status: text() }, { watch: watch() });
const watched = schema({ casing: "snake", tables: [orders] });

const notes = table("notes", { id: integer().primaryKey(), title: text() });
const plain = schema({ casing: "snake", tables: [notes] });

const values = table("vals", {
  id: integer().primaryKey(),
  at: timestamptz({ mode: "date" }),
  local: timestamp({ mode: "date" }),
  day: date({ mode: "date" }),
  big: bigint({ as: "bigint" }),
  wide: bigint({ as: "number" }),
  tags: text().array(),
  nums: integer().array(),
  doc: jsonb<{ readonly a: number; readonly b: readonly string[] }>(),
  mail: t.domain("mail_d", text(), "position('@' in value) > 1"),
});
const typed = schema({ casing: "snake", tables: [values] });

type Db<S extends typeof plain | typeof watched> = ReturnType<typeof connect<S>>;

async function withDatabase<const S extends typeof plain | typeof watched>(
  app: S,
  fn: (db: Awaited<Db<S>>, admin: ReturnType<typeof openPostgres>, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  const db = connect(database.url, { schema: app, max: 2 });
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await db.connected;
    await fn(db as never, admin, database.url);
  } finally {
    await db.close();
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

async function listenBackends(url: string): Promise<number> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe(
      "select count(*)::int as n from pg_stat_activity where application_name = 'okm-listen' and datname = current_database()",
    );
    return Number((rows[0] as unknown as { n: number }).n);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function until(ready: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(25);
  }
}

test("watch keeps one listen connection for every subscription and closes it with the last", async () => {
  await withDatabase(watched, async (db, _admin, url) => {
    expect(await listenBackends(url)).toBe(0);
    const left = db.orders.watch(() => undefined);
    const right = db.orders.watch(() => undefined);
    await left.run();
    await right.run();
    expect(await listenBackends(url)).toBe(1);
    await left.stop();
    await Bun.sleep(100);
    expect(await listenBackends(url)).toBe(1);
    let wakes = 0;
    const again = db.orders.watch(() => {
      wakes += 1;
    });
    await again.run();
    const before = wakes;
    await db.orders.insert({ id: 1, status: "open" });
    await until(async () => wakes > before);
    expect(await listenBackends(url)).toBe(1);
    await right.stop();
    await again.stop();
    await until(async () => (await listenBackends(url)) === 0);
  });
}, 30_000);

test("a transaction the server rolls back at COMMIT rejects with the server's error", async () => {
  await withDatabase(plain, async (db, admin) => {
    // A deferred constraint is checked when COMMIT runs, so the server ends the transaction there.
    await admin.unsafe(
      "alter table notes add constraint notes_title_once unique (title) deferrable initially deferred",
    );
    await db.notes.insert({ id: 1, title: "a" });
    const failure = await db
      .tx(async (tx) => {
        await tx.notes.insert({ id: 2, title: "a" });
      })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OkmError);
    expect(String((failure as OkmError).message)).toContain("notes_title_once");
    expect(await db.notes.find({ limit: 10 })).toEqual([{ id: 1, title: "a" }]);
    // The connection is clean for the next call.
    await db.notes.insert({ id: 3, title: "c" });
    expect(await db.notes.count()).toBe(2);
  });
}, 30_000);

test("a statement on a transaction handle after COMMIT or ROLLBACK rejects and writes nothing", async () => {
  await withClient("postgres.js", plain, async (db) => {
    const handles: Handle[] = [];
    await db.tx(async (tx) => {
      handles.push(tx);
      await tx.notes.insert({ id: 1, title: "kept" });
    });
    const afterCommit = await handles[0]?.notes
      .insert({ id: 2, title: "late" })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(afterCommit).toBeInstanceOf(OkmError);

    await db
      .tx(async (tx) => {
        handles.push(tx);
        await tx.notes.insert({ id: 3, title: "undone" });
        throw new Error("roll back");
      })
      .catch(() => undefined);
    const afterRollback = await handles[1]?.notes
      .insert({ id: 4, title: "late" })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(afterRollback).toBeInstanceOf(OkmError);

    expect(await db.notes.find({ limit: 10 })).toEqual([{ id: 1, title: "kept" }]);
  });
}, 30_000);

test("Date, bigint, array, jsonb, and domain values round-trip", async () => {
  await withClient("postgres.js", typed, async (db) => {
    const at = new Date("2026-03-29T01:30:00.123Z");
    const local = new Date("2026-10-25T00:30:00.000Z");
    const day = new Date("2026-12-31T00:00:00.000Z");
    const row = {
      id: 1,
      at,
      local,
      day,
      big: 9007199254740993n,
      wide: 4503599627370497,
      tags: ["a", "b,c", 'd"e', "f\\g", "NULL"],
      nums: [1, 2, 2147483647],
      doc: { a: 1, b: ["x", "y"] },
      mail: "a@b.c",
    };
    await db.vals.insert(row);
    const [found] = await db.vals.find({ where: { id: 1 }, limit: 1 });
    expect(found?.at.toISOString()).toBe(at.toISOString());
    expect(found?.local.toISOString()).toBe(local.toISOString());
    expect(found?.day.toISOString().slice(0, 10)).toBe("2026-12-31");
    expect(found?.big).toBe(9007199254740993n);
    expect(found?.wide).toBe(4503599627370497);
    expect(found?.tags).toEqual(row.tags);
    expect(found?.nums).toEqual(row.nums);
    expect(found?.doc).toEqual(row.doc);
    expect(found?.mail).toBe("a@b.c");
    const refused = await db.vals
      .insert({ ...row, id: 2, mail: "nope" })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(OkmError);
  });
}, 30_000);

test("a JS number for a timestamp column is refused, not stored as epoch milliseconds", async () => {
  await withClient("postgres.js", typed, async (db) => {
    const epoch = Date.UTC(2026, 0, 2, 3, 4, 5);
    const base = {
      id: 1,
      at: new Date(0),
      local: new Date(0),
      day: new Date(0),
      big: 1n,
      wide: 1,
      tags: [],
      nums: [],
      doc: { a: 1, b: [] },
      mail: "a@b.c",
    };
    const refused = await db.vals
      .insert({ ...base, at: epoch as unknown as Date })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(OkmError);
    expect(await db.vals.count()).toBe(0);
  });
}, 30_000);

test("the first run of a statement does not stop named statements from being reused", async () => {
  await withClient(
    "postgres.js",
    plain,
    async (db) => {
      await db.notes.insert({ id: 1, title: "a" });
      const named = async (): Promise<number> => {
        const [row] = await raw(
          db.notes,
          Count,
          "read",
          fragment`select count(*) as n from pg_prepared_statements`,
        );
        return Number(row?.n);
      };
      const afterInsert = await named();
      await db.notes.find({ where: { title: "a" }, limit: 1 });
      // The first run prepares the statement once, after one more round trip for its types.
      expect(await named()).toBe(afterInsert + 1);
      for (let run = 0; run < 3; run += 1) {
        expect(await db.notes.find({ where: { title: "a" }, limit: 1 })).toEqual([
          { id: 1, title: "a" },
        ]);
      }
      // The same text on the same connection reuses it.
      expect(await named()).toBe(afterInsert + 1);
    },
    { prepared: "named" },
  );
}, 30_000);

test("sql.array() is not used in src", async () => {
  const found: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) visit(path);
      else if (/\.[cm]?tsx?$/.test(name)) {
        const text = readFileSync(path, "utf8");
        if (/\b(?:sql|tx|reserved|client|pool)\w*\.array\s*\(/.test(text)) found.push(path);
      }
    }
  };
  visit(join(repoRoot(), "src"));
  expect(found).toEqual([]);
});

test("ssl require against a server without TLS is unavailable", async () => {
  const db = connect(primaryUrl(), { schema: plain, ssl: Ssl.require });
  try {
    const failure = await db.notes
      .count()
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OkmError);
    expect((failure as OkmError).kind).toBe("unavailable");
  } finally {
    await db.close();
  }
}, 30_000);
