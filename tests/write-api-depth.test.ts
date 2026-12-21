/**
 * Write API depth on PGlite: counter upsert, limited delete, insert counts, Date fragments.
 *
 * Real Postgres proofs (EXPLAIN, parallel increments, driver parity, the 100,000-row
 * timings) are `write-api-depth-pg.test.ts`.
 *
 * decision:counter-upsert-limited-delete-insert-counts-fragment-dates
 */

import { expect, test } from "bun:test";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  t,
  fragment,
  ident,
  inc,
  index,
  json,
  lt,
  raw,
  schema,
  table,
} from "../src/dialects/pg/index.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { WRITE_PARAM_BUDGET } from "../src/runtime/write.js";
import { record } from "../src/tooling/testing/record.js";
import { testing } from "../src/tooling/testing/index.js";

const TENANT_A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const TENANT_B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";

const rateHits = table(
  "rateHits",
  {
    id: t.id(),
    key: t.text(),
    windowStart: t.text(),
    hits: t.integer(),
    label: t.text(),
    meta: t.jsonb().nullable(),
  },
  { unique: { window: ["key", "windowStart"] } },
);

const tags = table("tags", {
  id: t.id(),
  name: t.text().unique(),
  color: t.text(),
});

const notes = table("notes", {
  id: t.text().primaryKey(),
  title: t.text(),
  version: t.integer(),
});

const events = table(
  "events",
  {
    id: t.text().primaryKey(),
    createdAt: t.timestamptz(),
  },
  { indexes: (columns) => [index(columns.createdAt)] },
);

const hits = table(
  "hits",
  {
    id: t.id(),
    key: t.text(),
    windowStart: t.text(),
    hits: t.integer(),
  },
  { unique: { window: ["key", "windowStart"] } },
);

const scopedEvents = table(
  "scopedEvents",
  {
    id: t.text().primaryKey(),
    createdAt: t.timestamptz(),
  },
  { indexes: (columns) => [index(columns.createdAt)] },
);

const app = schema({
  casing: "snake",
  tables: [rateHits, tags, notes, events],
});

const tenantApp = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [hits, scopedEvents],
});

test("an invalid Date is OKM1125 before any SQL", () => {
  try {
    void fragment`created_at < ${new Date(Number.NaN)}`;
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    if (error instanceof OkmError) {
      expect(error.code).toBe("OKM1125");
      expect(error.message).toContain("invalid Date");
    }
    return;
  }
  throw new Error("expected OKM1125");
});

test("onConflict update accepts inc, a plain value, and json.set in one statement", async () => {
  const harness = await testing(openPglite(), { schema: app });
  try {
    const db = harness.db;
    const described = await db.rateHits
      .insert(
        { key: "k", windowStart: "w", hits: 1, label: "a", meta: { n: 0 } },
        {
          onConflict: {
            on: ["key", "windowStart"],
            update: { hits: inc(1), label: "b", meta: json.set(["n"], 1) },
          },
        },
      )
      .sql();
    const text = described.statements[0]?.text ?? "";
    expect(described.statements).toHaveLength(1);
    expect(text).toContain(
      'on conflict ("key", "window_start") do update set "hits" = "public"."rate_hits"."hits" +',
    );
    expect(text).toContain('"label" = ');
    expect(text).toContain("jsonb_set(");
    expect(text).toContain("returning ");
    await harness.expectQueries(1, async () => {
      const row = await db.rateHits.insert(
        { key: "k", windowStart: "w", hits: 1, label: "a", meta: { n: 0 } },
        {
          onConflict: {
            on: ["key", "windowStart"],
            update: { hits: inc(1), label: "b", meta: json.set(["n"], 1) },
          },
        },
      );
      expect(row.hits).toBe(1);
      expect(row.label).toBe("a");
    });
    const again = await db.rateHits.insert(
      { key: "k", windowStart: "w", hits: 1, label: "b", meta: { n: 0 } },
      {
        onConflict: {
          on: ["key", "windowStart"],
          update: { hits: inc(1), label: "c", meta: json.set(["n"], 2) },
        },
      },
    );
    expect(again.hits).toBe(2);
    expect(again.label).toBe("c");
    expect(again.meta).toEqual({ n: 2 });
    expect(await db.rateHits.count()).toBe(1);

    const columnList = await db.tags
      .insert({ name: "ship", color: "red" }, { onConflict: { on: "name", update: ["color"] } })
      .sql();
    expect(columnList.statements[0]?.text).toContain(
      'on conflict ("name") do update set "color" = excluded."color"',
    );

    await expectCode(
      db.tags.insert({ name: "ship", color: "red" }, {
        onConflict: { on: "name", update: ["color"], return: true },
      } as never),
      "OKM1120",
    );
  } finally {
    await harness.close();
  }
});

