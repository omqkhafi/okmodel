/**
 * Watch notify goes to the primary, `statements()` sums a topology, and a view a standby cannot
 * read goes to the primary (real Postgres topology).
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/topology-primary-routes-pg.test.ts`.
 * Every test holds the replication lock, like the other replica files.
 */

import { afterEach, beforeEach, expect, spyOn } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { view } from "../src/dialects/pg/view/index.js";
import { named } from "../src/runtime/pg/named.js";
import { topology } from "../src/runtime/pg/topology.js";
import { watch } from "../src/runtime/pg/watch.js";
import { Fallback, type RouteEvent } from "../src/runtime/topology.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import {
  readInsertLsn,
  waitForReplayLsn,
  withReplicationLock,
} from "../packages/harness/src/replication.js";
import { replicaUrl, type ReplicaName } from "../packages/harness/src/topology.js";

const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() }, { watch: watch() });
const scratch = table(
  "scratch",
  { id: t.integer().primaryKey(), title: t.text() },
  { storage: { unlogged: true } },
);
const scratchView = view("scratch_view", { tables: [scratch] }, (q) => q.scratch.find());
const app = schema({ tables: [notes, scratch], views: [scratchView] });
// A view made by hand, declared as a plain table: only the standby's refusal tells the router.
const handView = table("hand_view", {
  id: t.integer().primaryKey(),
  title: t.text(),
});
const handApp = schema({ tables: [notes, handView] });

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const run = (name: string, fn: () => Promise<void>, ms = 120_000): void =>
  postgresTest(gate, name, () => withReplicationLock(fn), ms);

function sameDatabase(url: string, base: string): string {
  const target = new URL(base);
  target.pathname = new URL(url).pathname;
  return target.href.replace(/\/$/, "");
}

type Fixture = { readonly url: string; readonly events: RouteEvent[] };

async function withDatabase(fn: (fixture: Fixture) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await admin.unsafe(`
      create view hand_view as select id, title from scratch;
      insert into scratch values (1, 'one');
    `);
    const lsn = await readInsertLsn();
    await waitForReplayLsn("a", lsn);
    await waitForReplayLsn("b", lsn);
    await fn({ url: database.url, events: [] });
  } finally {
    await admin.end({ timeout: 5 }).catch(() => undefined);
    await database.close();
  }
}

function standby(fixture: Fixture, name: ReplicaName) {
  return { url: sameDatabase(fixture.url, replicaUrl(name)), name };
}

const reasons = (fixture: Fixture, prefix: string): string[] =>
  fixture.events.map((event) => event.reason).filter((reason) => reason.startsWith(prefix));

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(25);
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

for (const driver of ["postgresjs", "pg"] as const) {
  const load = () =>
    driver === "pg" ? import("../src/runtime/pg/pg.js") : import("../src/runtime/pg/postgresjs.js");

  run(`${driver}: a live read on a topology with Fallback.error reaches push`, async () => {
    await withDatabase(async (fixture) => {
      const { connect } = await load();
      const db = await connect(
        topology({
          primary: fixture.url,
          replicas: [standby(fixture, "a")],
          routing: { probe: 200, fallback: Fallback.error },
        }),
        { schema: app, onRoute: (event) => fixture.events.push(event) },
      );
      try {
        const sub = db.notes.watch({ query: { limit: 5 } }, () => undefined);
        await sub.run();
        await until(() => sub.state === "push", 5_000, "push");
        expect(reasons(fixture, "fallback:replica-refused")).toEqual([]);
        expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain("polling");
        await sub.stop();
      } finally {
        await db.close();
      }
    });
  });

  run(`${driver}: statements() counts named calls of a topology`, async () => {
    await withDatabase(async (fixture) => {
      const { connect } = await load();
      const db = await connect(
        topology({
          primary: fixture.url,
          replicas: [standby(fixture, "a"), standby(fixture, "b")],
          routing: { probe: 200 },
        }),
        { schema: app, prepared: named(), max: 2 },
      );
      try {
        for (let i = 0; i < 10; i += 1) await db.notes.find({ limit: 1 });
        const report = (await db.statements()) as {
          mode: string;
          routed: { named: number };
        };
        expect(report.mode).toBe("named");
        expect(report.routed.named).toBeGreaterThanOrEqual(10);
      } finally {
        await db.close();
      }
    });
  });
}

run(
  "an OKM view over an unlogged table goes to the primary with one fallback:unlogged event",
  async () => {
    await withDatabase(async (fixture) => {
      const { connect } = await import("../src/runtime/pg/postgresjs.js");
      const db = await connect(
        topology({
          primary: fixture.url,
          replicas: [standby(fixture, "a")],
          routing: { probe: 200 },
        }),
        { schema: app, onRoute: (event) => fixture.events.push(event) },
      );
      try {
        fixture.events.length = 0;
        expect(await db.views.scratchView.find({ limit: 1 })).toHaveLength(1);
        expect(reasons(fixture, "fallback:unlogged")).toHaveLength(1);
        expect(reasons(fixture, "fallback:replica-refused")).toEqual([]);
      } finally {
        await db.close();
      }
    });
  },
);

run("a hand-made view a standby refuses is tried once and then goes to the primary", async () => {
  await withDatabase(async (fixture) => {
    const { connect } = await import("../src/runtime/pg/postgresjs.js");
    const db = await connect(
      topology({
        primary: fixture.url,
        replicas: [standby(fixture, "a")],
        routing: { probe: 200 },
      }),
      { schema: handApp, onRoute: (event) => fixture.events.push(event) },
    );
    try {
      fixture.events.length = 0;
      for (let i = 0; i < 5; i += 1) {
        expect(await db.hand_view.find({ limit: 5 })).toHaveLength(1);
      }
      expect(reasons(fixture, "fallback:replica-refused").length).toBeLessThanOrEqual(1);
    } finally {
      await db.close();
    }
  });
});
