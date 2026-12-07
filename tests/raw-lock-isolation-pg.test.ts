/**
 * A test file that registers the process-global raw lock leaves nothing behind.
 *
 * `registerRawLock` is a process-wide slot. `call-guard.test.ts` once filled it at module
 * load and never cleared it, so a typed-raw file that ran after it in the same `bun test`
 * process read that lock and failed with OKM1601. Bun's `--randomize` with a pinned seed
 * runs the two files in an order that used to fail, in one process.
 */

import { expect } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";

const gate = await loadPostgresGate();

/** Seeds that put `call-guard` before `raw-typed-pg` and failed before the lock was cleared. */
const SEEDS = [7, 8] as const;

for (const seed of SEEDS) {
  postgresTest(
    gate,
    `call-guard and raw-typed-pg pass in one process (seed ${String(seed)})`,
    async () => {
      const proc = Bun.spawn(
        [
          "bun",
          "test",
          "--randomize",
          `--seed=${String(seed)}`,
          "tests/call-guard.test.ts",
          "tests/raw-typed-pg.test.ts",
        ],
        {
          cwd: repoRoot(),
          env: {
            ...process.env,
            REQUIRE_DOCKER: "1",
            OKM_POSTGRES_SKIP_FILE: "",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const report = `${out}\n${err}`;
      expect(report).toMatch(/\b0 fail\b/);
      expect(report).not.toContain("OKM1601");
      expect(code).toBe(0);
    },
    60_000,
  );
}
