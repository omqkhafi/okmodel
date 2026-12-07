/**
 * What `prepared: "named"` does when the server or the wire says no.
 *
 * Changes to the schema under a warm statement come from a second connection.
 * Errors that the server would raise only behind a pooler come from a relay
 * that answers a batch with the ErrorResponse and does not send it on: the
 * client, the adapter, and the server are the real ones.
 */

import { SQL } from "bun";
import { expect, spyOn } from "bun:test";

import { createNamed } from "../src/adapters/pg/bunsql-named.js";
import { send } from "../src/adapters/pg/bunsql.js";
import { openNamed, type NamedBench } from "../packages/harness/src/bun-named.js";
import { startFrameProxy, type FrameProxy } from "../packages/harness/src/frame-proxy.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import {
  boolean,
  bytea,
  inc,
  integer,
  jsonb,
  schema,
  table,
  text,
} from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";

const gate = await loadPostgresGate();

const app = schema({
  casing: "snake",
  tables: [
    table("kv", { id: text().primaryKey(), note: text().nullable() }),
    table("mix", {
      id: text().primaryKey(),
      v: jsonb().nullable(),
      b: boolean().nullable(),
      y: bytea().nullable(),
      n: integer().nullable(),
    }),
  ],
});

type Row = Record<string, unknown>;
type Table = {
  one(query: unknown): Promise<Row | null>;
  insert(row: unknown, options?: unknown): Promise<unknown>;
  update(target: unknown, options?: unknown): Promise<unknown>;
};
type Bench = NamedBench<typeof app>;
const kv = (b: Bench): Table => (b.db as unknown as { kv: Table }).kv;
const mix = (b: Bench): Table => (b.db as unknown as { mix: Table }).mix;
const get = (b: Bench): Promise<Row | null> => kv(b).one({ where: { id: "a" } });
const report = (b: Bench) => b.db.statements();

/** A bench on a relay, with `kv.a` written and the get warm on the named client. */
async function warm<T>(fn: (b: Bench, proxy: FrameProxy) => Promise<T>): Promise<T> {
  const proxy = await startFrameProxy(primaryUrl());
  const b = await openNamed(app, { url: proxy.url, prepared: named({ max: 1 }) });
  try {
    await b.admin.unsafe(`set search_path to ${b.schemaName}`);
    await kv(b).insert({ id: "a", note: "x" });
    for (let run = 0; run < 3; run += 1) await get(b);
    return await fn(b, proxy);
  } finally {
    await b.close();
    await proxy.close();
  }
}

const NAMED = "okmodel-named";
const alter = (b: Bench, change: string) =>
  b.admin.unsafe(`alter table ${b.schemaName}.kv ${change}`);

// ---- schema changes under a warm statement ---------------------------------

postgresTest(
  gate,
  "ALTER COLUMN TYPE text to int4: the row is right and the shape is demoted",
  async () => {
    await warm(async (b) => {
      await alter(b, "alter column note type int4 using 0");
      expect(await get(b)).toEqual({ id: "a", note: "0" });
      expect((await report(b)).routed.fallback).toBe(1);
      expect(await get(b)).toEqual({ id: "a", note: "0" });
      const after = await report(b);
      expect(after.unnamedBecause).toEqual({ demoted: 1 });
      expect(after.breaker).toBe("closed");
    });
  },
);

postgresTest(gate, "ALTER COLUMN TYPE int4 back to text: the row stays right", async () => {
  await warm(async (b) => {
    await alter(b, "alter column note type int4 using 7");
    expect(await get(b)).toEqual({ id: "a", note: "7" });
    await alter(b, "alter column note type text using note::text || '!'");
    expect(await get(b)).toEqual({ id: "a", note: "7!" });
    expect((await report(b)).breaker).toBe("closed");
  });
});

postgresTest(
  gate,
  "ALTER COLUMN TYPE text to varchar: the row is right and the call falls back once",
  async () => {
    await warm(async (b) => {
      await alter(b, "alter column note type varchar");
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      expect((await report(b)).routed.fallback).toBe(1);
    });
  },
);

