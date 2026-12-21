/**
 * What a standby's failure is, and how a probe orders its answers.
 *
 * A stand-in `open` lets each test choose what a replica read throws and when a
 * health read answers. `tests/replica-proof-pg.test.ts` runs the same paths on a
 * real primary and standbys.
 */

import { expect, test } from "bun:test";

import type { DriverPool, ExecuteResult } from "../src/contracts/driver.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import {
  connectTopology,
  readTopology,
  type RouteEvent,
  Fallback,
} from "../src/runtime/topology.js";

const notes = table("notes", { id: t.text().primaryKey(), title: t.text() });
const app = schema({ tables: [notes] });

const result = (rows: (string | null)[][]): ExecuteResult => ({
  rows,
  count: rows.length,
  notices: [],
});

type Script = {
  /** What a read of `notes` does on this endpoint. */
  read?: (text: string) => Promise<ExecuteResult>;
  /** Answers a health read. `call` counts from one. */
  health?: (call: number) => Promise<ExecuteResult>;
  /** The primary's insert LSN. */
  insert?: () => string;
};

/** The reads each endpoint ran, in order. */
type Ran = { primary: string[]; replica: string[] };

function pool(script: Script, ran: string[]): DriverPool {
  let calls = 0;
  return {
    capabilities: { transactions: "none", stream: false, listen: false, cancel: false },
    execute(text) {
      if (text.startsWith("select current_setting")) {
        return Promise.resolve(result([["170000", "PostgreSQL 17.1", null]]));
      }
      if (text.includes("has_function_privilege")) return Promise.resolve(result([["t"]]));
      if (text.includes("pg_last_wal_replay_lsn")) {
        calls += 1;
        return (script.health ?? (() => Promise.resolve(result([["1", "0/1000", "t"]]))))(calls);
      }
      if (text.includes("pg_current_wal_insert_lsn")) {
        return Promise.resolve(result([[script.insert?.() ?? "0/1000"]]));
      }
      if (text.includes("system_identifier")) return Promise.resolve(result([["7"]]));
      if (text.includes("wal_block_size")) return Promise.resolve(result([]));
      ran.push(text);
      return script.read?.(text) ?? Promise.resolve(result([]));
    },
    batch: () => Promise.resolve([]),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  };
}

function failing(code: string, extra: Record<string, unknown> = {}): () => Promise<ExecuteResult> {
  return () => Promise.reject(Object.assign(new Error(`failed ${code}`), { code, ...extra }));
}

async function open(replica: Script, primary: Script = {}, routing: Record<string, unknown> = {}) {
  const events: RouteEvent[] = [];
  const ran: Ran = { primary: [], replica: [] };
  const db = await connectTopology(
    { primary: "postgres://primary/db", replicas: ["postgres://replica/a"] },
    {
      schema: app,
      routing: { probe: 60_000, ...routing },
      onRoute: (event: RouteEvent) => events.push(event),
    },
    (config) =>
      config.url.startsWith("postgres://replica")
        ? pool(replica, ran.replica)
        : pool(primary, ran.primary),
  );
  await db.connected;
  events.length = 0;
  return { db, events, ran };
}

/** A replica given as a bare URL is named `replica-1`. */
const AUTO = "replica-1:auto:replica-1";

/** What a lazy query rejects with, or `undefined` when it resolves. */
async function caught(query: PromiseLike<unknown>): Promise<unknown> {
  try {
    await query;
  } catch (error) {
    return error;
  }
  return undefined;
}

const reads = (events: RouteEvent[]): string[] =>
  events.filter((event) => event.op === "read").map((event) => `${event.endpoint}:${event.reason}`);

test.each([
  ["40001", failing("40001"), "fallback:recovery-conflict"],
  [
    "40P01 raised by CheckRecoveryConflictDeadlock",
    failing("40P01", { routine: "CheckRecoveryConflictDeadlock" }),
    "fallback:recovery-conflict",
  ],
  ["25006", failing("25006"), "fallback:replica-refused"],
  ["55000", failing("55000"), "fallback:replica-refused"],
  ["42P01", failing("42P01"), "fallback:replica-refused"],
])(
  "a replica's %s runs once on the primary and does not count toward the circuit",
  async (_name, fail, reason) => {
    const { db, events, ran } = await open({ read: fail });
    try {
      for (let i = 0; i < 4; i += 1) expect(await db.notes.find({ limit: 1 })).toEqual([]);
      expect(reads(events)).toEqual(
        Array.from({ length: 4 }, () => [AUTO, `primary:${reason}`]).flat(),
      );
      expect(ran.primary).toHaveLength(4);
      const replica = readTopology(db)?.endpoints.find((endpoint) => endpoint.role === "replica");
      expect(replica?.failures).toBe(0);
      expect(replica?.circuit).toBe("closed");
    } finally {
      await db.close();
    }
  },
);

