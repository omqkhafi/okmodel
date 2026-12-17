/**
 * A replica is read from only when it is proven to be a standby of the primary,
 * and what a standby cannot do retries once on the primary (real Postgres).
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/replica-proof-pg.test.ts`.
 * Every test holds the replication lock: some promote, pause, stop, or retune a standby.
 */

import { afterEach, beforeEach, expect, spyOn } from "bun:test";

import { fragment, raw, schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { Consistency, Fallback, type RouteEvent } from "../src/runtime/topology.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import {
  pauseWalReplay,
  promoteReplica,
  readInsertLsn,
  rebuildReplica,
  resumeWalReplay,
  setReplicaContainer,
  waitForReplayLsn,
  withReplicationLock,
} from "../packages/harness/src/replication.js";
import { startStandalonePostgres } from "../packages/harness/src/standalone-postgres.js";
import { replicaUrl, type ReplicaName } from "../packages/harness/src/topology.js";

const notes = table("notes", { id: t.text().primaryKey(), title: t.text() });
const held = table("held", { id: t.text().primaryKey(), title: t.text() });
const scratch = table(
  "scratch",
  { id: t.text().primaryKey(), title: t.text() },
  { storage: { unlogged: true } },
);
const app = schema({ tables: [notes, held, scratch] });

class Cell {
  ok = "";
}

/** What a lazy query rejects with, or `undefined` when it resolves. */
async function caught(query: PromiseLike<unknown>): Promise<unknown> {
  try {
    await query;
  } catch (error) {
    return error;
  }
  return undefined;
}

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const run = (name: string, fn: () => Promise<void>, ms = 120_000): void =>
  postgresTest(gate, name, () => withReplicationLock(fn), ms);

/** The same database on another server of the topology. */
function sameDatabase(url: string, base: string): string {
  const target = new URL(base);
  target.pathname = new URL(url).pathname;
  return target.href.replace(/\/$/, "");
}

const DDL = `
  create table notes (id text primary key, title text);
  create unlogged table scratch (id text primary key, title text);
  create sequence okm_seq;
  create view held as select nextval('okm_seq')::text as id, 'held'::text as title;
  insert into notes values ('seed', 'first');
  insert into scratch values ('s', 'unlogged-row');
`;

type Fixture = {
  readonly url: string;
  readonly events: RouteEvent[];
  readonly admin: ReturnType<typeof openPostgres>;
};

/** An isolated database with the tables above, replayed on both standbys. */
async function withDatabase(fn: (fixture: Fixture) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  try {
    await admin.unsafe(DDL);
    const lsn = await readInsertLsn();
    await waitForReplayLsn("a", lsn);
    await waitForReplayLsn("b", lsn);
    await fn({ url: database.url, events: [], admin });
  } finally {
    await admin.end({ timeout: 5 }).catch(() => undefined);
    await database.close();
  }
}

type Replica = { readonly url: string; readonly name: string };

function open(
  fixture: Fixture,
  replicas: readonly Replica[],
  routing: Record<string, unknown> = {},
  url: string = fixture.url,
) {
  return connect(
    topology({ primary: url, replicas: [...replicas], routing: { probe: 200, ...routing } }),
    { schema: app, onRoute: (event) => fixture.events.push(event) },
  );
}

function standby(fixture: Fixture, name: ReplicaName): Replica {
  return { url: sameDatabase(fixture.url, replicaUrl(name)), name };
}

