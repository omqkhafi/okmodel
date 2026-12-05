/**
 * `testing()` reuses one prepared template per process
 * (decision:testing-reuses-a-prepared-template-and-isolates-each-call).
 *
 * Every database here is real PGlite. `watched` forwards a pool unchanged and records the
 * `create table` statements `testing()` sends, so a test can tell a catalog apply from a copy.
 */

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open } from "../src/adapters/pg/pglite.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { pgvector } from "../src/dialects/pg/ext/pgvector.js";
import { identity, schema, t, table } from "../src/dialects/pg/index.js";
import type { TestingSchema } from "../src/tooling/testing/facts.js";
import { testing, type Testing } from "../src/tooling/testing/index.js";
import {
  programFor,
  ROW_SECURITY_VARIANTS,
  rowSecurityFlags,
  type RowSecurityVariant,
} from "./row-security-fixtures.js";

setDefaultTimeout(60_000);

const counters = table("counters", { id: identity(), label: t.text() });
const items = table("items", { id: t.id(), name: t.text() });

/** A catalog no other test shares, so each test sees its own first build. */
function fresh<const T extends string>(tag: T) {
  return schema({ tables: [counters, items, table(tag, { id: t.id() })] });
}

/** A pool that forwards to a real one, records catalog applies, and can fail one statement. */
function watched(
  inner: Promise<DriverPool>,
  failOn?: RegExp,
): { readonly pool: Promise<DriverPool>; readonly applied: string[] } {
  const applied: string[] = [];
  const pool = inner.then(
    (real) =>
      new Proxy(real, {
        get(target, key) {
          if (key !== "execute") return Reflect.get(target, key) as unknown;
          return (...args: Parameters<DriverPool["execute"]>) => {
            const text = args[0];
            if (failOn?.test(text) === true) return Promise.reject(new Error("injected failure"));
            if (/^\s*create table/i.test(text)) applied.push(text);
            return target.execute(...args);
          };
        },
      }),
  );
  return { pool, applied };
}

async function scalar(pool: DriverPool, sql: string): Promise<unknown> {
  return (await pool.execute(sql)).rows[0]?.[0];
}

async function opened<const S extends TestingSchema>(
  source: S,
  failOn?: RegExp,
): Promise<{
  readonly harness: Testing<S>;
  readonly pool: DriverPool;
  readonly applied: string[];
}> {
  const watch = watched(open(), failOn);
  const harness = await testing(source, { driver: watch.pool });
  return { harness, pool: await watch.pool, applied: watch.applied };
}

test("the second call applies no catalog statement", async () => {
  const app = fresh("fresh1");
  const first = await opened(app);
  const second = await opened(app);
  try {
    expect(first.applied.length).toBe(3);
    expect(second.applied.length).toBe(0);
  } finally {
    await first.harness.close();
    await second.harness.close();
  }
});

test("a call after the first copy closed still applies no catalog statement", async () => {
  const app = fresh("fresh2");
  const first = await opened(app);
  await first.harness.close();
  const second = await opened(app);
  await second.harness.close();
  const third = await opened(app);
  try {
    expect(third.applied.length).toBe(0);
    expect(await third.harness.db.items.find({ limit: 100 })).toEqual([]);
  } finally {
    await third.harness.close();
  }
});

test("a second call that arrives while the first is applying waits for it and applies nothing", async () => {
  const app = fresh("fresh3");
  const one = watched(open());
  const two = watched(open());
  const first = testing(app, { driver: one.pool });
  while (one.applied.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  const second = testing(app, { driver: two.pool });
  const [a, b] = await Promise.all([first, second]);
  try {
    expect(one.applied.length + two.applied.length).toBe(3);
    expect(two.applied.length).toBe(0);
    await a.db.items.insert({ name: "in first" });
    expect(await b.db.items.find({ limit: 100 })).toEqual([]);
  } finally {
    await a.close();
    await b.close();
  }
});

test("a first call that fails while applying does not strand a waiting call", async () => {
  const app = fresh("fresh4");
  const failing = watched(open(), /create table "public"\."items"/);
  const clean = watched(open());
  const first = testing(app, { driver: failing.pool });
  const firstOutcome = first.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : "rejected"),
  );
  while (failing.applied.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  const second = await testing(app, { driver: clean.pool });
  try {
    expect(await firstOutcome).toBe("injected failure");
    expect(clean.applied.length).toBe(3);
    expect(await second.db.items.find({ limit: 100 })).toEqual([]);
  } finally {
    await second.close();
    await (await failing.pool).close();
  }
});

test("a changed catalog builds its own template and the old one stays usable", async () => {
  const app = fresh("fresh5");
  const before = await opened(app);
  const changed = await opened(
    schema({
      tables: [counters, items, table("fresh5", { id: t.id() }), table("extras", { id: t.id() })],
    }),
  );
  const after = await opened(app);
  try {
    expect(before.applied.length).toBe(3);
    expect(changed.applied.length).toBe(4);
    expect(after.applied.length).toBe(0);
    expect(
      Number(await scalar(changed.pool, "select count(*) from pg_class where relname = 'extras'")),
    ).toBe(1);
    expect(
      Number(await scalar(after.pool, "select count(*) from pg_class where relname = 'extras'")),
    ).toBe(0);
  } finally {
    await before.harness.close();
    await changed.harness.close();
    await after.harness.close();
  }
});

