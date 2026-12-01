/**
 * A hub torn down while it connects arms no heartbeat and prints no warning (PGlite).
 *
 * `until()` resolving ends its subscription, and the last subscription closes the
 * hub. When that lands while the hub is still connecting or proving, the connect
 * must stop where it stands. Each case holds one step of the connect, lets `until`
 * resolve, then releases the step. Each runs in its own process
 * (`watch-teardown.worker.ts`): the warning prints once per process, and a leaked
 * heartbeat keeps a process open.
 *
 * PGlite has no socket to open, and its `listen` does not report a lost connection.
 * So it has no open step and no reconnect. `watch-teardown-pg.test.ts` holds those
 * on postgres.js and node-postgres.
 */

import { expect, test } from "bun:test";

import { leavesNothing, runTeardown, summary } from "./watch-teardown-run.js";

const MS = 40_000;

async function torn(variant: string): Promise<void> {
  const run = await runTeardown("PGlite", variant);
  expect(summary(run), run.log).toEqual(leavesNothing(0));
}

test(
  "a teardown during the channel LISTEN leaves no warning, heartbeat, or listener (PGlite)",
  () => torn("listen"),
  MS,
);

test(
  "a teardown during the ping LISTEN leaves no warning, heartbeat, or listener (PGlite)",
  () => torn("ping-listen"),
  MS,
);

test(
  "a teardown while the ping delivery is awaited leaves no warning, heartbeat, or listener (PGlite)",
  () => torn("ping-wait"),
  MS,
);

test(
  "a teardown during the ping UNLISTEN, after the proof result exists, leaves no heartbeat (PGlite)",
  () => torn("unlisten"),
  MS,
);

test(
  "until resolving after the hub settled: the heartbeat was armed and forget cleared it (PGlite)",
  async () => {
    const run = await runTeardown("PGlite", "settled");
    expect(summary(run), run.log).toEqual(leavesNothing(1));
  },
  MS,
);
