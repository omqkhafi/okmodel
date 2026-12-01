/**
 * postgres-suite — R2 preflight probe and skip counter.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { failedStatePath, postgresReachable, readSkipCount, rerunPlan } from "./postgres-suite.js";

describe("R2 postgresReachable", () => {
  test("a refused port is not reachable", async () => {
    expect(await postgresReachable("postgres://okm:okm@127.0.0.1:1/okm")).toBe(false);
  });

  test("a malformed URL is not reachable", async () => {
    expect(await postgresReachable("not a url")).toBe(false);
  });

  test("a blackhole port returns false inside the probe bound", async () => {
    const started = Date.now();
    expect(await postgresReachable("postgres://okm:okm@192.0.2.1:5432/okm")).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);
});

describe("R2 readSkipCount", () => {
  test("counts one skip per appended byte and misses nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "okm-r2-test-"));
    try {
      const path = join(dir, "skips");
      writeFileSync(path, "\n".repeat(13));
      expect(readSkipCount(path)).toBe(13);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing counter file reads as zero", () => {
    expect(readSkipCount(join(tmpdir(), "okm-r2-test-missing", "skips"))).toBe(0);
  });
});

describe("--failed", () => {
  const files = ["tests/a-pg.test.ts", "tests/b-pg.test.ts", "tests/c-pg.test.ts"];
  const base = { wantFailed: true, track: true, run: files };

  test("without the flag every file runs", () => {
    expect(rerunPlan({ ...base, wantFailed: false, recorded: undefined })).toEqual({
      files,
      rerun: false,
    });
  });

  test("the recorded failures that are still in the plan run, in plan order", () => {
    const plan = rerunPlan({
      ...base,
      recorded: {
        version: 1,
        failed: ["tests/c-pg.test.ts", "tests/gone-pg.test.ts", "tests/a-pg.test.ts"],
      },
    });
    expect(plan.files).toEqual(["tests/a-pg.test.ts", "tests/c-pg.test.ts"]);
    expect(plan.rerun).toBe(true);
  });

  test("no recorded failure is a rerun of nothing", () => {
    const plan = rerunPlan({ ...base, recorded: { version: 1, failed: [] } });
    expect(plan).toMatchObject({ files: [], rerun: true });
  });

  test("no state, an unknown failure, and CI run everything and say why", () => {
    for (const plan of [
      rerunPlan({ ...base, recorded: undefined }),
      rerunPlan({ ...base, recorded: { version: 1, failed: "unknown" } }),
      rerunPlan({
        ...base,
        track: false,
        recorded: { version: 1, failed: ["tests/a-pg.test.ts"] },
      }),
    ]) {
      expect(plan.files).toEqual(files);
      expect(plan.rerun).toBe(false);
      expect(plan.note).toContain("running everything");
    }
  });

  test("state is kept per major and shard", () => {
    const root = "/repo";
    expect(failedStatePath(root, "17", undefined)).toBe(
      "/repo/.cache/test-resume/postgres-17-all.json",
    );
    expect(failedStatePath(root, "15", "topology selection")).toBe(
      "/repo/.cache/test-resume/postgres-15-topology-selection.json",
    );
  });
});
