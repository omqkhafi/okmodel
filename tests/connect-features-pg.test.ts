/**
 * Connect and client features as values, on real Postgres (a primary and two
 * hot standbys).
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/connect-features-pg.test.ts`.
 * Every accepted option of `topology()` and `named()` is its own test, so the
 * option-to-test map in the pull request is a list of these titles.
 */

import { expect } from "bun:test";
import { readFileSync } from "node:fs";

import { guarded } from "../src/contracts/calls.js";
import { OkmError } from "../src/contracts/error.js";
import { fragment, raw, schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { named } from "../src/runtime/pg/named.js";
import { topology } from "../src/runtime/pg/topology.js";
import {
  readTopology,
  type RouteEvent,
  Consistency,
  Fallback,
  Select,
} from "../src/runtime/topology.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import {
  pauseWalReplay,
  readInsertLsn,
  resumeWalReplay,
  waitForReplayLsn,
  withReplicationLock,
} from "../packages/harness/src/replication.js";
import { primaryUrl, replicaUrl } from "../packages/harness/src/topology.js";

const notes = table("cf_topo", { id: t.text().primaryKey(), title: t.text() });
const app = schema({ tables: [notes] });
const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const primary = primaryUrl();
const east = replicaUrl("a");
const west = replicaUrl("b");
const DEAD = "postgres://okm:okm@127.0.0.1:1/okm";

/** Creates the table on the primary and waits until both standbys have it. */
async function withTable<T>(run: () => Promise<T>): Promise<T> {
  const admin = openPostgres();
  await admin.unsafe(
    "create table if not exists cf_topo (id text primary key, title text); insert into cf_topo values ('seed', 'first') on conflict do nothing",
  );
  const lsn = await readInsertLsn(admin);
  await waitForReplayLsn("a", lsn);
  await waitForReplayLsn("b", lsn);
  try {
    return await run();
  } finally {
    await admin.unsafe("drop table if exists cf_topo").catch(() => undefined);
    await admin.end({ timeout: 5 });
  }
}

type Routing = NonNullable<Parameters<typeof topology>[0]["routing"]>;

async function open(
  routing: Routing | undefined,
  replicas: readonly (
    | string
    | { url: string; name?: string; weight?: number; pool?: { max: number } }
  )[] = [
    { url: east, name: "east" },
    { url: west, name: "west" },
  ],
) {
  const events: RouteEvent[] = [];
  const db = await connect(
    topology({ primary, replicas: [...replicas], ...(routing === undefined ? {} : { routing }) }),
    {
      schema: app,
      onRoute: (event) => events.push(event),
    },
  );
  await db.connected;
  return { db, events };
}

const autoReads = (events: readonly RouteEvent[]) =>
  events.filter((event) => event.op === "read" && event.reason !== "primary-required");

function routed(name: string, run: () => Promise<void>, locked = false): void {
  postgresTest(gate, name, () => withTable(locked ? () => withReplicationLock(run) : run), 60_000);
}

routed("topology: replicas take a url, a weight, a name, and pool.max", async () => {
  const { db, events } = await open(undefined, [
    { url: east, name: "east", weight: 2, pool: { max: 2 } },
  ]);
  try {
    events.length = 0;
    await db.cf_topo.find({ limit: 1 });
    expect(autoReads(events).map((event) => event.endpoint)).toEqual(["east"]);
  } finally {
    await db.close();
  }
});

routed("topology: a replica given as a URL string is named replica-1", async () => {
  const { db, events } = await open(undefined, [east]);
  try {
    events.length = 0;
    await db.cf_topo.find({ limit: 1 });
    expect(autoReads(events).map((event) => event.endpoint)).toEqual(["replica-1"]);
  } finally {
    await db.close();
  }
});

routed("topology: no replicas, every read runs on the primary", async () => {
  const { db, events } = await open(undefined, []);
  try {
    events.length = 0;
    await db.cf_topo.find({ limit: 1 });
    expect(events.map((event) => event.reason)).toEqual(["fallback:no-replicas"]);
  } finally {
    await db.close();
  }
});

routed("routing.probe: a replica that misses the first probe is left out", async () => {
  const { db, events } = await open({ probe: "500ms" }, [{ url: DEAD, name: "dead" }]);
  try {
    events.length = 0;
    await db.cf_topo.find({ limit: 1 });
    expect(events.map((event) => event.reason)).toEqual(["fallback:unhealthy"]);
  } finally {
    await db.close();
  }
});

for (const [label, select] of [
  ["weighted", Select.weighted],
  ["leastConnections", Select.leastConnections],
  ["latencyAware", Select.latencyAware],
] as const) {
  routed(`routing.select ${label}: an automatic read goes to a replica`, async () => {
    const { db, events } = await open({ select });
    try {
      events.length = 0;
      await db.cf_topo.find({ limit: 1 });
      const [read] = autoReads(events);
      expect(read?.reason.startsWith("auto:")).toBe(true);
    } finally {
      await db.close();
    }
  });
}

