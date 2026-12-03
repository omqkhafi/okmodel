/**
 * A hub torn down while it connects arms no heartbeat and prints no warning (Postgres).
 *
 * `until()` resolving ends its subscription, and the last subscription closes the
 * hub. When that lands while the hub is still connecting or proving, the connect
 * must stop where it stands. Each case holds one step of the listen socket's
 * answer, lets `until` resolve, then releases the step. Every socket is a real one:
 * postgres.js, node-postgres, and Bun.sql against the topology primary. Each case runs in its
 * own process (`watch-teardown.worker.ts`): the warning prints once per process, and
 * a leaked heartbeat keeps a process open.
 *
 * The delay-link case runs the `until.ts` program of the watch page with the listen
 * connection 100 ms away in each direction.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { leavesNothing, runTeardown, summary } from "./watch-teardown-run.js";

const gate = await loadPostgresGate();
const MS = 40_000;
const DRIVERS = ["postgres.js", "pg", "bun"] as const;
const LOST = "okmodel: watch is polling (the listen connection closed).";

for (const driver of DRIVERS) {
  const torn = async (variant: string, heartsMade = 0, warnings: string[] = []): Promise<void> => {
    const run = await runTeardown(driver, variant);
    expect(summary(run), run.log).toEqual(leavesNothing(heartsMade, warnings));
  };

  postgresTest(
    gate,
    `a teardown while openSocket has not returned closes that socket and arms nothing (${driver})`,
    () => torn("open"),
    MS,
  );

  postgresTest(
    gate,
    `a teardown during the channel LISTEN leaves no warning, heartbeat, or socket (${driver})`,
    () => torn("listen"),
    MS,
  );

  postgresTest(
    gate,
    `a teardown during the ping LISTEN leaves no warning, heartbeat, or socket (${driver})`,
    () => torn("ping-listen"),
    MS,
  );

  postgresTest(
    gate,
    `a teardown while the ping delivery is awaited leaves no warning, heartbeat, or socket (${driver})`,
    () => torn("ping-wait"),
    MS,
  );

  postgresTest(
    gate,
    `a teardown during the ping UNLISTEN, after the proof result exists, leaves no heartbeat (${driver})`,
    () => torn("unlisten"),
    MS,
  );

  postgresTest(
    gate,
    `a teardown during the ping LISTEN of a reconnect attempt arms no second heartbeat (${driver})`,
    // The first hub settled and armed one heartbeat. Losing its socket is the one
    // legitimate warning. The reconnect attempt adds nothing.
    () => torn("reconnect", 1, [LOST]),
    MS,
  );

  postgresTest(
    gate,
    `a teardown while the reconnect timer is pending opens no second socket (${driver})`,
    async () => {
      const run = await runTeardown(driver, "reconnect-timer");
      expect(summary(run), run.log).toEqual(leavesNothing(1, [LOST]));
    },
    MS,
  );

  postgresTest(
    gate,
    `until resolving after the hub settled: the heartbeat was armed and forget cleared it (${driver})`,
    async () => {
      const run = await runTeardown(driver, "settled");
      expect(summary(run), run.log).toEqual(leavesNothing(1));
    },
    MS,
  );

  postgresTest(
    gate,
    `the until.ts program over a 100 ms link ends by itself and prints no warning (${driver})`,
    async () => {
      const run = await runTeardown(driver, "until-proxy", "100");
      expect({ ...summary(run), order: [], extra: run.extra }, run.log).toEqual({
        ...leavesNothing(0),
        order: [],
        extra: { first: { id: 1, status: "paid" }, second: "timeout" },
      });
    },
    MS,
  );
}
