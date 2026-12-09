/**
 * A table validates its writes because a rule is declared on it.
 *
 * Real Postgres (PGlite). Each kind of rule turns the table on, every write
 * path validates before a statement, a table with no rule never validates, and
 * `{ validate: false }` skips one call. Neither the catalog nor the SQL changes
 * with a rule.
 */

import { afterEach, expect, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import { safe } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/pglite.js";
import { v } from "../src/runtime/validate/index.js";
import type { StandardOutcome } from "../src/runtime/validate/steps.js";
import { rejection } from "./validate-support.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

type Built = ReturnType<typeof schema>;
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A client over a fresh PGlite database that holds the schema. */
async function open_(built: Built) {
  const pool = await open();
  for (const statement of renderCatalog(built.catalog, "public")) await pool.execute(statement);
  const db = (await connect(pool, { schema: built as never })) as never as Db;
  await db.connected;
  closers.push(async () => {
    await db.close();
    await pool.close();
  });
  return db;
}

type Row = { readonly id: string; readonly title: string };
type Handle = {
  insert(
    data: unknown,
    options?: object,
  ): PromiseLike<{ readonly title: string }> & {
    sql(): Promise<unknown>;
  };
  update(input: unknown, options?: object): PromiseLike<unknown>;
  one(input: { where: { id: string } }): Promise<Row | null>;
  find(input?: object): Promise<readonly Row[]>;
};
type Db = {
  readonly connected: Promise<void>;
  readonly [table: string]: unknown;
  batch(ops: readonly unknown[]): Promise<unknown>;
  tx<T>(run: (tx: Db) => Promise<T>): Promise<T>;
  for(scope: object): Db;
  close(): Promise<void>;
};
const handle = (db: Db, name: string): Handle => db[name] as Handle;

const never = (): StandardOutcome => ({ issues: [{ message: "standard_bad" }] });
const standardRule = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    validate: (value: unknown): StandardOutcome => (value === "bad" ? never() : { value }),
  },
};

/** One table per kind of rule. Each rejects the title "bad". */
const kinds = {
  field: table("field", {
    id: t.uuid().primaryKey(),
    title: t.text().validate([v.rule((value: string) => value !== "bad", "title", "field_bad")]),
  }),
  row: table(
    "row",
    { id: t.uuid().primaryKey(), title: t.text() },
    { validate: [v.rule((row: { title?: string }) => row.title !== "bad", "title", "row_bad")] },
  ),
  derived: table(
    "derived",
    { id: t.uuid().primaryKey(), title: t.varchar(3) },
    { validate: [v.derived()] },
  ),
  standard: table("standard", {
    id: t.uuid().primaryKey(),
    title: t.text().validate([v.standard(standardRule)]),
  }),
};
const bad = { field: "bad", row: "bad", derived: "toolong", standard: "bad" } as const;

for (const [name, source] of Object.entries(kinds)) {
  test(`a ${name} rule turns the table on for insert, update, a list, and a batch`, async () => {
    const db = await open_(schema({ tables: [source] }));
    const t = handle(db, name);
    const reject = async (call: () => unknown, index?: number) => {
      const error = await rejection(call());
      expect(error.code).toBe("OKM1200");
      if (index !== undefined) expect(error.batchIndex).toBe(index);
      return error;
    };
    await reject(() => t.insert({ id: A, title: bad[name as keyof typeof bad] }));
    const list = await reject(() =>
      t.insert([
        { id: A, title: "ok" },
        { id: B, title: bad[name as keyof typeof bad] },
      ]),
    );
    expect(list.issues?.[0]?.path[0]).toBe(1);
    expect(await t.find({ limit: 100 })).toEqual([]);

    await t.insert({ id: A, title: "ok" });
    await reject(() =>
      t.update({ where: { id: A }, set: { title: bad[name as keyof typeof bad] } }),
    );
    expect((await t.one({ where: { id: A } }))?.title).toBe("ok");

    await reject(
      () =>
        db.batch([
          t.insert({ id: B, title: "fin" }),
          t.update({ where: { id: A }, set: { title: bad[name as keyof typeof bad] } }),
        ]),
      1,
    );
    expect(await t.one({ where: { id: B } })).toBeNull();
  }, 30_000);
}