test("rows written in one copy are invisible to the original and to another copy", async () => {
  const app = fresh("fresh6");
  const original = await opened(app);
  const left = await opened(app);
  const right = await opened(app);
  try {
    await original.harness.db.items.insert({ name: "original" });
    await left.harness.db.items.insert({ name: "left" });
    expect((await original.harness.db.items.find({ limit: 100 })).map((row) => row.name)).toEqual([
      "original",
    ]);
    expect((await left.harness.db.items.find({ limit: 100 })).map((row) => row.name)).toEqual([
      "left",
    ]);
    expect(await right.harness.db.items.find({ limit: 100 })).toEqual([]);
  } finally {
    await original.harness.close();
    await left.harness.close();
    await right.harness.close();
  }
});

test("sequence values advanced in one copy do not move another copy or the original", async () => {
  const app = fresh("fresh7");
  const original = await opened(app);
  const left = await opened(app);
  const right = await opened(app);
  try {
    await left.harness.db.counters.insert({ label: "a" });
    const second = await left.harness.db.counters.insert({ label: "b" });
    expect(Number(second.id)).toBe(2);
    expect(Number((await right.harness.db.counters.insert({ label: "c" })).id)).toBe(1);
    expect(Number((await original.harness.db.counters.insert({ label: "d" })).id)).toBe(1);
  } finally {
    await original.harness.close();
    await left.harness.close();
    await right.harness.close();
  }
});

test("a role created in the original or in a copy is invisible to every other database", async () => {
  const app = fresh("fresh8");
  const original = await opened(app);
  await original.pool.execute("create role from_original");
  const left = await opened(app);
  const right = await opened(app);
  try {
    await left.pool.execute("create role from_left");
    const roles =
      "select string_agg(rolname, ',' order by rolname) from pg_roles where rolname like 'from\\_%'";
    expect(await scalar(original.pool, roles)).toBe("from_original");
    expect(await scalar(left.pool, roles)).toBe("from_left");
    expect(await scalar(right.pool, roles)).toBe(null);
  } finally {
    await original.harness.close();
    await left.harness.close();
    await right.harness.close();
  }
});

test("a database setting written in the original or in a copy reaches no other database", async () => {
  const app = fresh("fresh9");
  const original = await opened(app);
  await original.pool.execute("alter database postgres set work_mem = '9MB'");
  const left = await opened(app);
  const right = await opened(app);
  try {
    await left.pool.execute("alter database postgres set work_mem = '11MB'");
    const setting = "select setconfig::text from pg_db_role_setting where setdatabase <> 0";
    expect(await scalar(original.pool, setting)).toBe("{work_mem=9MB}");
    expect(await scalar(left.pool, setting)).toBe("{work_mem=11MB}");
    expect(await scalar(right.pool, setting)).toBe(undefined);
  } finally {
    await original.harness.close();
    await left.harness.close();
    await right.harness.close();
  }
});

test("closing one copy leaves the original, another copy, and the next copy working", async () => {
  const app = fresh("fresh10");
  const original = await opened(app);
  const left = await opened(app);
  const right = await opened(app);
  await left.harness.close();
  try {
    const afterClose = await left.pool.execute("select 1").then(
      () => "open",
      () => "closed",
    );
    expect(afterClose).toBe("closed");
    await original.harness.db.items.insert({ name: "kept" });
    await right.harness.db.items.insert({ name: "kept" });
    const next = await opened(app);
    try {
      expect(next.applied.length).toBe(0);
      expect(await next.harness.db.items.find({ limit: 100 })).toEqual([]);
    } finally {
      await next.harness.close();
    }
  } finally {
    await original.harness.close();
    await right.harness.close();
  }
});

const dir = mkdtempSync(join(tmpdir(), "okm-testing-template-"));
let written = 0;

async function load(variant: RowSecurityVariant): Promise<Parameters<typeof testing>[0]> {
  written += 1;
  const path = join(dir, `schema-${String(written)}.ts`);
  writeFileSync(path, programFor(variant));
  return ((await import(path)) as { default: Parameters<typeof testing>[0] }).default;
}

for (const variant of ROW_SECURITY_VARIANTS) {
  test(`the original and a copy store the same row-security flags: ${variant.title}`, async () => {
    const source = await load(variant);
    const originalPool = await open();
    const original = await testing(source, { driver: originalPool });
    const copyPool = await open();
    const copy = await testing(source, { driver: copyPool });
    try {
      expect(await rowSecurityFlags(originalPool)).toEqual(variant.expected);
      expect(await rowSecurityFlags(copyPool)).toEqual(variant.expected);
    } finally {
      await original.close();
      await copy.close();
    }
  });
}

const vec = pgvector();
const docs = table("docs", { id: t.id(), body: t.text(), embedding: vec.vector(3) });
const withVector = schema({ tables: [docs], extensions: [vec] });

test("pgvector works in the original and in a copy, and the rows stay apart", async () => {
  const original = await testing(withVector, { driver: open() });
  const copy = await testing(withVector, { driver: open() });
  try {
    await original.db.docs.insert({ body: "near", embedding: [1, 0, 0] });
    await copy.db.docs.insert([
      { body: "far", embedding: [-1, 0, 0] },
      { body: "mid", embedding: [1, 1, 0] },
    ]);
    const ranked = await copy.db.docs.find({
      select: ["body"],
      orderBy: { embedding: vec.nearest([1, 0, 0], "cosine") },
      limit: 10,
    });
    expect(ranked.map((row) => row.body)).toEqual(["mid", "far"]);
    expect((await original.db.docs.find({ limit: 100 })).map((row) => row.body)).toEqual(["near"]);
  } finally {
    await original.close();
    await copy.close();
  }
});

process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
