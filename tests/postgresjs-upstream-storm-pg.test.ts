/**
 * Live proof that postgres.js 4 alone raises nothing uncaught under a kill
 * storm (B-02). postgres.js 3.4.9 did, and the adapter kept a process-level
 * listener for it. That listener is gone, and this test is why it can be: the
 * driver does not throw outside the query promise. No OKModel imports.
 */

import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { repoRoot } from "../scripts/root.js";

const gate = await loadPostgresGate();

type StormReport = {
  readonly crashes: number;
  readonly socket: number;
  readonly samples: readonly (readonly [string, string])[];
};

async function runRepro(runtime: "bun" | "node"): Promise<StormReport> {
  const env = { ...process.env, DATABASE_URL: primaryUrl() };
  const script = "docs/postgresjs-kill-storm.mjs";
  if (runtime === "bun") {
    const proc = Bun.spawn(["bun", script], {
      cwd: repoRoot(),
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const line = stdout
      .split("\n")
      .map((row) => row.trim())
      .find((row) => row.startsWith('{"postgres"'));
    expect(line, `${stdout}\n${stderr}`).toBeDefined();
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    return JSON.parse(line!) as StormReport;
  }
  const dir = mkdtempSync(join(tmpdir(), "okm-pgjs-storm-"));
  const outfile = join(dir, "storm.mjs");
  const built = Bun.spawnSync(["bun", "build", script, "--target", "node", "--outfile", outfile], {
    cwd: repoRoot(),
  });
  expect(built.exitCode, built.stderr.toString()).toBe(0);
  const nodeChild = Bun.spawnSync(["node", outfile], {
    cwd: repoRoot(),
    timeout: 120_000,
    env,
  });
  const stdout = nodeChild.stdout?.toString() ?? "";
  const stderr = nodeChild.stderr?.toString() ?? "";
  const line = stdout
    .split("\n")
    .map((row) => row.trim())
    .find((row) => row.startsWith('{"postgres"'));
  expect(line, `${stdout}\n${stderr}`).toBeDefined();
  expect(nodeChild.exitCode, `${stdout}\n${stderr}`).toBe(0);
  return JSON.parse(line!) as StormReport;
}

postgresTest(
  gate,
  "postgres.js 4 alone: a kill storm raises no uncaught exception and no unhandled rejection (B-02)",
  async () => {
    const bunReport = await runRepro("bun");
    expect(bunReport.samples).toEqual([]);
    expect(bunReport.crashes).toBe(0);
    expect(bunReport.socket).toBe(0);

    let nodeMajor = 0;
    try {
      const proc = Bun.spawnSync(["node", "--version"], { stdout: "pipe" });
      if (proc.exitCode === 0) {
        nodeMajor = Number(proc.stdout.toString().trim().replace(/^v/, "").split(".")[0] ?? "0");
      }
    } catch {
      nodeMajor = 0;
    }
    if (nodeMajor >= 20) {
      const nodeReport = await runRepro("node");
      expect(nodeReport.samples).toEqual([]);
      expect(nodeReport.crashes).toBe(0);
      expect(nodeReport.socket).toBe(0);
    }
  },
  180_000,
);
