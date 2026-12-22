/**
 * An idle primary sits after a WAL page header, and a replica that replayed
 * everything is not behind it (real Postgres streaming replicas).
 *
 * `pg_switch_wal()` moves the primary to the start of the next segment and
 * its insert position to that start plus the 40-byte long page header. A
 * replica has no record to replay there, so it stops at the segment start.
 *
 * An idle primary still writes WAL. A statement that changes no row can prune
 * a catalog page (`Heap2 PRUNE_ON_ACCESS`) or set the first hint bit on one
 * (`XLOG FPI_FOR_HINT`, data checksums are on by default from Postgres 18).
 * So {@link warm} runs the same statements on a throwaway client first, and
 * the measured window starts after those one-time writes. The background
 * writer's snapshot and a checkpoint can still land in it, so an attempt
 * whose premise does not hold is measured again.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/topology-wal-header-pg.test.ts`.
 * Neon uses the same position reads on a pooled client and is covered by the
 * stub tests in `tests/topology-wal-header.test.ts`.
 */

import { expect } from "bun:test";
import { test } from "bun:test";

import { fragment, raw, schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { Consistency, readTopology, type RouteEvent } from "../src/runtime/topology.js";
import { lsnToBigInt } from "../packages/harness/src/lsn.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import {
  loadPostgresGate,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import {
  readInsertLsn,
  readReplayLsn,
  waitForReplayLsn,
  withReplicationLock,
} from "../packages/harness/src/replication.js";
import { primaryUrl, replicaUrl } from "../packages/harness/src/topology.js";

const rows = table("wh_notes", {
  id: t.text().primaryKey(),
  title: t.text(),
});
const app = schema({ tables: [rows] });

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

class Cell {
  ok = "";
}

type Db = {
  wh_notes: {
    find(query: { limit: number }): Promise<readonly { title: string | null }[]>;
  };
  connected: Promise<unknown>;
  close(): Promise<void>;
};

type DriverName = "postgresjs" | "pg" | "bun";

function serial(name: string, fn: () => Promise<void>, timeoutMs: number): void {
  if (gate.run) {
    test.serial(name, () => withReplicationLock(fn), { timeout: timeoutMs });
    return;
  }
  if (gate.fail) {
    const message = gate.message;
    test.serial(name, () => {
      throw new Error(message);
    });
    return;
  }
  test.skip(name, fn);
}

function open(driver: DriverName, events: RouteEvent[]): Promise<Db> {
  const options = { schema: app, onRoute: (event: RouteEvent) => events.push(event) };
  const target = topology({
    primary: primaryUrl(),
    replicas: [
      { url: replicaUrl("a"), name: "a" },
      { url: replicaUrl("b"), name: "b" },
    ],
    routing: { probe: 60_000, consistency: Consistency.session },
  });
  if (driver === "postgresjs") return connectPostgresJs(target, options) as unknown as Promise<Db>;
  if (driver === "pg") return connectPg(target, options) as unknown as Promise<Db>;
  return connectBun(target, options) as unknown as Promise<Db>;
}

/** Where the primary and the replicas stand, as the server reports them. */
async function settle(): Promise<{ insert: bigint; segment: bigint; page: bigint }> {
  const admin = openPostgres();
  try {
    const sizes = await admin.unsafe(
      "select current_setting('wal_block_size')::bigint as page, pg_size_bytes(current_setting('wal_segment_size'))::bigint as segment",
    );
    const page = BigInt(String(sizes[0]?.page));
    const segment = BigInt(String(sizes[0]?.segment));
    await admin.unsafe(
      "create table if not exists wh_notes (id text primary key, title text); insert into wh_notes values ('seed', 'first') on conflict do nothing",
    );
    // A switch with nothing written since the last one does nothing, so the
    // position that follows is the one after the earlier switch.
    await admin.unsafe("select pg_switch_wal()");
    const insert = lsnToBigInt(await readInsertLsn(admin));
    // The replicas stop at the segment start: that is where the switch record ends.
    const start = insert - (insert % segment);
    const text = `${(start >> 32n).toString(16).toUpperCase()}/${(start & 0xffffffffn).toString(16).toUpperCase()}`;
    await waitForReplayLsn("a", text);
    await waitForReplayLsn("b", text);
    return { insert, segment, page };
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** The write the measured client makes: it matches no row. */
async function writeNothing(db: Db): Promise<void> {
  await raw(
    db.wh_notes,
    Cell,
    "write",
    fragment`delete from wh_notes where id = 'none' returning id as ok`,
  );
}

/**
 * Makes the server do its one-time writes for these statements (page pruning,
 * hint bits) before the measured window. A separate client, closed here: the
 * measured one has to take its first replica sample after the switch.
 */
async function warm(driver: DriverName): Promise<void> {
  const db = await open(driver, []);
  try {
    await db.connected;
    await writeNothing(db);
    await db.wh_notes.find({ limit: 1 });
  } finally {
    await db.close().catch(() => undefined);
  }
}

async function drop(): Promise<void> {
  const admin = openPostgres();
  await admin.unsafe("drop table if exists wh_notes").catch(() => undefined);
  await admin.end({ timeout: 5 });
}

for (const driver of ["postgresjs", "pg", "bun"] as const) {
  serial(
    `${driver}: a replica at the segment start serves a read after an idle primary sits behind the long header`,
    async () => {
      try {
        let served: RouteEvent | undefined;
        let proved = false;
        // Why each discarded attempt did not hold. The failure message prints it.
        const discarded: string[] = [];
        for (let attempt = 0; attempt < 6 && !proved; attempt += 1) {
          // The table has to exist before the warm client reads it.
          await settle();
          await warm(driver);
          const { insert, segment } = await settle();
          const events: RouteEvent[] = [];
          const db = await open(driver, events);
          try {
            await db.connected;
            expect(
              readTopology(db)?.endpoints.filter((endpoint) => endpoint.role === "replica").length,
            ).toBe(2);
            const start = insert - (insert % segment);
            // The premise: the primary is at the long header's end, the replica at the start.
            if (insert - start !== 40n) {
              discarded.push(
                `primary ${String(insert - start)} bytes into the segment before open`,
              );
              continue;
            }
            const replayed = lsnToBigInt(await readReplayLsn("a"));
            if (replayed !== start) {
              discarded.push(`replica a ${String(replayed - start)} bytes past the segment start`);
              continue;
            }
            // The client reads the insert position after its write.
            await writeNothing(db);
            const after = lsnToBigInt(await readInsertLsn());
            events.length = 0;
            const found = await db.wh_notes.find({ limit: 1 });
            if (after !== insert) {
              discarded.push(`primary appended ${String(after - insert)} bytes during the attempt`);
              continue;
            }
            proved = true;
            served = events.at(-1);
            expect(found[0]?.title).toBe("first");
          } finally {
            await db.close().catch(() => undefined);
          }
        }
        expect(proved, discarded.join("; ")).toBe(true);
        expect(served?.op).toBe("read");
        expect(served?.reason.startsWith("auto:")).toBe(true);
        expect(served?.endpoint === "a" || served?.endpoint === "b").toBe(true);
      } finally {
        await drop();
      }
    },
    90_000,
  );
}