routed("routing.select omitted: weighted is the default and a read goes to a replica", async () => {
  const { db, events } = await open(undefined);
  try {
    events.length = 0;
    await db.cf_topo.find({ limit: 1 });
    expect(autoReads(events)[0]?.reason.startsWith("auto:")).toBe(true);
  } finally {
    await db.close();
  }
});

routed("routing.select roundRobin: reads take turns in config order", async () => {
  const { db, events } = await open({ select: Select.roundRobin });
  try {
    events.length = 0;
    for (let read = 0; read < 4; read += 1) await db.cf_topo.find({ limit: 1 });
    expect(autoReads(events).map((event) => event.endpoint)).toEqual([
      "east",
      "west",
      "east",
      "west",
    ]);
  } finally {
    await db.close();
  }
});

routed("routing.select as a function: the candidate it returns serves the read", async () => {
  const seen: string[][] = [];
  const { db, events } = await open({
    select: (candidates) => {
      seen.push(candidates.map((candidate) => candidate.name));
      return candidates.at(-1)?.name ?? "east";
    },
  });
  try {
    events.length = 0;
    await db.cf_topo.find({ limit: 1 });
    expect(autoReads(events).map((event) => event.endpoint)).toEqual(["west"]);
    expect(seen).toEqual([["east", "west"]]);
  } finally {
    await db.close();
  }
});

routed(
  "routing.consistency session: after a write a lagging replica is not read",
  async () => {
    await pauseWalReplay("a");
    await pauseWalReplay("b");
    try {
      const { db, events } = await open({ consistency: Consistency.session });
      try {
        await db.cf_topo.insert({ id: "s1", title: "written" });
        events.length = 0;
        const found = await db.cf_topo.find({ where: { id: "s1" }, limit: 1 });
        expect(found.length).toBe(1);
        expect(events.at(-1)?.endpoint).toBe("primary");
      } finally {
        await db.close();
      }
    } finally {
      await resumeWalReplay("a");
      await resumeWalReplay("b");
    }
  },
  true,
);

routed(
  "routing.consistency eventual: after a write the read still goes to a replica",
  async () => {
    await pauseWalReplay("a");
    await pauseWalReplay("b");
    try {
      const { db, events } = await open({ consistency: Consistency.eventual });
      try {
        await db.cf_topo.insert({ id: "e1", title: "written" });
        events.length = 0;
        const found = await db.cf_topo.find({ where: { id: "e1" }, limit: 1 });
        expect(found.length).toBe(0);
        expect(events.at(-1)?.reason.startsWith("auto:")).toBe(true);
      } finally {
        await db.close();
      }
    } finally {
      await resumeWalReplay("a");
      await resumeWalReplay("b");
    }
  },
  true,
);

routed(
  "routing.fallback primary: with every replica down the read runs on the primary",
  async () => {
    const { db, events } = await open({ fallback: Fallback.primary, probe: "500ms" }, [
      { url: DEAD, name: "dead" },
    ]);
    try {
      events.length = 0;
      expect((await db.cf_topo.find({ limit: 1 }))[0]?.title).toBe("first");
      expect(events.at(-1)?.endpoint).toBe("primary");
    } finally {
      await db.close();
    }
  },
);

routed("routing.fallback error: with every replica down the read is OKM1844", async () => {
  const { db } = await open({ fallback: Fallback.error, probe: "500ms" }, [
    { url: DEAD, name: "dead" },
  ]);
  try {
    const error = await Promise.resolve(db.cf_topo.find({ limit: 1 })).catch((e: unknown) => e);
    expect((error as OkmError).code).toBe("OKM1844");
  } finally {
    await db.close();
  }
});

routed("routing.maxLag as a size: a replica within the ceiling serves the read", async () => {
  const { db, events } = await open({ maxLag: "1GB" });
  try {
    events.length = 0;
    await db.cf_topo.find({ limit: 1 });
    expect(autoReads(events)[0]?.reason.startsWith("auto:")).toBe(true);
  } finally {
    await db.close();
  }
});

routed("routing.maxLag as a duration: it is accepted", async () => {
  const { db } = await open({ maxLag: "5s" });
  await db.close();
});

routed(
  "routing.maxLag: a replica behind the ceiling is skipped",
  async () => {
    await pauseWalReplay("a");
    await pauseWalReplay("b");
    try {
      const { db, events } = await open({
        consistency: Consistency.eventual,
        maxLag: "1B",
        probe: "200ms",
      });
      try {
        await db.cf_topo.insert({ id: "lag1", title: "written" });
        await Bun.sleep(900);
        events.length = 0;
        await db.cf_topo.find({ limit: 1 });
        expect(events.at(-1)?.endpoint).toBe("primary");
        expect(events.at(-1)?.reason).toBe("fallback:behind");
      } finally {
        await db.close();
      }
    } finally {
      await resumeWalReplay("a");
      await resumeWalReplay("b");
    }
  },
  true,
);