test("twenty increments of one key on PGlite land on one row", async () => {
  const harness = await testing(openPglite(), { schema: app });
  try {
    const db = harness.db;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        db.rateHits.insert(
          { key: "hot", windowStart: "w", hits: 1, label: "n", meta: null },
          { onConflict: { on: ["key", "windowStart"], update: { hits: inc(1) } } },
        ),
      ),
    );
    const rows = await db.rateHits.find({ where: { key: "hot" }, limit: 5 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hits).toBe(20);
  } finally {
    await harness.close();
  }
});

test("a conflicting key under tenant B leaves tenant A's counter untouched", async () => {
  const harness = await testing(openPglite(), { schema: tenantApp });
  try {
    const db = harness.db;
    const a = db.for({ tenantId: TENANT_A });
    const b = db.for({ tenantId: TENANT_B });
    const described = await b.hits
      .insert(
        { key: "k", windowStart: "w", hits: 1 },
        { onConflict: { on: ["key", "windowStart"], update: { hits: inc(1) } } },
      )
      .sql();
    const text = described.statements[0]?.text ?? "";
    expect(text).toContain('on conflict ("tenant_id", "key", "window_start") do update set "hits"');
    expect(text).toContain('"hits"."hits"');
    await a.hits.insert({ key: "k", windowStart: "w", hits: 5 });
    await b.hits.insert({ key: "k", windowStart: "w", hits: 1 });
    const bumped = await b.hits.insert(
      { key: "k", windowStart: "w", hits: 1 },
      { onConflict: { on: ["key", "windowStart"], update: { hits: inc(1) } } },
    );
    expect(bumped.hits).toBe(2);
    expect(bumped.tenantId).toBe(TENANT_B);
    const kept = await a.hits.find({ where: { key: "k" }, limit: 5 });
    expect(kept).toHaveLength(1);
    expect(kept[0]?.hits).toBe(5);
    expect(kept[0]?.tenantId).toBe(TENANT_A);
  } finally {
    await harness.close();
  }
});

test("delete limit takes any N matching rows and refuses a bad bound", async () => {
  const harness = await testing(openPglite(), { schema: app });
  try {
    const db = harness.db;
    const cutoff = "2024-06-01T00:00:00.000Z";
    await db.events.insert([
      { id: "e1", createdAt: "2024-01-01T00:00:00.000Z" },
      { id: "e2", createdAt: "2024-02-01T00:00:00.000Z" },
      { id: "e3", createdAt: "2024-03-01T00:00:00.000Z" },
      { id: "e4", createdAt: "2024-04-01T00:00:00.000Z" },
      { id: "e5", createdAt: "2024-12-01T00:00:00.000Z" },
    ]);
    const described = await db.events.delete({ where: { createdAt: lt(cutoff) }, limit: 2 }).sql();
    const text = described.statements[0]?.text ?? "";
    expect(
      text.startsWith(
        'delete from "public"."events" as t where (t.tableoid, t.ctid) in (select s.tableoid, s.ctid from "public"."events" as s where ',
      ),
    ).toBe(true);
    expect(text.indexOf(" where ")).toBeLessThan(text.indexOf(" limit "));
    expect(text).not.toContain("order by");
    const first = await db.events.delete({ where: { createdAt: lt(cutoff) }, limit: 2 });
    expect(first).toEqual({ count: 2 });
    const second = await db.events.delete({ where: { createdAt: lt(cutoff) }, limit: 2 });
    expect(second.count).toBe(2);
    const third = await db.events.delete({ where: { createdAt: lt(cutoff) }, limit: 2 });
    expect(third.count).toBe(0);
    expect(await db.events.count()).toBe(1);

    for (const limit of [0, -1, 1.5, 2_147_483_648]) {
      await expectCode(
        db.events.delete({ where: { createdAt: lt(cutoff) }, limit } as never),
        "OKM1121",
      );
    }
    await expectCode(
      db.events.delete({ where: { createdAt: lt(cutoff) }, orderBy: { id: "asc" } } as never),
      "OKM1120",
    );
    const every = await db.events.delete({ limit: 10 }).all("drop a page of events");
    expect(every.count).toBe(1);
  } finally {
    await harness.close();
  }
});

test("a limited delete never touches another tenant", async () => {
  const harness = await testing(openPglite(), { schema: tenantApp });
  try {
    const db = harness.db;
    const a = db.for({ tenantId: TENANT_A });
    const b = db.for({ tenantId: TENANT_B });
    const old = "2024-01-01T00:00:00.000Z";
    await a.scopedEvents.insert([
      { id: "a1", createdAt: old },
      { id: "a2", createdAt: old },
      { id: "a3", createdAt: old },
    ]);
    await b.scopedEvents.insert([
      { id: "b1", createdAt: old },
      { id: "b2", createdAt: old },
      { id: "b3", createdAt: old },
    ]);
    const described = await a.scopedEvents
      .delete({ where: { createdAt: lt("2024-06-01T00:00:00.000Z") }, limit: 2 })
      .sql();
    const text = described.statements[0]?.text ?? "";
    const limitAt = text.indexOf(" limit ");
    const tenantAt = text.indexOf('"tenant_id"');
    expect(tenantAt).toBeGreaterThan(0);
    expect(tenantAt).toBeLessThan(limitAt);
    expect(text).toContain(" as s where ");
    expect(text).toContain("(t.tableoid, t.ctid) in (select ");
    const removed = await a.scopedEvents.delete({ limit: 2 }).all("drop a page for A");
    expect(removed.count).toBe(2);
    expect(await a.scopedEvents.count()).toBe(1);
    expect(await b.scopedEvents.count()).toBe(3);
    const kept = await b.scopedEvents.find({ limit: 10 });
    expect(kept.map((row) => row.id).sort()).toEqual(["b1", "b2", "b3"]);
  } finally {
    await harness.close();
  }
});

