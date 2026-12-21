/**
 * `prepared: named()` on Bun.sql, against a real server.
 *
 * Every case reads `statements()` or the frames on the wire to say which
 * client ran the call. Values are compared with what the default client reads
 * from the same rows.
 */

import { expect } from "bun:test";

import { open } from "../src/adapters/pg/bunsql.js";
import { startFrameProxy } from "../packages/harness/src/frame-proxy.js";
import { openNamed, type NamedBench } from "../packages/harness/src/bun-named.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";

const gate = await loadPostgresGate();

const app = schema({
  casing: "snake",
  tables: [
    table("kv", {
      id: t.text().primaryKey(),
      slug: t.text().unique().nullable(),
      note: t.text().nullable(),
      v: t.jsonb().nullable(),
      at: t.timestamptz({ mode: "date" }).nullable(),
    }),
    table("cells", {
      id: t.text().primaryKey(),
      big: t.bigint().nullable(),
      small: t.smallint().nullable(),
      u: t.uuid().nullable(),
      day: t.date({ mode: "iso" }).nullable(),
      i: t.integer().nullable(),
      b: t.boolean().nullable(),
      n: t.numeric().nullable(),
      r: t.real().nullable(),
      d: t.double().nullable(),
      y: t.bytea().nullable(),
    }),
  ],
});

type Row = Record<string, unknown>;
type Table = {
  one(query: unknown): Promise<Row | null>;
  find(query: unknown): { all(reason: string): Promise<Row[]> };
  insert(row: unknown, options?: unknown): Promise<unknown>;
  update(target: unknown, options?: unknown): Promise<unknown>;
  delete(target: unknown, options?: unknown): Promise<unknown>;
};
const tableOf = (db: unknown, name: "kv" | "cells"): Table =>
  (db as Record<string, Table>)[name] as Table;

/** Runs `fn` on a fresh bench and closes it. */
async function bench<T>(
  fn: (b: NamedBench<typeof app>) => Promise<T>,
  config: Parameters<typeof openNamed>[1] = {},
): Promise<T> {
  const b = await openNamed(app, config);
  try {
    return await fn(b);
  } finally {
    await b.close();
  }
}

const seen = async (b: NamedBench<typeof app>) => (await b.db.statements()).routed;

// ---- routing -------------------------------------------------------------

postgresTest(gate, "a get by key runs named and returns the row", async () => {
  await bench(async (b) => {
    await tableOf(b.db, "kv").insert({ id: "a", note: "x" });
    const before = await seen(b);
    const row = await tableOf(b.db, "kv").one({ where: { id: "a" } });
    expect(row).toMatchObject({ id: "a", note: "x" });
    const after = await seen(b);
    expect(after.named - before.named).toBe(1);
  });
});

postgresTest(gate, "a get that misses runs named and returns null", async () => {
  await bench(async (b) => {
    const row = await tableOf(b.db, "kv").one({ where: { id: "nope" } });
    expect(row).toBeNull();
    expect((await seen(b)).named).toBe(1);
  });
});

postgresTest(gate, "a get by a unique column runs named", async () => {
  await bench(async (b) => {
    await tableOf(b.db, "kv").insert({ id: "a", slug: "s" });
    const row = await tableOf(b.db, "kv").one({ where: { slug: "s" } });
    expect(row).toMatchObject({ id: "a" });
    expect((await seen(b)).named).toBe(2);
  });
});

postgresTest(gate, "an insert of one row runs named", async () => {
  await bench(async (b) => {
    await tableOf(b.db, "kv").insert({ id: "a", note: "x" });
    expect((await seen(b)).named).toBe(1);
    expect(await tableOf(b.plain(), "kv").one({ where: { id: "a" } })).toMatchObject({ note: "x" });
  });
});