routed("routing: each bad key is OKM1120 when connect runs", async () => {
  const bad = [
    { probe: 0 },
    { select: "fastest" },
    { consistency: "strong" },
    { fallback: "none" },
    { maxLag: 5 },
  ];
  for (const routing of bad) {
    const error = await open(routing as never).then(
      () => undefined,
      (e: unknown) => e as OkmError,
    );
    expect(error?.code).toBe("OKM1120");
  }
});

routed(
  "route per call: route primary reads the primary and route replica reads a replica",
  async () => {
    const { db, events } = await open(undefined);
    try {
      events.length = 0;
      await db.cf_topo.find({ limit: 1, route: "primary" });
      await db.cf_topo.find({ limit: 1, route: "replica" });
      expect(events.map((event) => event.reason)).toEqual([
        "constraint:primary",
        "constraint:replica",
      ]);
    } finally {
      await db.close();
    }
  },
);

routed(
  "db.using: primary and replica force a route, and a write on replica is OKM1840",
  async () => {
    const { db, events } = await open(undefined);
    try {
      events.length = 0;
      await db.using("replica").cf_topo.find({ limit: 1 });
      await db.using("primary").cf_topo.find({ limit: 1 });
      const [first, second] = events
        .filter((event) => event.reason.startsWith("constraint:"))
        .map((event) => event.endpoint);
      expect(first).not.toBe("primary");
      expect(second).toBe("primary");
      const error = await Promise.resolve(
        db.using("replica").cf_topo.insert({ id: "u1", title: "no" }),
      ).catch((e: unknown) => e);
      expect((error as OkmError).code).toBe("OKM1840");
    } finally {
      await db.close();
    }
  },
);

routed("db.use(guarded(fn)) on a topology client keeps the routing", async () => {
  const { db, events } = await open(undefined);
  try {
    const readOnly = db.use(
      guarded((call) => {
        if (call.kind !== "read") throw new Error("read-only");
      }),
    );
    events.length = 0;
    await readOnly.cf_topo.find({ limit: 1 });
    expect(autoReads(events)[0]?.reason.startsWith("auto:")).toBe(true);
    const refused = await Promise.resolve(readOnly.cf_topo.insert({ id: "g1", title: "no" })).catch(
      (e: unknown) => e,
    );
    expect((refused as Error).message).toBe("read-only");
  } finally {
    await db.close();
  }
});

routed("a topology client and a plain client in one process do not affect each other", async () => {
  const { db, events } = await open(undefined);
  const plain = connect(primary, { schema: app });
  try {
    events.length = 0;
    await plain.cf_topo.find({ limit: 1 });
    expect(events).toEqual([]);
    expect(readTopology(plain as never)).toBeUndefined();
    await db.cf_topo.find({ limit: 1 });
    expect(events.length).toBeGreaterThan(0);
  } finally {
    await plain.close();
    await db.close();
  }
});

class Count {
  n = 0;
}

for (const [driver, open_] of [
  ["postgresjs", connect],
  ["pg", connectPg],
] as const) {
  for (const [label, prepared] of [
    ["named({ max: 2 })", named({ max: 2 })],
    ["named()", named()],
    ["omitted", undefined],
  ] as const) {
    routed(`${driver}: prepared ${label}`, async () => {
      const options = {
        schema: app,
        max: 1,
        ...(prepared === undefined ? {} : { prepared }),
      };
      const db = (open_ as (url: string, options: object) => unknown)(primary, options) as {
        cf_topo: { find(query: { where: { id: string }; limit: number }): Promise<unknown> };
        close(): Promise<void>;
      };
      try {
        await db.cf_topo.find({ where: { id: "seed" }, limit: 1 });
        const [row] = await raw(
          db.cf_topo as never,
          Count,
          "read",
          fragment`select count(*) as n from pg_prepared_statements`,
        );
        const isNamed = typeof prepared === "object";
        if (isNamed) expect(Number(row?.n)).toBeGreaterThan(0);
        else expect(Number(row?.n)).toBe(0);
      } finally {
        await db.close();
      }
    });
  }
}

type Counts = Record<string, Record<string, Record<string, number>>>;
const before = JSON.parse(
  readFileSync(new URL("./fixtures/connect-features-message-counts.json", import.meta.url), "utf8"),
) as Counts;

for (const driver of ["postgresjs", "pg", "bun"] as const) {
  postgresTest(
    gate,
    `${driver}: a plain app (a URL, no feature) loads no feature module and sends the same messages as 0.11`,
    async () => {
      const child = Bun.spawn(["bun", "tests/connect-features.worker.ts", driver], {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(child.stdout).text();
      const exitCode = await child.exited;
      if (exitCode !== 0) {
        throw new Error(
          `worker exited ${String(exitCode)}\n${await new Response(child.stderr).text()}`,
        );
      }
      const report = JSON.parse(out.trim().split("\n").at(-1) as string) as {
        counts: Record<string, Record<string, number>>;
        loaded: string[];
      };
      expect(report.loaded).toEqual([]);
      expect(report.counts).toEqual(before[driver] as never);
    },
    60_000,
  );
}