test("an upsert validates the row and the update list", async () => {
  const slugs = table("slugs", {
    id: t.uuid().primaryKey(),
    slug: t.text().unique(),
    title: t.text().validate([v.min(2, "short")]),
  });
  const db = await open_(schema({ tables: [slugs] }));
  const rows = handle(db, "slugs");
  await rows.insert({ id: A, slug: "a", title: "first" });
  const conflict = { onConflict: { on: "slug", update: ["title"] } };
  const failed = await rejection(rows.insert({ id: B, slug: "a", title: "x" }, conflict));
  expect(failed.code).toBe("OKM1200");
  await rows.insert({ id: B, slug: "a", title: "second" }, conflict);
  expect((await rows.one({ where: { id: A } }))?.title).toBe("second");
}, 30_000);

test("a table with no rule never validates, and { validate: false } is a no-op there", async () => {
  const plain = table("plain", { id: t.uuid().primaryKey(), title: t.varchar(3) });
  const db = await open_(schema({ tables: [plain] }));
  const rows = handle(db, "plain");
  // The column type is `varchar(3)`, and no rule asks for the check, so the
  // body goes to Postgres, which owns the limit.
  const stored = await rejection(rows.insert({ id: A, title: "toolong" }));
  expect(stored.code).not.toBe("OKM1200");
  await rows.insert({ id: A, title: "ok" });
  await rows.insert({ id: B, title: "abc" }, { validate: false });
  expect((await rows.one({ where: { id: B } }))?.title).toBe("abc");
}, 30_000);

test("{ validate: false } skips one call on a table with a rule", async () => {
  const notes = table("notes", {
    id: t.uuid().primaryKey(),
    title: t.text().validate([v.trim(), v.min(2, "short")]),
  });
  const db = await open_(schema({ tables: [notes] }));
  const rows = handle(db, "notes");
  expect((await rejection(rows.insert({ id: A, title: " x " }))).code).toBe("OKM1200");
  await rows.insert({ id: A, title: " x " }, { validate: false });
  expect((await rows.one({ where: { id: A } }))?.title).toBe(" x ");
  await rows.update({ where: { id: A }, set: { title: " y " } }, { validate: false });
  expect((await rows.one({ where: { id: A } }))?.title).toBe(" y ");
  await rows.insert({ id: B, title: " ab " });
  expect((await rows.one({ where: { id: B } }))?.title).toBe("ab");
}, 30_000);

test("`safe()` captures the OKM1200 a declared rule raises, and a good write is ok", async () => {
  const notes = table("notes", {
    id: t.uuid().primaryKey(),
    title: t.text().validate([v.trim(), v.min(2, "short")]),
  });
  const db = await open_(schema({ tables: [notes] }));
  const call = db.notes as unknown as { insert(data: unknown): Promise<unknown> };
  const refused = await safe(call.insert({ id: A, title: "   " }));
  if (refused.ok) throw new Error("expected OKM1200");
  expect(refused.error.code).toBe("OKM1200");
  expect(refused.error.issues?.length).toBeGreaterThan(0);
  expect((await safe(call.insert({ id: B, title: " ok " }))).ok).toBe(true);
  expect(await handle(db, "notes").one({ where: { id: A } })).toBeNull();
}, 30_000);

test("a rule on one table does not turn another table on", async () => {
  const ruled = table("ruled", {
    id: t.uuid().primaryKey(),
    title: t.text().validate([v.min(2, "short")]),
  });
  const free = table("free", { id: t.uuid().primaryKey(), title: t.text() });
  const db = await open_(schema({ tables: [ruled, free] }));
  await handle(db, "free").insert({ id: A, title: "x" });
  expect((await rejection(handle(db, "ruled").insert({ id: A, title: "x" }))).code).toBe("OKM1200");
}, 30_000);

// ---- tenancy ----

const tenantNotes = table("notes", {
  id: t.id({ supplied: true }),
  title: t.text().validate([v.trim(), v.min(2, "short")]),
});
const tenantApp = schema({
  tables: [tenantNotes],
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
});