postgresTest(
  gate,
  "ADD COLUMN under an explicit column list keeps the statement named",
  async () => {
    await warm(async (b) => {
      const before = await report(b);
      await alter(b, "add column extra text");
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      const after = await report(b);
      expect(after.routed.named - before.routed.named).toBe(1);
      expect(after.routed.fallback).toBe(before.routed.fallback);
    });
  },
);

postgresTest(
  gate,
  "ALTER COLUMN TYPE inside an explicit transaction on another connection behaves the same",
  async () => {
    await warm(async (b) => {
      await b.admin.begin(async (tx) => {
        await tx.unsafe(`alter table ${b.schemaName}.kv alter column note type int4 using 5`);
      });
      expect(await get(b)).toEqual({ id: "a", note: "5" });
      expect((await report(b)).routed.fallback).toBe(1);
    });
  },
);

postgresTest(
  gate,
  "a get behind an open DDL transaction waits and returns the row after the commit",
  async () => {
    await warm(async (b) => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const ddl = b.admin.begin(async (tx) => {
        await tx.unsafe(`alter table ${b.schemaName}.kv add column extra2 text`);
        locked();
        await held;
      });
      await ready;
      const pending = get(b);
      await Bun.sleep(100);
      release();
      await ddl;
      expect(await pending).toEqual({ id: "a", note: "x" });
      expect((await report(b)).breaker).toBe("closed");
    });
  },
);

const dealloc = async (b: Bench): Promise<void> => {
  await b.admin.unsafe(
    `create function ${b.schemaName}.okm_dealloc(t text) returns text language plpgsql as $$ begin execute 'deallocate all'; return t; end $$`,
  );
  const text = "select okm_dealloc($1::text)";
  await b.pool.execute(text, ["x"], { named: { text, columns: [25], write: false } } as never);
};

postgresTest(
  gate,
  "DEALLOCATE ALL under a warm statement: one call is answered and the breaker stays closed",
  async () => {
    await warm(async (b) => {
      await dealloc(b);
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      expect((await report(b)).breaker).toBe("closed");
    });
  },
);

postgresTest(
  gate,
  "DEALLOCATE ALL under three calls at once: every call is answered, the breaker opens, the pool survives",
  async () => {
    await warm(async (b) => {
      await dealloc(b);
      const rows = await Promise.all([get(b), get(b), get(b)]);
      for (const row of rows) expect(row).toEqual({ id: "a", note: "x" });
      expect((await report(b)).breaker).toBe("open");
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      expect((await report(b)).unnamedBecause.breaker).toBe(1);
    });
  },
);

postgresTest(
  gate,
  "a failed statement in tx() leaves 25P02 as it was and the pool alive",
  async () => {
    await warm(async (b) => {
      const named = (await report(b)).routed.named;
      const run = (
        b.db as unknown as { tx(fn: (tx: { kv: Table }) => Promise<unknown>): Promise<unknown> }
      ).tx(async (tx) => {
        await tx.kv.insert({ id: "a" }).catch(() => undefined);
        return tx.kv.one({ where: { id: "a" } });
      });
      const failure = await run.then(
        () => undefined,
        (error: unknown) => String(error),
      );
      expect(failure).toMatch(/transaction is aborted/);
      expect((await report(b)).routed.named).toBe(named);
      expect(await get(b)).toEqual({ id: "a", note: "x" });
    });
  },
);

postgresTest(
  gate,
  "a slow named call keeps its answer while DDL waits for it, and the next call reads the new type",
  async () => {
    await warm(async (b) => {
      const text = "select note from kv where id = $1 and exists (select 1 from pg_sleep(0.4))";
      const slow = b.pool.execute(text, ["a"], {
        named: { text, columns: [25], write: false },
      } as never);
      await Bun.sleep(100);
      const changed = alter(b, "alter column note type int4 using 9");
      const answer = await slow;
      expect(answer.rows).toEqual([["x"]]);
      await changed;
      expect(await get(b)).toEqual({ id: "a", note: "9" });
      expect((await report(b)).routed.fallback).toBe(1);
    });
  },
);