async function until(check: () => boolean | Promise<boolean>, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

let warn: ReturnType<typeof spyOn<Console, "warn">>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

const warned = (): string[] => warn.mock.calls.map((call) => String(call[0]));

run("an unrelated server given as a replica gets no reads and one warning", async () => {
  const other = await startStandalonePostgres();
  try {
    const side = openPostgres(other.url);
    await side.unsafe(
      "create table notes (id text primary key, title text); insert into notes values ('x', 'from-the-wrong-server')",
    );
    await side.end({ timeout: 5 });
    await withDatabase(async (fixture) => {
      const db = await open(fixture, [{ url: other.url, name: "r" }]);
      try {
        await db.connected;
        fixture.events.length = 0;
        for (let i = 0; i < 3; i += 1) {
          const rows = await db.notes.find({ limit: 5 });
          expect(rows.map((row) => row.title)).toEqual(["first"]);
        }
        await Bun.sleep(700);
        await db.notes.find({ limit: 5 });
        expect(fixture.events.some((event) => event.endpoint === "r")).toBe(false);
        expect(fixture.events.at(-1)?.endpoint).toBe("primary");
        expect(warned().filter((line) => line.includes('"r"'))).toHaveLength(1);
      } finally {
        await db.close();
      }
    });
  } finally {
    await other.stop();
  }
});

run("a standby promoted while the primary goes on is dropped within a probe", async () => {
  await withDatabase(async (fixture) => {
    const db = await open(fixture, [standby(fixture, "b")]);
    try {
      await db.connected;
      expect((await db.notes.find({ limit: 1 }))[0]?.title).toBe("first");
      expect(fixture.events.at(-1)?.reason).toBe("auto:b");
      await promoteReplica("b");
      // Only another client writes. This one never does, so no watermark moves it.
      await fixture.admin.unsafe("insert into notes values ('later', 'written-after')");
      const started = Date.now();
      await until(
        async () => {
          fixture.events.length = 0;
          await db.notes.find({ limit: 5 });
          return fixture.events.at(-1)?.reason !== "auto:b";
        },
        3_000,
        "reads to leave the promoted standby",
      );
      expect(Date.now() - started).toBeLessThan(3_000);
      const rows = await db.notes.find({ limit: 5, orderBy: { id: "asc" } });
      expect(rows.map((row) => row.id)).toEqual(["later", "seed"]);
    } finally {
      await db.close();
      await rebuildReplica("b");
    }
  });
});

run("a standby that was stopped and started again is read from again", async () => {
  await withDatabase(async (fixture) => {
    const db = await open(fixture, [standby(fixture, "b")]);
    try {
      await db.connected;
      await setReplicaContainer("b", false);
      await until(
        async () => {
          fixture.events.length = 0;
          await db.notes.find({ limit: 1 });
          return fixture.events.at(-1)?.endpoint === "primary";
        },
        10_000,
        "reads to leave the stopped standby",
      );
      await setReplicaContainer("b", true);
      await until(
        async () => {
          fixture.events.length = 0;
          await db.notes.find({ limit: 1 });
          return fixture.events.at(-1)?.reason === "auto:b";
        },
        60_000,
        "reads to return to the restarted standby",
      );
    } finally {
      await db.close();
    }
  });
});

run("recovery conflicts under vacuum never reach the caller", async () => {
  await withDatabase(async (fixture) => {
    const side = openPostgres(sameDatabase(fixture.url, replicaUrl("a")));
    await side.unsafe("alter system set max_standby_streaming_delay = 0");
    await side.unsafe("select pg_reload_conf()");
    const db = await open(fixture, [standby(fixture, "a")]);
    try {
      await db.connected;
      await fixture.admin.unsafe(
        "insert into notes select 'n' || g, 'bulk' from generate_series(1, 500) g",
      );
      await waitForReplayLsn("a", await readInsertLsn());
      fixture.events.length = 0;
      const reads = Array.from({ length: 6 }, () =>
        raw(db.notes, Cell, "read", fragment`select count(*)::text as ok from notes, pg_sleep(2)`),
      );
      await until(() => fixture.events.length >= 6, 5_000, "the reads to start on the standby");
      await fixture.admin.unsafe("delete from notes where id <> 'seed'");
      await fixture.admin.unsafe("vacuum notes");
      const settled = await Promise.allSettled(reads);
      expect(settled.filter((item) => item.status === "rejected")).toHaveLength(0);
      const reasons = fixture.events.map((event) => event.reason);
      expect(reasons).toContain("fallback:recovery-conflict");
    } finally {
      await db.close();
      await side.unsafe("alter system reset max_standby_streaming_delay");
      await side.unsafe("select pg_reload_conf()");
      await side.end({ timeout: 5 });
    }
  });
});

run(
  "a role without EXECUTE on pg_control_system() still reads the standby, with one warning",
  async () => {
    await withDatabase(async (fixture) => {
      const role = `okm_noid_${crypto.randomUUID().slice(0, 8)}`;
      await fixture.admin.unsafe(`
      revoke execute on function pg_control_system() from public;
      create role ${role} login password 'pw';
      grant select on all tables in schema public to ${role};
      grant usage on schema public to ${role};
    `);
      try {
        await waitForReplayLsn("a", await readInsertLsn());
        const as = (base: string): string => {
          const next = new URL(base);
          next.username = role;
          next.password = "pw";
          return next.href.replace(/\/$/, "");
        };
        const db = await open(
          fixture,
          [{ url: as(sameDatabase(fixture.url, replicaUrl("a"))), name: "a" }],
          {},
          as(fixture.url),
        );
        try {
          await db.connected;
          fixture.events.length = 0;
          expect((await db.notes.find({ limit: 1 }))[0]?.title).toBe("first");
          expect(fixture.events.at(-1)?.reason).toBe("auto:a");
          await Bun.sleep(700);
          await db.notes.find({ limit: 1 });
          const lines = warned().filter((line) => line.includes("pg_control_system"));
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain('"a"');
        } finally {
          await db.close();
        }
      } finally {
        await fixture.admin.unsafe(`
        reassign owned by ${role} to okm;
        drop owned by ${role};
      `);
        await fixture.admin.unsafe(`drop role ${role}`);
      }
    });
  },
);

run(
  "a read through a writing function runs once on the primary and raises the watermark",
  async () => {
    await withDatabase(async (fixture) => {
      const db = await open(fixture, [standby(fixture, "a")]);
      try {
        await db.connected;
        // The pinned read keeps the standby's own error, and nothing ran on the primary.
        expect(String(await caught(db.held.find({ limit: 1, route: "replica" })))).toMatch(
          /read-only/i,
        );
        await pauseWalReplay("a");
        await Bun.sleep(500);
        fixture.events.length = 0;
        const rows = await db.held.find({ limit: 1 });
        expect(rows).toEqual([{ id: "1", title: "held" }]);
        expect(fixture.events.map((event) => event.reason)).toEqual([
          "auto:a",
          "fallback:replica-refused",
        ]);
        expect(fixture.events.at(-1)?.endpoint).toBe("primary");
        const [seq] = await fixture.admin.unsafe("select last_value::text as v from okm_seq");
        expect(seq?.v).toBe("1");
        // The standby is paused below the sequence's WAL record: the watermark moved past it.
        fixture.events.length = 0;
        await db.notes.find({ limit: 1 });
        expect(fixture.events.at(-1)).toEqual({
          op: "read",
          endpoint: "primary",
          reason: "fallback:behind",
        });
      } finally {
        await resumeWalReplay("a");
        await db.close();
      }
    });
  },
);

run("Fallback.error keeps its meaning for what a standby refuses", async () => {
  await withDatabase(async (fixture) => {
    const db = await connect(
      topology({
        primary: fixture.url,
        replicas: [standby(fixture, "a")],
        routing: { probe: 200, fallback: Fallback.error, consistency: Consistency.eventual },
      }),
      { schema: app, onRoute: (event) => fixture.events.push(event) },
    );
    try {
      await db.connected;
      expect(String(await caught(db.held.find({ limit: 1 })))).toMatch(/read-only/i);
      expect(String(await caught(db.scratch.find({ limit: 1 })))).toMatch(/unlogged|OKM1844/i);
    } finally {
      await db.close();
    }
  });
});

run("a read of an unlogged table goes to the primary with no standby attempt", async () => {
  await withDatabase(async (fixture) => {
    const db = await open(fixture, [standby(fixture, "a")]);
    try {
      await db.connected;
      fixture.events.length = 0;
      const rows = await db.scratch.find({ limit: 5 });
      expect(rows.map((row) => row.title)).toEqual(["unlogged-row"]);
      expect(fixture.events).toEqual([
        { op: "read", endpoint: "primary", reason: "fallback:unlogged" },
      ]);
    } finally {
      await db.close();
    }
  });
});
