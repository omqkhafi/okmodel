/**
 * One spelling per idea, and no silent no-op (decision:one-spelling-per-idea-and-no-silent-form).
 *
 * Planning refusals use a stub pool. PGlite covers the calls that need a server:
 * `returning`, stream `offset`, a named watch on a pool of one, and `named()`.
 */

import { expect, test } from "bun:test";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { arr, many, one, schema, table, t } from "../src/dialects/pg/index.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { named } from "../src/runtime/pg/named.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { listen } from "../src/runtime/pg/listen.js";
import { watch } from "../src/runtime/pg/watch.js";

const orgs = table(
  "orgs",
  { id: t.text().primaryKey() },
  { relations: { notes: many("notes", "orgId") } },
);

const notes = table(
  "notes",
  {
    id: t.text().primaryKey(),
    title: t.text(),
    tags: t.text().array().nullable(),
    orgId: t.text().references("orgs").nullable(),
  },
  { relations: { org: one("orgs", "orgId") }, watch: watch({ feed: { keep: "1d" } }) },
);

const app = schema({ casing: "snake", tables: [orgs, notes] });

const pool = {
  capabilities: {
    transactions: "interactive",
    stream: false,
    listen: false,
    cancel: false,
  },
  execute: () => Promise.resolve({ rows: [["170000", "PostgreSQL 17"]], count: 1, notices: [] }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 4, idle: 4, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
} as DriverPool;

/** Runs `body` and returns the OKM error it threw. */
async function codeOf(body: () => unknown): Promise<OkmError> {
  try {
    await body();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected a refusal");
}

test("returning is true, false, or a field list on every write", async () => {
  const db = connect(pool, { schema: app });
  await db.connected;
  const textOf = (planned: { readonly statements: readonly { readonly text: string }[] }): string =>
    (planned.statements[0]?.text ?? "").toLowerCase();
  const inserted = await db.notes.insert({ id: "a", title: "t" }, { returning: true }).sql();
  expect(textOf(inserted)).toContain("returning");
  const counted = await db.notes.insert({ id: "a", title: "t" }, { returning: false }).sql();
  expect(textOf(counted)).not.toContain("returning");
  const updated = await db.notes
    .update({ where: { id: "a" }, set: { title: "u" } }, { returning: false })
    .sql();
  expect(textOf(updated)).not.toContain("returning");
  const rows = await db.notes
    .update({ where: { id: "a" }, set: { title: "u" } }, { returning: true })
    .sql();
  expect(textOf(rows)).toContain("returning");
  const namedFields = await db.notes.insert({ id: "a", title: "t" }, { returning: ["id"] }).sql();
  expect(textOf(namedFields)).toContain("returning");
  const bad = await codeOf(() =>
    db.notes.insert({ id: "a", title: "t" }, { returning: "id" as never }).sql(),
  );
  expect(bad.code).toBe("OKM1120");
  expect(bad.message).toContain("returning");
  expect(bad.message).not.toContain("select must be a list");
});

test("expect is a chain method, and direction is not an order key", async () => {
  const db = connect(pool, { schema: app });
  await db.connected;
  const expectOption = await codeOf(() =>
    db.notes.insert({ id: "a", title: "t" }, { expect: 1 } as never).sql(),
  );
  expect(expectOption.code).toBe("OKM1120");
  expect(expectOption.fix?.summary).toContain(".expect(n)");
  const direction = await codeOf(() =>
    db.notes.find({ limit: 1, orderBy: { id: { direction: "desc" } } as never }).sql(),
  );
  expect(direction.code).toBe("OKM1120");
  expect(direction.fix?.summary).toContain("dir");
  const both = await codeOf(() =>
    db.notes.find({ limit: 1, orderBy: { id: { dir: "asc", direction: "desc" } } as never }).sql(),
  );
  expect(both.code).toBe("OKM1120");
});

test('prepared "unnamed" and false are refused', async () => {
  const unnamed = await codeOf(() => connect(pool, { schema: app, prepared: "unnamed" as never }));
  expect(unnamed.code).toBe("OKM1120");
  expect(unnamed.fix?.summary).toContain("Leave prepared out");
  const off = await codeOf(() => connect(pool, { schema: app, prepared: false as never }));
  expect(off.code).toBe("OKM1120");
});

test("watch(true) is refused", () => {
  expect(() => watch(true as never)).toThrow(OkmError);
});

test("handle calls that do nothing are refused", async () => {
  const db = connect(pool, { schema: app });
  await db.connected;
  const count = db.notes.count() as unknown as {
    required(): unknown;
    all(reason: string): unknown;
  };
  const exists = db.notes.exists() as unknown as {
    required(): unknown;
    all(reason: string): unknown;
  };
  const oneRow = db.notes.one() as unknown as { all(reason: string): unknown };
  const found = db.notes.find({ limit: 1 }) as unknown as { required(): unknown };
  for (const run of [
    () => count.required(),
    () => exists.required(),
    () => count.all("x"),
    () => exists.all("x"),
    () => oneRow.all("x"),
    () => found.required(),
  ]) {
    const error = await codeOf(run);
    expect(error.code).toBe("OKM1120");
  }
  const escaped = await db.notes
    .find({ where: { id: "a" } })
    .all("report")
    .sql();
  expect(escaped.text.length).toBeGreaterThan(0);
});

test("to-one include limit, delete allow, id with where, and an array element are refused", async () => {
  const db = connect(pool, { schema: app });
  await db.connected;
  const limit = await codeOf(() =>
    db.notes.find({ limit: 1, include: { org: { limit: 1 } } as never }).sql(),
  );
  expect(limit.code).toBe("OKM1120");
  expect(limit.message).toContain("limit");
  const allowed = await db.orgs.find({ limit: 1, include: { notes: { all: "report" } } }).sql();
  expect(allowed.text.length).toBeGreaterThan(0);
  const deleted = await codeOf(() =>
    db.notes.delete({ where: { id: "a" } }, { allow: ["title"] } as never).sql(),
  );
  expect(deleted.code).toBe("OKM1120");
  const both = await codeOf(() =>
    db.notes.update([{ id: "a", where: { id: "a" }, set: { title: "x" } }]).sql(),
  );
  expect(both.code).toBe("OKM1120");
  expect(both.message).toContain("id");
  const appended = await codeOf(() =>
    db.notes.update({ where: { id: "a" }, set: { tags: arr.append(["z", "w"] as never) } }).sql(),
  );
  expect(appended.code).toBe("OKM1120");
  expect(appended.fix?.summary).toContain("one element");
});

test("listen refuses a transaction handle", async () => {
  const fake = {
    [Symbol.for("okm.listen")]: () => ({ tx: { extras: {}, depth: 1 }, closing: {} }),
  };
  const error = await codeOf(() => listen(fake as never, "jobs", () => undefined));
  expect(error.code).toBe("OKM1120");
  expect(error.message).toContain("transaction");
});

test("PGlite: returning, stream offset, named watch, and named()", async () => {
  const opened = await openPglite();
  try {
    await opened.execute("create table orgs (id text primary key)");
    await opened.execute(
      "create table notes (id text primary key, title text not null, tags text[] not null default '{}', org_id text)",
    );
    const db = await connectPglite(opened, { schema: app });
    try {
      await db.connected;
      const row = await db.notes.insert({ id: "a", title: "one" }, { returning: true });
      expect(row).toEqual({ id: "a", title: "one", tags: [], orgId: null });
      const count = await db.notes.insert({ id: "b", title: "two" }, { returning: false });
      expect(count).toEqual({ count: 1 });
      const updated = await db.notes.update(
        { where: { id: "a" }, set: { title: "renamed" } },
        { returning: false },
      );
      expect(updated).toEqual({ count: 1 });
      const returned = await db.notes.update(
        { where: { id: "b" }, set: { title: "also" } },
        { returning: ["id", "title"] },
      );
      expect(returned).toEqual([{ id: "b", title: "also" }]);
      await db.notes.insert({ id: "c", title: "three" });
      const query = { orderBy: { id: "asc" as const }, limit: 5, offset: 1 };
      const awaited = (await db.notes.find(query)).map((row) => row.id);
      const streamed: string[] = [];
      for await (const row of db.notes.find(query).stream()) streamed.push(row.id);
      expect(streamed).toEqual(awaited);
      expect(awaited).toEqual(["b", "c"]);
      const sub = db.notes.watch("audit", () => undefined);
      const outcome = await Promise.race([
        sub.run().then(
          () => "ran",
          (error: unknown) => error,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 3_000)),
      ]);
      expect(outcome).toMatchObject({ code: "OKM1120" });
      await sub.stop();
    } finally {
      await db.close();
    }
    const namedError = await codeOf(() =>
      connectPglite(opened, { schema: app, prepared: named() } as never),
    );
    expect(namedError.code).toBe("OKM1120");
    expect(namedError.fix?.summary).toContain("cannot name statements");
  } finally {
    await opened.close();
  }
});
