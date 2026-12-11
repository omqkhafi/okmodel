/**
 * `testing()` keeps a prepared template for a catalog that repeats, and at most three
 * (decision:testing-reuses-a-prepared-template-and-isolates-each-call).
 *
 * The first call for a catalog applies it and keeps nothing. The second applies it and keeps
 * a dump. The third and later calls start from the dump. Every database here is real PGlite. `watched` forwards a pool unchanged and records the
 * `create table` statements `testing()` sends, so a test can tell a catalog apply from a copy.
 */

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open } from "../src/adapters/pg/pglite.js";
import {
  claimTemplate,
  MAX_RETAINED,
  retainedTemplates,
} from "../src/adapters/pg/pglite-template.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { pgvector } from "../src/dialects/pg/ext/pgvector.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import type { TestingSchema } from "../src/tooling/testing/facts.js";
import { testing, type Testing } from "../src/tooling/testing/index.js";
import {
  programFor,
  ROW_SECURITY_VARIANTS,
  rowSecurityFlags,
  type RowSecurityVariant,
} from "./row-security-fixtures.js";

setDefaultTimeout(60_000);
const LONG = 300_000;

const counters = table("counters", { id: t.identity(), label: t.text() });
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
  const harness = await testing(watch.pool, { schema: source });
  return { harness, pool: await watch.pool, applied: watch.applied };
}

type Opened<S extends TestingSchema> = Awaited<ReturnType<typeof opened<S>>>;

/** The first, second, and third call for one catalog, in that order. */
async function three<const S extends TestingSchema>(
  source: S,
): Promise<readonly [Opened<S>, Opened<S>, Opened<S>]> {
  const first = await opened(source);
  const second = await opened(source);
  const third = await opened(source);
  return [first, second, third];
}

async function closeAll(all: readonly { readonly harness: { close(): Promise<void> } }[]) {
  for (const one of all) await one.harness.close();
}

const stub = {
  exec: () => Promise.resolve(),
  dumpDataDir: () => Promise.resolve(new Blob(["dump"])),
};
let stubbed = 0;

/** Retains one dump without a database: two claims of a new key, the second publishes. */
async function retainStub(): Promise<void> {
  stubbed += 1;
  const key = `stub:${String(stubbed)}`;
  await claimTemplate(key);
  await (await claimTemplate(key)).publish(stub);
}

test("the number of dumps kept is three", () => {
  expect(MAX_RETAINED).toBe(3);
});

test("the first call for a catalog applies it and keeps nothing", async () => {
  const app = fresh("fresh1");
  const before = retainedTemplates();
  const first = await opened(app);
  try {
    expect(first.applied.length).toBe(3);
    expect(retainedTemplates()).toBe(before);
  } finally {
    await first.harness.close();
  }
});

test("the second call applies the catalog and keeps the dump", async () => {
  const app = fresh("fresh1b");
  const first = await opened(app);
  const before = retainedTemplates();
  const second = await opened(app);
  try {
    expect(second.applied.length).toBe(3);
    expect(retainedTemplates()).toBe(Math.min(before + 1, MAX_RETAINED));
  } finally {
    await first.harness.close();
    await second.harness.close();
  }
});

test("the third call applies no catalog statement", async () => {
  const app = fresh("fresh1c");
  const all = await three(app);
  try {
    expect(all.map((one) => one.applied.length)).toEqual([3, 3, 0]);
  } finally {
    await closeAll(all);
  }
});

test("a call after the earlier databases closed still applies no catalog statement", async () => {
  const app = fresh("fresh2");
  const first = await opened(app);
  await first.harness.close();
  const second = await opened(app);
  await second.harness.close();
  const third = await opened(app);
  await third.harness.close();
  const fourth = await opened(app);
  try {
    expect(fourth.applied.length).toBe(0);
    expect(await fourth.harness.db.items.find({ limit: 100 })).toEqual([]);
  } finally {
    await fourth.harness.close();
  }
});

test("a third call that arrives while the second is applying waits for it and applies nothing", async () => {
  const app = fresh("fresh3");
  const first = await opened(app);
  const two = watched(open());
  const three = watched(open());
  const second = testing(two.pool, { schema: app });
  while (two.applied.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  const third = testing(three.pool, { schema: app });
  const [a, b] = await Promise.all([second, third]);
  try {
    expect(two.applied.length).toBe(3);
    expect(three.applied.length).toBe(0);
    await a.db.items.insert({ name: "in second" });
    expect(await b.db.items.find({ limit: 100 })).toEqual([]);
  } finally {
    await first.harness.close();
    await a.close();
    await b.close();
  }
});

test("a second call that fails while applying does not strand a waiting call", async () => {
  const app = fresh("fresh4");
  const first = await opened(app);
  const failing = watched(open(), /create table "public"\."items"/);
  const clean = watched(open());
  const second = testing(failing.pool, { schema: app });
  const secondOutcome = second.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : "rejected"),
  );
  while (failing.applied.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  const waiting = await testing(clean.pool, { schema: app });
  try {
    expect(await secondOutcome).toBe("injected failure");
    expect(clean.applied.length).toBe(3);
    expect(await waiting.db.items.find({ limit: 100 })).toEqual([]);
  } finally {
    await first.harness.close();
    await waiting.close();
    await (await failing.pool).close();
  }
});