test("returning false counts inserted rows, including chunks and ignore", async () => {
  const harness = await testing(openPglite(), { schema: app });
  try {
    const db = harness.db;
    const one = await db.notes.insert({ id: "n1", title: "a", version: 1 }, { returning: false });
    expect(one).toEqual({ count: 1 });
    expect("rows" in one).toBe(false);
    const ignored = await db.tags.insert(
      [
        { name: "ship", color: "green" },
        { name: "ship", color: "red" },
        { name: "hold", color: "blue" },
      ],
      { returning: false, onConflict: "ignore" },
    );
    expect(ignored.count).toBe(2);
    expect(await db.tags.count()).toBe(2);

    const perRow = 3;
    const chunk = Math.floor(WRITE_PARAM_BUDGET / perRow);
    const total = chunk + 1;
    const rows = Array.from({ length: total }, (_, index) => ({
      id: `c${String(index)}`,
      title: "t",
      version: 1,
    }));
    const planned = await db.notes.insert(rows, { returning: false }).sql();
    expect(planned.statements.length).toBe(2);
    let count = 0;
    await harness.expectQueries(2, async () => {
      ({ count } = await db.notes.insert(rows, { returning: false }));
    });
    expect(count).toBe(total);
    expect(await db.notes.count()).toBe(total + 1);
  } finally {
    await harness.close();
  }
});

test("expect on a hand-written version column that matches nothing stays not_found", async () => {
  const harness = await testing(openPglite(), { schema: app });
  try {
    const db = harness.db;
    await db.notes.insert({ id: "n1", title: "a", version: 1 });
    try {
      await db.notes
        .update({ where: { id: "missing", version: 1 }, set: { title: "b" } })
        .expect(1);
    } catch (error) {
      expect(error).toBeInstanceOf(OkmError);
      if (error instanceof OkmError) expect(error.kind).toBe("not_found");
      const kept = await db.notes.one({ where: { id: "n1" } });
      expect(kept?.title).toBe("a");
      return;
    }
    throw new Error("expected not_found");
  } finally {
    await harness.close();
  }
});

test("a Date in a fragment binds as timestamptz on PGlite in a non-UTC session", async () => {
  const pool = await openPglite();
  const recording = record(pool);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) {
      await pool.execute(statement);
    }
    const db = await connectPglite(recording.pool, { schema: app });
    await db.connected;
    const cutoff = new Date("2024-06-01T00:00:00.000Z");
    await db.events.insert([
      { id: "early", createdAt: "2024-01-01T00:00:00.000Z" },
      { id: "late", createdAt: "2024-12-01T00:00:00.000Z" },
    ]);
    await pool.execute("select set_config('TimeZone', 'Asia/Riyadh', false)");
    const zone = await pool.execute("select current_setting('TimeZone')");
    expect(zone.rows[0]?.[0]).toBe("Asia/Riyadh");
    const before = recording.log.length;
    const found = await db.events.find({
      where: { createdAt: fragment`${fragment.column} < ${cutoff}` },
      limit: 5,
    });
    expect(found.map((row) => row.id)).toEqual(["early"]);
    const sent = recording.log.slice(before).filter((item) => item.text.includes("from"));
    const query = sent.find((item) => item.text.includes("::timestamptz"));
    expect(query?.text).toContain("::timestamptz");
    expect(query?.params).toContain(cutoff.toISOString());

    class EventId {
      id = "";
    }
    const rawBefore = recording.log.length;
    const rawRows = await raw(
      db.events,
      EventId,
      "read",
      fragment`select ${ident("id")} from events where ${ident("createdAt")} < ${cutoff}`,
    );
    expect(rawRows.map((row) => row.id)).toEqual(["early"]);
    const rawSent = recording.log
      .slice(rawBefore)
      .find((item) => item.text.includes("::timestamptz"));
    expect(rawSent?.text).toContain("::timestamptz");
    expect(rawSent?.params).toContain(cutoff.toISOString());
    await db.close();
  } finally {
    await pool.close();
  }
});

async function expectCode(pending: Promise<unknown>, code: string): Promise<void> {
  try {
    await pending;
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    if (error instanceof OkmError) expect(error.code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}