test("a scoped client validates insert, update, tx, and batch, and keeps the tenant", async () => {
  const db = await open_(tenantApp);
  const scoped = db.for({ tenantId: TENANT });
  const t = handle(scoped, "notes");
  expect((await rejection(t.insert({ id: A, title: "x" }))).code).toBe("OKM1200");
  await t.insert({ id: A, title: "  ok  " });
  expect((await t.one({ where: { id: A } }))?.title).toBe("ok");
  expect((await rejection(t.update({ where: { id: A }, set: { title: "x" } }))).code).toBe(
    "OKM1200",
  );

  const inTx = await rejection(
    scoped.tx(async (tx) => {
      await handle(tx, "notes").insert({ id: B, title: "kept?" });
      await handle(tx, "notes").insert({ id: C, title: "x" });
    }),
  );
  expect(inTx.code).toBe("OKM1200");
  expect(await handle(scoped, "notes").one({ where: { id: B } })).toBeNull();

  const batched = await rejection(
    scoped.batch([
      handle(scoped, "notes").insert({ id: B, title: "fine" }),
      handle(scoped, "notes").insert({ id: C, title: "x" }),
    ]),
  );
  expect(batched.code).toBe("OKM1200");
  expect(batched.batchIndex).toBe(1);
  expect(await handle(scoped, "notes").one({ where: { id: B } })).toBeNull();
}, 30_000);

test("a tenant key in the body is refused on a scoped client, as before", async () => {
  const db = await open_(tenantApp);
  const scoped = db.for({ tenantId: TENANT });
  const error = await rejection(
    handle(scoped, "notes").insert({ id: A, title: "ok", tenantId: TENANT }),
  );
  expect(error.code).toBe("OKM1190");
  expect(await handle(scoped, "notes").find({ limit: 10 })).toEqual([]);
}, 30_000);

// ---- interleaving ----

test("concurrent writes each keep their own verdict, async rule or not", async () => {
  const delayed = {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      validate: (value: unknown) =>
        new Promise<StandardOutcome>((resolve) =>
          setTimeout(
            () => resolve(value === "bad" ? never() : { value }),
            Math.floor(Math.random() * 12),
          ),
        ),
    },
  };
  const mixed = table("mixed", {
    id: t.integer().primaryKey(),
    title: t.text().validate([v.standard(delayed)]),
  });
  const db = await open_(schema({ tables: [mixed] }));
  const rows = handle(db, "mixed");
  const calls = Array.from({ length: 40 }, (_, index) => ({
    index,
    ok: index % 3 !== 0,
  }));
  const results = await Promise.allSettled(
    calls.map((call) =>
      rows.insert({ id: call.index, title: call.ok ? `row ${call.index}` : "bad" }),
    ),
  );
  results.forEach((result, index) => {
    const call = calls[index];
    if (call === undefined) throw new Error("missing call");
    if (call.ok) expect(result.status).toBe("fulfilled");
    else {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected")
        expect((result.reason as { code: string }).code).toBe("OKM1200");
    }
  });
  expect((await rows.find({ limit: 100 })).length).toBe(calls.filter((call) => call.ok).length);
}, 30_000);

// ---- the catalog and the SQL ----

test("a rule changes neither the catalog hash nor the SQL a write sends", async () => {
  const ruled = table("notes", {
    id: t.uuid().primaryKey(),
    title: t.text().validate([v.trim(), v.min(1, "required")]),
  });
  const free = table("notes", { id: t.uuid().primaryKey(), title: t.text() });
  const withRules = schema({ tables: [ruled] });
  const without = schema({ tables: [free] });
  expect(catalogHash(withRules.catalog)).toBe(catalogHash(without.catalog));
  const body = { id: A, title: "ok" };
  const one = await (await open_(withRules)).notes;
  const two = await (await open_(without)).notes;
  expect(JSON.stringify(await (one as Handle).insert(body).sql())).toBe(
    JSON.stringify(await (two as Handle).insert(body).sql()),
  );
}, 30_000);