test("a changed catalog builds its own template and the old one stays usable", async () => {
  const app = fresh("fresh5");
  const wider = schema({
    tables: [counters, items, table("fresh5", { id: t.id() }), table("extras", { id: t.id() })],
  });
  const before = await opened(app);
  const changed = await opened(wider);
  const again = await opened(app);
  const reused = await opened(app);
  try {
    expect(before.applied.length).toBe(3);
    expect(changed.applied.length).toBe(4);
    expect(again.applied.length).toBe(3);
    expect(reused.applied.length).toBe(0);
    expect(
      Number(await scalar(changed.pool, "select count(*) from pg_class where relname = 'extras'")),
    ).toBe(1);
    expect(
      Number(await scalar(reused.pool, "select count(*) from pg_class where relname = 'extras'")),
    ).toBe(0);
  } finally {
    await closeAll([before, changed, again, reused]);
  }
});

/** The first, second, and third database, written to, then a fourth that starts afterwards. */
async function writtenThenLate<const S extends TestingSchema>(
  source: S,
  write: (one: Opened<S>, index: number) => Promise<void>,
): Promise<{ readonly all: readonly Opened<S>[]; readonly late: Opened<S> }> {
  const all = await three(source);
  for (const [index, one] of all.entries()) await write(one, index);
  return { all, late: await opened(source) };
}

test("rows written in the first, second, and third database reach no other database", async () => {
  const { all, late } = await writtenThenLate(fresh("fresh6"), async (one, index) => {
    await one.harness.db.items.insert({ name: `row ${String(index)}` });
  });
  try {
    for (const [index, one] of all.entries()) {
      const names = (await one.harness.db.items.find({ limit: 100 })).map((row) => row.name);
      expect(names).toEqual([`row ${String(index)}`]);
    }
    expect(late.applied.length).toBe(0);
    expect(await late.harness.db.items.find({ limit: 100 })).toEqual([]);
  } finally {
    await closeAll([...all, late]);
  }
});

test("sequence values advanced in one database move no other database", async () => {
  const { all, late } = await writtenThenLate(fresh("fresh7"), async (one, index) => {
    for (let n = 0; n <= index; n += 1) await one.harness.db.counters.insert({ label: "x" });
  });
  try {
    const next = await Promise.all(
      all.map(async (one) => Number((await one.harness.db.counters.insert({ label: "y" })).id)),
    );
    expect(next).toEqual([2, 3, 4]);
    expect(Number((await late.harness.db.counters.insert({ label: "z" })).id)).toBe(1);
  } finally {
    await closeAll([...all, late]);
  }
});

test("a role created in one database is invisible to every other database", async () => {
  const { all, late } = await writtenThenLate(fresh("fresh8"), async (one, index) => {
    await one.pool.execute(`create role from_${String(index)}`);
  });
  const roles =
    "select string_agg(rolname, ',' order by rolname) from pg_roles where rolname like 'from\\_%'";
  try {
    for (const [index, one] of all.entries()) {
      expect(await scalar(one.pool, roles)).toBe(`from_${String(index)}`);
    }
    expect(await scalar(late.pool, roles)).toBe(null);
  } finally {
    await closeAll([...all, late]);
  }
});

test("a database setting written in one database reaches no other database", async () => {
  const { all, late } = await writtenThenLate(fresh("fresh9"), async (one, index) => {
    await one.pool.execute(`alter database postgres set work_mem = '${String(9 + index)}MB'`);
  });
  const setting = "select setconfig::text from pg_db_role_setting where setdatabase <> 0";
  try {
    for (const [index, one] of all.entries()) {
      expect(await scalar(one.pool, setting)).toBe(`{work_mem=${String(9 + index)}MB}`);
    }
    expect(await scalar(late.pool, setting)).toBe(undefined);
  } finally {
    await closeAll([...all, late]);
  }
});

test("closing one database leaves the others, and the next one, working", async () => {
  const app = fresh("fresh10");
  const all = await three(app);
  const [first, second, third] = all;
  await second.harness.close();
  try {
    const afterClose = await second.pool.execute("select 1").then(
      () => "open",
      () => "closed",
    );
    expect(afterClose).toBe("closed");
    await first.harness.db.items.insert({ name: "kept" });
    await third.harness.db.items.insert({ name: "kept" });
    const next = await opened(app);
    try {
      expect(next.applied.length).toBe(0);
      expect(await next.harness.db.items.find({ limit: 100 })).toEqual([]);
    } finally {
      await next.harness.close();
    }
  } finally {
    await first.harness.close();
    await third.harness.close();
  }
});

