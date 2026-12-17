/**
 * The session watermark and a WAL page header.
 *
 * `pg_current_wal_insert_lsn()` on an idle primary can sit right after a page
 * header (24 bytes, or 40 on the first page of a segment). A header holds no
 * record, so a replica that replayed everything stops at the page start. The
 * watermark compares with the page start in that one case.
 *
 * The primary is scripted so its insert position is exact. The replay
 * position comes from the `ReplicaState` seam. The real replica is in
 * `tests/topology-wal-header-pg.test.ts`.
 */

import { expect, test } from "bun:test";

import type { DriverPool, ExecuteResult } from "../src/contracts/driver.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import {
  connectTopology,
  type ReplicaState,
  type RouteEvent,
  type RoutedClient,
} from "../src/runtime/topology.js";

const notes = table("notes", {
  id: t.text().primaryKey(),
  title: t.text(),
});
const app = schema({ tables: [notes] });

const PAGE = 0x2000;
const SEGMENT = 0x1000000;

type Server = {
  /** Insert position the next `pg_current_wal_insert_lsn()` returns. */
  insert: string;
  /** `wal_block_size`. */
  block: number;
  /** `wal_segment_size` in bytes. */
  segment: number;
  /** Replay position of the replica. */
  replay: string;
};

type Opened = {
  readonly db: RoutedClient<typeof app>;
  readonly server: Server;
  readonly events: RouteEvent[];
  /** Number of `wal_block_size` and `wal_segment_size` reads. */
  readonly geometryReads: () => number;
};

async function open(initial: Partial<Server> = {}): Promise<Opened> {
  const server: Server = {
    insert: "0/10",
    block: PAGE,
    segment: SEGMENT,
    replay: "0/10",
    ...initial,
  };
  const events: RouteEvent[] = [];
  let geometry = 0;
  const seam: ReplicaState = { replayLsn: () => server.replay };
  const db = await connectTopology(
    { primary: "memory://primary", replicas: [{ url: "memory://east", name: "east" }] },
    {
      schema: app,
      routing: { probe: 60_000 },
      replicaState: seam,
      onRoute: (event) => events.push(event),
    },
    () => scripted(server, () => (geometry += 1)),
  );
  await db.connected;
  return { db, server, events, geometryReads: () => geometry };
}

/** A pool that answers the position queries and treats every other statement as an empty result. */
function scripted(server: Server, onGeometry: () => void): DriverPool {
  const execute = (text: string): Promise<ExecuteResult> => {
    const rows = (value: string[][]): Promise<ExecuteResult> =>
      Promise.resolve({ rows: value, count: value.length, notices: [] });
    if (text.includes("has_function_privilege")) return rows([["t"]]);
    if (text.includes("wal_block_size")) {
      onGeometry();
      return rows([[String(server.block), String(server.segment)]]);
    }
    if (text.startsWith("select current_setting")) return rows([["170000", "PostgreSQL 17.1", ""]]);
    if (text.includes("pg_current_wal_insert_lsn")) return rows([[server.insert]]);
    if (text.includes("pg_last_wal_replay_lsn")) return rows([["1", server.replay, ""]]);
    return rows([]);
  };
  return {
    capabilities: { transactions: "none", stream: false, listen: false, cancel: false },
    execute,
    batch: () => Promise.resolve([]),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  };
}

function hex(position: number): string {
  return `0/${position.toString(16).toUpperCase()}`;
}

/** Writes once with the primary at `insert`, then reads, and returns where the read went. */
async function readAfterWrite(
  opened: Opened,
  insert: string,
  replay: string,
): Promise<RouteEvent | undefined> {
  opened.server.insert = insert;
  await opened.db.notes.insert({ id: crypto.randomUUID(), title: "a" });
  opened.server.replay = replay;
  opened.events.length = 0;
  await opened.db.notes.find({ limit: 1 });
  return opened.events.at(-1);
}

/** One write and one read on a fresh client, so the watermark of an earlier case does not count. */
async function route(
  insert: string,
  replay: string,
  server: Partial<Server> = {},
): Promise<RouteEvent | undefined> {
  const opened = await open(server);
  try {
    return await readAfterWrite(opened, insert, replay);
  } finally {
    await opened.db.close();
  }
}