postgresTest(gate, "an upsert runs named and updates the row", async () => {
  await bench(async (b) => {
    const kv = tableOf(b.db, "kv");
    await kv.insert({ id: "a", note: "x" });
    await kv.insert({ id: "a", note: "y" }, { onConflict: { on: "id", update: ["note"] } });
    expect((await seen(b)).named).toBe(2);
    expect(await tableOf(b.plain(), "kv").one({ where: { id: "a" } })).toMatchObject({ note: "y" });
  });
});

postgresTest(gate, "an insert that ignores a conflict runs named", async () => {
  await bench(async (b) => {
    const kv = tableOf(b.db, "kv");
    await kv.insert({ id: "a", note: "x" });
    await kv.insert({ id: "a", note: "y" }, { onConflict: "ignore" });
    expect((await seen(b)).named).toBe(2);
    expect(await tableOf(b.plain(), "kv").one({ where: { id: "a" } })).toMatchObject({ note: "x" });
  });
});

postgresTest(gate, "an update by key runs named", async () => {
  await bench(async (b) => {
    const kv = tableOf(b.db, "kv");
    await kv.insert({ id: "a", note: "x" });
    await kv.update({ where: { id: "a" }, set: { note: "z" } });
    expect((await seen(b)).named).toBe(2);
    expect(await tableOf(b.plain(), "kv").one({ where: { id: "a" } })).toMatchObject({ note: "z" });
  });
});

postgresTest(gate, "a delete by key runs named", async () => {
  await bench(async (b) => {
    const kv = tableOf(b.db, "kv");
    await kv.insert({ id: "a" });
    await kv.delete({ where: { id: "a" } });
    expect((await seen(b)).named).toBe(2);
    expect(await tableOf(b.plain(), "kv").one({ where: { id: "a" } })).toBeNull();
  });
});

// ---- what stays unnamed --------------------------------------------------

postgresTest(gate, "a filter that is not a key stays unnamed", async () => {
  await bench(async (b) => {
    await tableOf(b.db, "kv").insert({ id: "a", note: "x" });
    const rows = await tableOf(b.db, "kv")
      .find({ where: { note: "x" } })
      .all("one row");
    expect(rows).toHaveLength(1);
    const report = await b.db.statements();
    expect(report.unnamedBecause["not-a-key-lookup"]).toBe(1);
  });
});

postgresTest(gate, "a read of an integer column stays unnamed and returns the value", async () => {
  await bench(async (b) => {
    const cells = tableOf(b.db, "cells");
    await cells.insert({ id: "a", i: 7, b: true });
    const before = (await seen(b)).named;
    const row = await cells.one({ where: { id: "a" } });
    expect(row).toMatchObject({ i: 7, b: true });
    expect((await seen(b)).named).toBe(before);
    expect((await b.db.statements()).unnamedBecause["result-type"]).toBeGreaterThan(0);
  });
});

postgresTest(gate, "a write that returns an integer column stays unnamed", async () => {
  await bench(async (b) => {
    const cells = tableOf(b.db, "cells");
    const row = (await cells.insert({ id: "a", i: 9 })) as Row;
    expect(row).toMatchObject({ i: 9 });
    expect((await seen(b)).named).toBe(0);
  });
});

postgresTest(gate, "a call inside tx() runs unnamed", async () => {
  await bench(async (b) => {
    await tableOf(b.db, "kv").insert({ id: "a" });
    const named = (await seen(b)).named;
    const row = await (
      b.db as unknown as { tx(fn: (tx: unknown) => Promise<Row | null>): Promise<Row | null> }
    ).tx((tx) => tableOf(tx, "kv").one({ where: { id: "a" } }));
    expect(row).toMatchObject({ id: "a" });
    expect((await seen(b)).named).toBe(named);
  });
});

postgresTest(gate, "a batch runs unnamed", async () => {
  await bench(async (b) => {
    const kv = b.db as unknown as {
      batch(ops: unknown[]): Promise<unknown>;
      kv: { insert(row: unknown): unknown };
    };
    await kv.batch([kv.kv.insert({ id: "a" }), kv.kv.insert({ id: "b" })]);
    expect((await seen(b)).named).toBe(0);
  });
});