test(
  "thirty distinct catalogs in one process keep at most three dumps",
  async () => {
    const start = retainedTemplates();
    const names = Array.from({ length: 30 }, (_, index) => `many${String(index)}`);
    for (const name of names) {
      const one = await opened(schema({ tables: [table(name, { id: t.id() })] }));
      expect(one.applied.length).toBe(1);
      await one.harness.close();
    }
    expect(retainedTemplates()).toBe(start);
    for (const name of names.slice(0, 6)) {
      const one = await opened(schema({ tables: [table(name, { id: t.id() })] }));
      await one.harness.close();
      expect(retainedTemplates()).toBeLessThanOrEqual(MAX_RETAINED);
    }
    expect(retainedTemplates()).toBe(MAX_RETAINED);
  },
  LONG,
);

test(
  "a key that was evicted builds again, keeps its dump again, and then serves copies",
  async () => {
    const apps = [fresh("evictA"), fresh("evictB"), fresh("evictC"), fresh("evictD")] as const;
    for (const app of apps) {
      await (await opened(app)).harness.close();
      await (await opened(app)).harness.close();
    }
    expect(retainedTemplates()).toBe(MAX_RETAINED);
    const rebuilt = await opened(apps[0]);
    const served = await opened(apps[0]);
    try {
      expect(rebuilt.applied.length).toBe(3);
      expect(served.applied.length).toBe(0);
      await rebuilt.harness.db.items.insert({ name: "rebuilt" });
      expect(await served.harness.db.items.find({ limit: 100 })).toEqual([]);
      expect(retainedTemplates()).toBe(MAX_RETAINED);
    } finally {
      await rebuilt.harness.close();
      await served.harness.close();
    }
  },
  LONG,
);

test("a copy that is open keeps working when its dump is evicted", async () => {
  const app = fresh("fresh11");
  const [first, second, third] = await three(app);
  try {
    for (let n = 0; n < MAX_RETAINED; n += 1) await retainStub();
    await third.harness.db.items.insert({ name: "after eviction" });
    expect((await third.harness.db.items.find({ limit: 100 })).map((row) => row.name)).toEqual([
      "after eviction",
    ]);
    const next = await opened(app);
    try {
      expect(next.applied.length).toBe(3);
    } finally {
      await next.harness.close();
    }
  } finally {
    await closeAll([first, second, third]);
  }
});

test("a call that holds a dump when it is evicted still starts from it", async () => {
  const app = fresh("fresh12");
  const first = await opened(app);
  const second = await opened(app);
  const watchedPool = open().then((real) => {
    const claim = real as unknown as { prepareTemplate: (key: string) => Promise<unknown> };
    const prepare = claim.prepareTemplate;
    return new Proxy(real, {
      get(target, key) {
        if (key !== "prepareTemplate") return Reflect.get(target, key) as unknown;
        return async (name: string) => {
          const ticket = await prepare(name);
          for (let n = 0; n < MAX_RETAINED; n += 1) await retainStub();
          return ticket;
        };
      },
    });
  });
  const held = await testing(watchedPool, { schema: app });
  try {
    await held.db.items.insert({ name: "held" });
    expect((await held.db.items.find({ limit: 100 })).length).toBe(1);
    expect(
      Number(
        await scalar(await watchedPool, "select count(*) from pg_class where relname = 'items'"),
      ),
    ).toBe(1);
  } finally {
    await first.harness.close();
    await second.harness.close();
    await held.close();
  }
});

const dir = mkdtempSync(join(tmpdir(), "okm-testing-template-"));
let written = 0;

async function load(variant: RowSecurityVariant): Promise<Parameters<typeof testing>[1]["schema"]> {
  written += 1;
  const path = join(dir, `schema-${String(written)}.ts`);
  writeFileSync(path, programFor(variant));
  return ((await import(path)) as { default: Parameters<typeof testing>[1]["schema"] }).default;
}

for (const variant of ROW_SECURITY_VARIANTS) {
  test(`the first, second, and third database store the same row-security flags: ${variant.title}`, async () => {
    const source = await load(variant);
    const pools = [await open(), await open(), await open()];
    const all = [];
    for (const pool of pools) all.push(await testing(pool, { schema: source }));
    try {
      for (const pool of pools) expect(await rowSecurityFlags(pool)).toEqual(variant.expected);
    } finally {
      for (const one of all) await one.close();
    }
  });
}

const vec = pgvector();
const docs = table("docs", { id: t.id(), body: t.text(), embedding: vec.vector(3) });
const withVector = schema({ tables: [docs], extensions: [vec] });

test("pgvector works in the first, second, and third database, and the rows stay apart", async () => {
  const original = await testing(open(), { schema: withVector });
  const builder = await testing(open(), { schema: withVector });
  const copy = await testing(open(), { schema: withVector });
  try {
    await original.db.docs.insert({ body: "near", embedding: [1, 0, 0] });
    await builder.db.docs.insert({ body: "builder", embedding: [0, 0, 1] });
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
    expect((await builder.db.docs.find({ limit: 100 })).map((row) => row.body)).toEqual([
      "builder",
    ]);
  } finally {
    await original.close();
    await builder.close();
    await copy.close();
  }
});

process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