const SERVED = { op: "read", endpoint: "east", reason: "auto:east" } as const;
const FALLBACK = { op: "read", endpoint: "primary", reason: "fallback:behind" } as const;

test("an insert position right after a short page header does not outrun a replica at the page start", async () => {
  // 0x2000 is the start of the second page, 0x2018 is that page's start plus 24 bytes.
  expect(await route(hex(PAGE + 24), hex(PAGE))).toEqual(SERVED);
  // Page 100 of the first segment, far from any boundary of the segment.
  expect(await route(hex(PAGE * 100 + 24), hex(PAGE * 100))).toEqual(SERVED);
});

test("an insert position right after a segment's long page header does not outrun a replica at the segment start", async () => {
  expect(await route(hex(SEGMENT + 40), hex(SEGMENT))).toEqual(SERVED);
  // A segment past the 32-bit boundary of the low word: the high word is 2.
  const third = (SEGMENT * 3).toString(16).toUpperCase();
  const header = (SEGMENT * 3 + 40).toString(16).toUpperCase();
  expect(await route(`2/${header}`, `2/${third}`)).toEqual(SERVED);
});

test("a position one byte past the header, or inside a page, still counts as ahead", async () => {
  expect(await route(hex(PAGE + 25), hex(PAGE))).toEqual(FALLBACK);
  expect(await route(hex(PAGE + 23), hex(PAGE))).toEqual(FALLBACK);
  expect(await route(hex(SEGMENT + 41), hex(SEGMENT))).toEqual(FALLBACK);
  expect(await route(hex(PAGE * 3 + 4000), hex(PAGE * 3))).toEqual(FALLBACK);
  // 24 bytes into a segment's first page is inside its 40-byte header. No insert position is there.
  expect(await route(hex(SEGMENT + 24), hex(SEGMENT))).toEqual(FALLBACK);
  // 40 bytes into an ordinary page is not the end of its header.
  expect(await route(hex(PAGE + 40), hex(PAGE))).toEqual(FALLBACK);
});

test("a replica that has not reached the page start is still behind", async () => {
  expect(await route(hex(PAGE + 24), hex(PAGE - 1))).toEqual(FALLBACK);
  expect(await route(hex(SEGMENT + 40), hex(SEGMENT - 1))).toEqual(FALLBACK);
});

test("the page and segment sizes come from the server and are read once", async () => {
  // 4 KiB pages and 1 MiB segments: neither default size would find these boundaries.
  const small = { block: 4096, segment: 0x100000 };
  expect(await route(hex(0x1000 + 24), hex(0x1000), small)).toEqual(SERVED);
  expect(await route(hex(0x100000 + 40), hex(0x100000), small)).toEqual(SERVED);
  expect(await route(hex(0x1000 + 25), hex(0x1000), small)).toEqual(FALLBACK);
  const opened = await open(small);
  try {
    await readAfterWrite(opened, hex(0x1000 + 24), hex(0x1000));
    await readAfterWrite(opened, hex(0x2000 + 24), hex(0x2000));
    expect(opened.geometryReads()).toBe(1);
  } finally {
    await opened.db.close();
  }
});

test("a server that does not report its page sizes keeps the reading as it is", async () => {
  const opened = await open({ block: 0, segment: 0 });
  try {
    expect(await readAfterWrite(opened, hex(PAGE + 24), hex(PAGE))).toEqual(FALLBACK);
    expect(await readAfterWrite(opened, hex(PAGE + 24), hex(PAGE))).toEqual(FALLBACK);
    expect(opened.geometryReads()).toBe(1);
  } finally {
    await opened.db.close();
  }
});

test("the primary position never moves backwards when a later reading is a page start", async () => {
  const opened = await open();
  try {
    // The replica is 50 bytes into the page. The primary is 100 bytes in, so the replica is behind.
    expect(await readAfterWrite(opened, hex(PAGE + 100), hex(PAGE + 50))).toEqual(FALLBACK);
    // Later the primary reads the header end of the same page. Its page start is below the mark,
    // and a lower reading must not lower the watermark, or the replica would serve.
    expect(await readAfterWrite(opened, hex(PAGE + 24), hex(PAGE + 50))).toEqual(FALLBACK);
  } finally {
    await opened.db.close();
  }
});