test("a replica's 0A000 runs once on the primary, is remembered, and does not count toward the circuit", async () => {
  const { db, events, ran } = await open({ read: failing("0A000") });
  try {
    for (let i = 0; i < 4; i += 1) expect(await db.notes.find({ limit: 1 })).toEqual([]);
    // The first read tries the standby and is refused. The same statement then skips the standby.
    expect(reads(events)).toEqual([
      AUTO,
      "primary:fallback:replica-refused",
      ...Array.from({ length: 3 }, () => "primary:fallback:unlogged"),
    ]);
    expect(ran.replica).toHaveLength(1);
    expect(ran.primary).toHaveLength(4);
    const replica = readTopology(db)?.endpoints.find((endpoint) => endpoint.role === "replica");
    expect(replica?.failures).toBe(0);
    expect(replica?.circuit).toBe("closed");
  } finally {
    await db.close();
  }
});

test("a deadlock that is the caller's own reaches the caller", async () => {
  const { db, events, ran } = await open({ read: failing("40P01", { routine: "DeadLockReport" }) });
  try {
    expect(await caught(db.notes.find({ limit: 1 }))).toBeInstanceOf(Error);
    expect(reads(events)).toEqual([AUTO]);
    expect(ran.primary).toHaveLength(0);
  } finally {
    await db.close();
  }
});

test("a pinned read, a replica route, and Fallback.error keep the replica's error", async () => {
  const conflict = { read: failing("40001") };
  const auto = await open(conflict, {}, { fallback: Fallback.error });
  try {
    expect(await caught(auto.db.notes.find({ limit: 1 }))).toBeInstanceOf(Error);
    expect(auto.ran.primary).toHaveLength(0);
  } finally {
    await auto.db.close();
  }
  const pinned = await open(conflict);
  try {
    expect(await caught(pinned.db.notes.find({ limit: 1, route: "replica" }))).toBeInstanceOf(
      Error,
    );
    expect(await caught(pinned.db.route("replica").notes.find({ limit: 1 }))).toBeInstanceOf(Error);
    expect(pinned.ran.primary).toHaveLength(0);
  } finally {
    await pinned.db.close();
  }
});

test("a read that fails on the primary too returns the primary's error, once", async () => {
  const { db, ran } = await open({ read: failing("40001") }, { read: failing("XX000") });
  try {
    expect(await caught(db.notes.find({ limit: 1 }))).toMatchObject({
      cause: { code: "XX000" },
    });
    expect(ran.primary).toHaveLength(1);
  } finally {
    await db.close();
  }
});

test("a 25006 retried on the primary raises the session watermark", async () => {
  let insert = "0/1000";
  const { db, events } = await open(
    { read: failing("25006") },
    { insert: () => insert },
    { probe: 60_000 },
  );
  try {
    insert = "0/9000";
    await db.notes.find({ limit: 1 });
    expect(reads(events).at(-1)).toBe("primary:fallback:replica-refused");
    events.length = 0;
    // The standby's replay position is 0/1000, below the position the retried read moved the primary to.
    await db.notes.find({ limit: 1 });
    expect(reads(events)).toEqual(["primary:fallback:behind"]);
  } finally {
    await db.close();
  }
});

test("a probe that started before a promotion cannot make the standby look like one again", async () => {
  let release: (value: ExecuteResult) => void = () => undefined;
  const { db, events } = await open(
    {
      health: (call) => {
        if (call === 1) return Promise.resolve(result([["1", "0/1000", "t"]]));
        // The scheduled probe is held, and answers after the promotion.
        if (call === 2) return new Promise((resolve) => (release = resolve));
        // The on-demand check sees the promoted server: not in recovery.
        return Promise.resolve(result([["1", "0/2000", "f"]]));
      },
      read: () => Promise.resolve(result([])),
    },
    { insert: () => "0/2000" },
    { probe: 30, maxLag: "1KB" },
  );
  try {
    // Wait for the scheduled probe (health call 2) to be held.
    await new Promise((resolve) => setTimeout(resolve, 120));
    await db.notes.find({ limit: 1 });
    expect(reads(events).at(-1)?.startsWith("primary:")).toBe(true);
    // The held probe answers late, and says "standby". It started first, so it is older.
    release(result([["1", "0/2000", "t"]]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    events.length = 0;
    await db.notes.find({ limit: 1 });
    expect(reads(events)).toEqual(["primary:fallback:unhealthy"]);
  } finally {
    await db.close();
  }
});

test("a standby that stops being in recovery is out until a probe says it is one again", async () => {
  let recovering = "t";
  const { db, events } = await open(
    { health: () => Promise.resolve(result([["1", "0/1000", recovering]])) },
    {},
    { probe: 25 },
  );
  try {
    await db.notes.find({ limit: 1 });
    expect(reads(events)).toEqual([AUTO]);
    recovering = "f";
    await new Promise((resolve) => setTimeout(resolve, 120));
    events.length = 0;
    await db.notes.find({ limit: 1 });
    expect(reads(events)).toEqual(["primary:fallback:unhealthy"]);
    recovering = "t";
    await new Promise((resolve) => setTimeout(resolve, 120));
    events.length = 0;
    await db.notes.find({ limit: 1 });
    expect(reads(events)).toEqual([AUTO]);
  } finally {
    await db.close();
  }
});