postgresTest(gate, "the default never opens the second client", async () => {
  const proxy = await startFrameProxy(primaryUrl());
  try {
    const b = await openNamed(app, { url: proxy.url, prepared: undefined });
    try {
      await tableOf(b.db, "kv").insert({ id: "a" });
      await tableOf(b.db, "kv").one({ where: { id: "a" } });
      expect(await b.db.statements()).toEqual({
        mode: "unnamed",
        breaker: "closed",
        routed: { named: 0, unnamed: 0, fallback: 0 },
        unnamedBecause: {},
      });
      expect(proxy.connections()).toBe(1);
    } finally {
      await b.close();
    }
  } finally {
    await proxy.close();
  }
});

postgresTest(
  gate,
  "named mode opens the second client on the first named call, not before",
  async () => {
    const proxy = await startFrameProxy(primaryUrl());
    try {
      const b = await openNamed(app, { url: proxy.url });
      try {
        await b.db.statements();
        const before = proxy.connections();
        await tableOf(b.db, "kv").insert({ id: "a" });
        await tableOf(b.db, "kv")
          .find({ where: { note: "x" } })
          .all("one row");
        // The first named call checks the endpoint on three short-lived connections of its own
        // (`sharesServerConnections`), then opens the named client's one connection.
        expect(proxy.connections()).toBe(before + 3 + 1);
        await tableOf(b.db, "kv").one({ where: { id: "a" } });
        expect(proxy.connections()).toBe(before + 3 + 1);
      } finally {
        await b.close();
      }
    } finally {
      await proxy.close();
    }
  },
);

postgresTest(gate, "the default does not load the named module", async () => {
  const code = `
    import { open } from "./src/adapters/pg/bunsql.js";
    const pool = open({ url: ${JSON.stringify(primaryUrl())} });
    await pool.execute("select 1");
    const loaded = Object.keys(require.cache).filter((path) => /bunsql-named|runtime\\/named/.test(path));
    await pool.close();
    console.log(JSON.stringify(loaded));
  `;
  const run = Bun.spawnSync(["bun", "-e", code], { cwd: new URL("..", import.meta.url).pathname });
  expect(run.stderr.toString()).toBe("");
  expect(JSON.parse(run.stdout.toString())).toEqual([]);
});

postgresTest(gate, "named mode loads the module once a hinted call arrives", async () => {
  const code = `
    import { open } from "./src/adapters/pg/bunsql.js";
    import { named } from "./src/runtime/pg/named.js";
    const pool = open({ url: ${JSON.stringify(primaryUrl())}, prepared: named() });
    await pool.execute("select $1::text", ["x"], { named: { text: "select $1::text", columns: [25], write: false } });
    const loaded = Object.keys(require.cache).filter((path) => /bunsql-named/.test(path));
    await pool.close();
    console.log(JSON.stringify(loaded.length));
  `;
  const run = Bun.spawnSync(["bun", "-e", code], { cwd: new URL("..", import.meta.url).pathname });
  expect(run.stderr.toString()).toBe("");
  expect(JSON.parse(run.stdout.toString())).toBe(1);
});

// ---- the wire ------------------------------------------------------------

postgresTest(gate, "a warm get sends 3 frontend messages named and 5 unnamed", async () => {
  const proxy = await startFrameProxy(primaryUrl());
  try {
    const warm = async (b: NamedBench<typeof app>): Promise<Record<string, number>> => {
      const kv = tableOf(b.db, "kv");
      await kv.insert({ id: "a" });
      for (let i = 0; i < 8; i += 1) await kv.one({ where: { id: "a" } });
      proxy.reset();
      await kv.one({ where: { id: "a" } });
      return proxy.frames();
    };
    const named = await bench(warm, { url: proxy.url });
    const unnamed = await bench(warm, { url: proxy.url, prepared: undefined });
    expect(named).toEqual({ Bind: 1, Execute: 1, Sync: 1 });
    expect(unnamed).toEqual({ Parse: 1, Bind: 1, Describe: 1, Execute: 1, Sync: 1 });
  } finally {
    await proxy.close();
  }
});

