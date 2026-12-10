/**
 * The `outcome` option of `tx()` and `connect({ tx })` without a server: what it accepts, where it
 * is refused, how often and how long the check asks, and that PGlite takes it and does nothing.
 *
 * The cases that lose a connection after COMMIT, on a real server, are in `tx-outcome-pg.test.ts`.
 */

import { LostCommit } from "../src/runtime/tx-outcome.js";
import { expect, test } from "bun:test";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { createClient } from "../src/runtime/client.js";
import { connect as connectNeon, Neon } from "../src/runtime/pg/neon.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import {
  PROBE_ATTEMPTS,
  PROBE_CONNECT_MS,
  PROBE_GAP_MS,
  PROBE_TOTAL_MS,
  settle,
} from "../src/runtime/tx-probe.js";

const notes = table("notes", { id: t.text().primaryKey() });
const app = schema({ casing: "snake", tables: [notes] });

const VERSION = { rows: [["170000", "PostgreSQL 17.0", null]], count: 1, notices: [] };

/** A pool with no way to ask the server, such as a custom driver. */
function mute(): DriverPool {
  return {
    capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
    execute: () => Promise.resolve(VERSION),
    batch: () => Promise.resolve([]),
    reserve: () => Promise.reject(new Error("never reserved")),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  };
}

/** A pool that answers `ask` calls from `answers`, one per call, and records the timeout it was given. */
function asking(answers: readonly ("committed" | "rolled_back" | "unknown" | "reject")[]) {
  const timeouts: number[] = [];
  let next = 0;
  const pool: DriverPool = {
    ...mute(),
    outcome(_id, timeout) {
      timeouts.push(timeout);
      const answer = answers[Math.min(next, answers.length - 1)];
      next += 1;
      return answer === "reject" ? Promise.reject(new Error("refused")) : Promise.resolve(answer!);
    },
  };
  return { pool, timeouts };
}

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected a refusal");
}

test("a pool that cannot ask refuses the connect default and names itself", () => {
  const error = refusal(() =>
    createClient(app, mute(), { tx: { onLostCommit: LostCommit.resolve } }),
  );
  expect(error.code).toBe("OKM1131");
  expect(error.message).toContain("this driver");
  expect(error.message).toContain("OKM1401");
  expect(error.fix.summary).toContain("idempotency key");
});

test("Neon names itself in the refusal, in both modes", async () => {
  for (const [mode, name] of [
    [Neon.ws, "Neon (WebSocket)"],
    [Neon.http, "Neon (HTTP)"],
  ] as const) {
    const refused = await connectNeon("postgres://u:p@ep-x.neon.invalid/db", {
      schema: app,
      transport: mode,
      tx: { onLostCommit: LostCommit.resolve },
    }).then(
      () => undefined,
      (error: unknown) => error as OkmError,
    );
    expect(refused?.code).toBe("OKM1131");
    expect(refused?.message).toContain(name);
  }
});

test("a call's own outcome is refused on a pool that cannot ask, before anything runs", async () => {
  const db = createClient(app, mute(), { ownsPool: true }) as unknown as {
    tx(o: object, f: () => Promise<void>): Promise<void>;
  };
  const error = await Promise.resolve(
    db.tx({ onLostCommit: LostCommit.resolve }, async () => undefined),
  ).then(
    () => undefined,
    (e: unknown) => e as OkmError,
  );
  expect(error?.code).toBe("OKM1131");
  expect(error?.message).toContain("tx() onLostCommit: LostCommit.resolve");
});

test("a value that is not unknown or resolve, and a key that is not outcome, are OKM1120", () => {
  const pool = asking(["committed"]).pool;
  expect(
    refusal(() => createClient(app, pool, { tx: { outcome: "sometimes" } as never })).code,
  ).toBe("OKM1120");
  expect(refusal(() => createClient(app, pool, { tx: { retry: 1 } as never })).message).toContain(
    "retry",
  );
  expect(refusal(() => createClient(app, pool, { tx: "resolve" as never })).code).toBe("OKM1120");
  // "unknown" is the default spelled out. It is accepted on a pool that cannot ask.
  expect(() =>
    createClient(app, mute(), { tx: { onLostCommit: LostCommit.unknown } }),
  ).not.toThrow();
});

test("PGlite takes the option, commits as it always does, and asks nothing", async () => {
  const pool = await openPglite({});
  const db = await connectPglite(pool, { schema: app, tx: { onLostCommit: LostCommit.resolve } });
  try {
    await db.connected;
    await (pool as DriverPool).execute("create table notes (id text primary key)");
    const result = await (
      db as unknown as {
        tx(
          o: object,
          f: (t: { notes: { insert(r: object): Promise<unknown> } }) => Promise<string>,
        ): Promise<string>;
      }
    ).tx({ onLostCommit: LostCommit.resolve }, async (tx) => {
      await tx.notes.insert({ id: "a" });
      return "done";
    });
    expect(result).toBe("done");
    const rows = await pool.execute("select count(*)::int from notes");
    expect(rows.rows).toEqual([["1"]]);
  } finally {
    await db.close();
  }
});

test("the bounds are three questions, 200 ms apart, two seconds in all, one second to connect", () => {
  expect([PROBE_ATTEMPTS, PROBE_GAP_MS, PROBE_TOTAL_MS, PROBE_CONNECT_MS]).toEqual([
    3, 200, 2_000, 1_000,
  ]);
});

test("a settled answer stops the asking at once", async () => {
  const committed = asking(["unknown", "committed", "rolled_back"]);
  expect(await settle(committed.pool, "7", () => false)).toBe("committed");
  expect(committed.timeouts).toHaveLength(2);
  const aborted = asking(["rolled_back"]);
  expect(await settle(aborted.pool, "7", () => false)).toBe("rolled_back");
  expect(aborted.timeouts).toHaveLength(1);
});

test("an answer that never settles is asked three times, 200 ms apart, and stays unknown", async () => {
  const { pool, timeouts } = asking(["unknown"]);
  const started = Date.now();
  expect(await settle(pool, "7", () => false)).toBe("unknown");
  const took = Date.now() - started;
  expect(timeouts).toHaveLength(PROBE_ATTEMPTS);
  expect(took).toBeGreaterThanOrEqual((PROBE_ATTEMPTS - 1) * PROBE_GAP_MS - 20);
  expect(took).toBeLessThan(PROBE_TOTAL_MS);
  for (const timeout of timeouts) expect(timeout).toBeLessThanOrEqual(PROBE_CONNECT_MS);
});

test("failing every time is failed, and one answer among failures is unknown, never failed", async () => {
  const none = asking(["reject"]);
  expect(await settle(none.pool, "7", () => false)).toBe("failed");
  expect(none.timeouts).toHaveLength(PROBE_ATTEMPTS);
  const some = asking(["reject", "unknown", "reject"]);
  expect(await settle(some.pool, "7", () => false)).toBe("unknown");
});

test("a pool with no way to ask is failed, and a caller who stopped waiting is never answered", async () => {
  expect(await settle(mute(), "7", () => false)).toBe("failed");
  const { pool, timeouts } = asking(["committed"]);
  expect(await settle(pool, "7", () => true)).toBe("unknown");
  expect(timeouts).toHaveLength(0);
  // The caller stops while the question is out: its late answer is dropped.
  let stopped = false;
  const late: DriverPool = {
    ...mute(),
    outcome: () => {
      stopped = true;
      return Promise.resolve("committed");
    },
  };
  expect(await settle(late, "7", () => stopped)).toBe("unknown");
});