// ---- errors a pooler produces ---------------------------------------------

postgresTest(gate, "42P05 trips the breaker at once and prints one warning", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await warm(async (b, proxy) => {
      const printed = warn.mock.calls.length;
      proxy.inject("42P05", 'prepared statement "S_1" already exists', { app: NAMED });
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      expect((await report(b)).breaker).toBe("open");
      for (let run = 0; run < 3; run += 1) expect(await get(b)).toEqual({ id: "a", note: "x" });
      const lines = warn.mock.calls.slice(printed).map((call) => String(call[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("help:");
      expect(lines[0]).toContain("max_prepared_statements");
      expect((await report(b)).unnamedBecause).toEqual({ breaker: 3 });
    });
  } finally {
    warn.mockRestore();
  }
});

postgresTest(
  gate,
  "26000 trips the breaker at the second one inside a minute, not the first",
  async () => {
    await warm(async (b, proxy) => {
      proxy.inject("26000", 'prepared statement "S_1" does not exist', { app: NAMED, times: 2 });
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      expect((await report(b)).breaker).toBe("closed");
      proxy.inject("26000", 'prepared statement "S_1" does not exist', { app: NAMED, times: 2 });
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      expect((await report(b)).breaker).toBe("open");
    });
  },
);

postgresTest(gate, "0A000 never trips the breaker and the call is answered unnamed", async () => {
  await warm(async (b, proxy) => {
    for (let run = 0; run < 4; run += 1) {
      proxy.inject("0A000", "cached plan must not change result type", { app: NAMED, times: 2 });
      expect(await get(b)).toEqual({ id: "a", note: "x" });
    }
    const after = await report(b);
    expect(after.breaker).toBe("closed");
    expect(after.routed.fallback).toBe(4);
  });
});

postgresTest(
  gate,
  "XX000 cache lookup failed for type demotes the shape and leaves the breaker closed",
  async () => {
    await warm(async (b, proxy) => {
      proxy.inject("XX000", "cache lookup failed for type 16999", { app: NAMED });
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      expect(await get(b)).toEqual({ id: "a", note: "x" });
      const after = await report(b);
      expect(after.breaker).toBe("closed");
      expect(after.unnamedBecause).toEqual({ demoted: 1 });
      expect(after.routed.fallback).toBe(1);
    });
  },
);

postgresTest(gate, "08P01 trips the breaker at once", async () => {
  await warm(async (b, proxy) => {
    proxy.inject("08P01", "invalid message format", { app: NAMED });
    expect(await get(b)).toEqual({ id: "a", note: "x" });
    expect((await report(b)).breaker).toBe("open");
  });
});

postgresTest(gate, "a write refused with 0A000 runs once, unnamed", async () => {
  await warm(async (b, proxy) => {
    await mix(b).insert({ id: "m", n: 1 }, { returning: ["id"] });
    await mix(b).update({ where: { id: "m" }, set: { n: inc(1) } });
    proxy.inject("0A000", "cached plan must not change result type", { app: NAMED, times: 2 });
    await mix(b).update({ where: { id: "m" }, set: { n: inc(1) } });
    const rows = await b.admin.unsafe(`select n from ${b.schemaName}.mix`);
    expect(rows[0]?.n).toBe(3);
    expect((await report(b)).routed.fallback).toBe(1);
  });
});

postgresTest(
  gate,
  "a retry sends the values it was given: jsonb, bool, and bytea are intact",
  async () => {
    await warm(async (b, proxy) => {
      const row = {
        v: { a: [1, "2", null], s: "123" },
        b: false,
        y: new Uint8Array([0, 1, 254, 255]),
      };
      proxy.inject("0A000", "cached plan must not change result type", { app: NAMED, times: 2 });
      await mix(b).insert({ id: "forced", ...row }, { returning: ["id"] });
      await (b.plain() as unknown as { mix: Table }).mix.insert({ id: "clean", ...row });
      expect((await report(b)).routed.fallback).toBeGreaterThan(0);
      const stored = await b.admin.unsafe(
        `select id, v::text as v, b, encode(y, 'hex') as y from ${b.schemaName}.mix order by id`,
      );
      expect(stored[0]).toMatchObject({ v: stored[1]?.v, b: false, y: stored[1]?.y });
      expect(stored[0]?.y).toBe("0001feff");
    });
  },
);

// ---- the breaker clock -----------------------------------------------------

const MINUTE = 60_000;

/** `createNamed` on a relay, an unnamed client, and a clock the test moves. */
async function clocked<T>(
  fn: (
    run: () => Promise<unknown>,
    proxy: FrameProxy,
    clock: { at: number },
    named: ReturnType<typeof createNamed>,
  ) => Promise<T>,
): Promise<T> {
  const proxy = await startFrameProxy(primaryUrl());
  const plain = new SQL(primaryUrl(), { max: 1, prepare: false, bigint: false, idleTimeout: 5 });
  const clock = { at: 1_000_000 };
  const text = "select $1::text";
  const named = createNamed({
    url: proxy.url,
    max: 1,
    idleTimeoutMs: 5_000,
    searchPath: undefined,
    ssl: undefined,
    unnamed: (sql, params) => send(plain as never, sql, params),
    now: () => clock.at,
    random: () => 0.5,
  });
  const run = async (): Promise<unknown> => {
    const via = named.route(text, ["x"], { text, columns: [25], write: false });
    return via === undefined ? undefined : await via(text, ["x"]);
  };
  try {
    await run();
    await run();
    return await fn(run, proxy, clock, named);
  } finally {
    await named.close();
    await plain.close();
    await proxy.close();
  }
}

postgresTest(
  gate,
  "the breaker stays open five minutes, doubles on a repeat, and latches on the third trip in an hour",
  async () => {
    await clocked(async (run, proxy, clock, named) => {
      const trip = async (): Promise<void> => {
        proxy.inject("08P01", "invalid message format", { app: NAMED });
        await run();
      };
      await trip();
      expect(named.report().breaker).toBe("open");
      clock.at += 5 * MINUTE - 1;
      expect(named.report().breaker).toBe("open");
      clock.at += 1;
      expect(named.report().breaker).toBe("closed");
      // The next call is the probe. It fails too, so the wait doubles.
      await trip();
      clock.at += 10 * MINUTE - 1;
      expect(named.report().breaker).toBe("open");
      clock.at += 1;
      expect(named.report().breaker).toBe("closed");
      // A third trip inside the hour latches.
      await trip();
      expect(named.report().breaker).toBe("latched");
      clock.at += 24 * 60 * MINUTE;
      expect(named.report().breaker).toBe("latched");
      expect(
        named.route("select $1::text", ["x"], {
          text: "select $1::text",
          columns: [25],
          write: false,
        }),
      ).toBeUndefined();
    });
  },
);

postgresTest(gate, "trips an hour apart double up to sixty minutes and never latch", async () => {
  await clocked(async (run, proxy, clock, named) => {
    const waits: number[] = [];
    for (let trip = 0; trip < 6; trip += 1) {
      proxy.inject("08P01", "invalid message format", { app: NAMED });
      await run();
      const opened = clock.at;
      let waited = 0;
      while (named.report().breaker === "open") {
        clock.at += MINUTE;
        waited = clock.at - opened;
      }
      waits.push(waited / MINUTE);
      clock.at += 61 * MINUTE;
    }
    expect(waits).toEqual([5, 10, 20, 40, 60, 60]);
    expect(named.report().breaker).toBe("closed");
  });
});

postgresTest(
  gate,
  "a success after the breaker closes resets the wait to five minutes",
  async () => {
    await clocked(async (run, proxy, clock, named) => {
      proxy.inject("08P01", "invalid message format", { app: NAMED });
      await run();
      clock.at += 5 * MINUTE;
      await run();
      expect(named.report().breaker).toBe("closed");
      clock.at += 61 * MINUTE;
      proxy.inject("08P01", "invalid message format", { app: NAMED });
      await run();
      clock.at += 5 * MINUTE;
      expect(named.report().breaker).toBe("closed");
    });
  },
);