postgresTest(gate, "1,500 distinct shapes stop at 512 named and send no Close frame", async () => {
  const proxy = await startFrameProxy(primaryUrl());
  const pool = open({ url: proxy.url, prepared: named({ max: 1 }), max: 1 });
  try {
    for (let i = 0; i < 1_500; i += 1) {
      const text = `select $1::text as c${String(i)}`;
      const result = await pool.execute(text, ["x"], {
        named: { text, columns: [25], write: false },
      } as never);
      expect(result.rows).toEqual([["x"]]);
    }
    const report = await (
      (pool as unknown as Record<symbol, { report(): Promise<Record<string, unknown>> }>)[
        Symbol.for("okm.statements")
      ] as { report(): Promise<Record<string, unknown>> }
    ).report();
    expect(report.routed).toEqual({ named: 512, unnamed: 988, fallback: 0 });
    expect(report.unnamedBecause).toEqual({ cap: 988 });
    expect(proxy.frames().Close ?? 0).toBe(0);
  } finally {
    await pool.close();
    await proxy.close();
  }
});

// ---- parity: every parameter class, then every result class ---------------

type Cell = { readonly column: string; readonly title: string; readonly value: unknown };

const PARAMS: readonly Cell[] = [
  { column: "small", title: "int2", value: -7 },
  { column: "i", title: "int4", value: -13 },
  { column: "big", title: "int8", value: "9007199254740993" },
  { column: "n", title: "numeric", value: "12345.6789" },
  { column: "r", title: "float4", value: 1.5 },
  { column: "d", title: "float8", value: 2.5 },
  { column: "b", title: "bool", value: true },
  { column: "u", title: "uuid", value: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f" },
  { column: "day", title: "date", value: "2026-01-02" },
  { column: "y", title: "bytea", value: new Uint8Array([1, 2, 255]) },
];

for (const cell of PARAMS) {
  postgresTest(
    gate,
    `a ${cell.title} parameter written named reads back equal on the default client`,
    async () => {
      await bench(async (b) => {
        const cells = tableOf(b.db, "cells");
        await cells.insert({ id: "k", [cell.column]: cell.value }, { returning: ["id"] });
        expect((await seen(b)).named).toBe(1);
        const row = await tableOf(b.plain(), "cells").one({ where: { id: "k" } });
        expect(row?.[cell.column]).toEqual(cell.value);
      });
    },
  );
}

const RESULTS = PARAMS.filter((cell) => ["small", "big", "u", "day"].includes(cell.column));

for (const cell of RESULTS) {
  postgresTest(gate, `a ${cell.title} result read named equals the default read`, async () => {
    await bench(async (b) => {
      await tableOf(b.plain(), "cells").insert({ id: "k", [cell.column]: cell.value });
      const read = await tableOf(b.db, "cells").one({
        where: { id: "k" },
        select: ["id", cell.column],
      });
      expect(read).toEqual({ id: "k", [cell.column]: cell.value });
      expect((await seen(b)).named).toBe(1);
    });
  });
}

postgresTest(gate, "a timestamptz written and read named equals the default read", async () => {
  await bench(async (b) => {
    const at = new Date("2026-01-02T03:04:05.123Z");
    await tableOf(b.db, "kv").insert({ id: "t", at });
    const named = await tableOf(b.db, "kv").one({ where: { id: "t" } });
    const plain = await tableOf(b.plain(), "kv").one({ where: { id: "t" } });
    expect(named?.at).toEqual(at);
    expect(named).toEqual(plain as Row);
    expect((await seen(b)).named).toBe(2);
  });
});

const JSON_VALUES: readonly [string, unknown][] = [
  ["the string 123", "123"],
  ["the string true", "true"],
  ["the string null", "null"],
  ["a string that holds an object", '{"a":1}'],
  ["an object", { a: 1, b: [1, 2, { c: "d" }] }],
  ["an array", [1, "two", null, { three: 3 }]],
  ["a number", 123],
  ["a float", 1.5],
  ["true", true],
  ["null", null],
];

for (const [title, value] of JSON_VALUES) {
  postgresTest(gate, `jsonb ${title} is stored the same named and unnamed`, async () => {
    await bench(async (b) => {
      await tableOf(b.db, "kv").insert({ id: "named", v: value });
      await tableOf(b.plain(), "kv").insert({ id: "plain", v: value });
      expect((await seen(b)).named).toBe(1);
      const stored = await b.admin.unsafe(
        `select id, v::text as v from ${b.schemaName}.kv order by id`,
      );
      expect(stored[0]?.v).toBe(stored[1]?.v);
      const read = await tableOf(b.db, "kv").one({ where: { id: "named" } });
      expect((read?.v ?? null) as unknown).toEqual(value as never);
      expect((await seen(b)).named).toBe(2);
    });
  });
}

postgresTest(gate, "a jsonb update by key stores a string that looks like JSON once", async () => {
  await bench(async (b) => {
    await tableOf(b.db, "kv").insert({ id: "a", v: { x: 1 } });
    await tableOf(b.db, "kv").update({ where: { id: "a" }, set: { v: "123" } });
    const stored = await b.admin.unsafe(`select v::text as v from ${b.schemaName}.kv`);
    expect(stored[0]?.v).toBe('"123"');
    expect((await seen(b)).named).toBe(2);
  });
});

// ---- the share of hot calls an engine-shaped workload sends named ------------

const engine = schema({
  casing: "snake",
  tables: [
    table("kv", {
      key: t.text().primaryKey(),
      value: t.jsonb().nullable(),
      updatedAt: t.timestamptz({ mode: "date" }).nullable(),
    }),
    table("runs", {
      id: t.uuid().primaryKey(),
      run: t.text(),
      seq: t.bigint(),
      at: t.timestamptz({ mode: "date" }),
    }),
    table("signals", { id: t.uuid().primaryKey(), topic: t.text(), payload: t.jsonb().nullable() }),
    table("counted", { key: t.text().primaryKey(), version: t.integer() }),
  ],
});

postgresTest(
  gate,
  "key-value get, set, delete, and a runs append run named; a signal fan-out read and an integer column do not",
  async () => {
    const b = await openNamed(engine);
    try {
      const db = b.db as unknown as Record<string, Table>;
      const id = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
      const route = async (call: () => Promise<unknown>): Promise<"named" | "unnamed"> => {
        const before = (await b.db.statements()).routed.named;
        await call();
        return (await b.db.statements()).routed.named > before ? "named" : "unnamed";
      };
      const seen = {
        set: await route(() =>
          db.kv!.insert(
            { key: "a", value: { n: 1 }, updatedAt: new Date() },
            { onConflict: { on: "key", update: ["value", "updatedAt"] } },
          ),
        ),
        get: await route(() => db.kv!.one({ where: { key: "a" } })),
        append: await route(() => db.runs!.insert({ id, run: "r1", seq: "1", at: new Date() })),
        fanout: await route(() =>
          db.signals!.find({ where: { topic: "t" } }).all("a topic is small"),
        ),
        delete: await route(() => db.kv!.delete({ where: { key: "a" } })),
        counted: await route(() => db.counted!.insert({ key: "a", version: 1 })),
      };
      expect(seen).toEqual({
        set: "named",
        get: "named",
        append: "named",
        fanout: "unnamed",
        delete: "named",
        counted: "unnamed",
      });
    } finally {
      await b.close();
    }
  },
);
