/**
 * A wrapped connection keeps the stop-race closed.
 *
 * The race is the one in tests/tx-stopped-leaves-nothing-pg.test.ts: the abort
 * lands while the first signal-bearing statement waits on the lazy watch
 * import. Topology and the test recorder wrap the reserved connection, so the
 * discard hook has to be copied onto the wrapper.
 *
 * Measured before that copy, 8 lanes of 25 tries, fresh process per lane:
 * topology 0 leaked (the inner stale check already refuses the statement),
 * recorder 0 leaked (same), and the hook was absent on both. PGlite 0 leaked
 * of 200 (the session refuses an aborted watch; `pg_sleep` blocks the process,
 * so an in-flight abort cannot land). Neon WebSocket 0 leaked of 200 (the
 * signal is stripped, so the statement stays in the transaction). Neon HTTP
 * has no interactive `tx()` (OKM1111). `db.with()` returns the inner
 * connection, so the hook is already there.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { repoRoot } from "../scripts/root.js";

const gate = await loadPostgresGate();

const LANES = 8;
const TRIES = 25;

type Lane = {
  readonly tries: number;
  readonly rejected: number;
  readonly leaked: number;
  readonly discard: boolean;
  readonly next: string;
  readonly clean: boolean;
};

async function lane(driver: string): Promise<Lane> {
  const proc = Bun.spawn(["bun", "tests/tx-stopped-wrapped.worker.ts", driver, String(TRIES)], {
    cwd: repoRoot(),
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code, `${stdout}\n${stderr}`).toBe(0);
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Lane;
}

for (const driver of ["topology", "recorder"]) {
  postgresTest(
    gate,
    `${driver}: a rejected tx() on a wrapped connection leaves no row, and the discard hook is present`,
    async () => {
      const lanes = await Promise.all(Array.from({ length: LANES }, () => lane(driver)));
      expect(lanes.reduce((sum, each) => sum + each.tries, 0)).toBe(LANES * TRIES);
      expect(lanes.reduce((sum, each) => sum + each.rejected, 0)).toBeGreaterThan(0);
      for (const each of lanes) {
        expect(each.leaked).toBe(0);
        expect(each.discard).toBe(true);
        expect(each.next).toBe("ok");
        expect(each.clean).toBe(true);
      }
    },
    120_000,
  );
}
