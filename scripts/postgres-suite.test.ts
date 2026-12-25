/**
 * postgres-suite — R2 preflight probe and skip counter, and the connection high-water mark.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  connectionPeakReport,
  connectionPeakWarns,
  discoverTestFiles,
  failedStatePath,
  postgresReachable,
  readSkipCount,
  rerunPlan,
  sampleConnections,
  suiteSteps,
  parseSuiteFiles,
} from "./postgres-suite.js";

describe("discoverTestFiles", () => {
  test("skips hidden directories, as bun test does", () => {
    const root = mkdtempSync(join(tmpdir(), "okm-walk-"));
    try {
      for (const file of ["a.test.ts", ".okm-pull-x/b.test.ts", ".cache/c.test.ts"]) {
        mkdirSync(join(root, file, ".."), { recursive: true });
        writeFileSync(join(root, file), "");
      }
      expect(discoverTestFiles(root)).toEqual(["a.test.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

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

describe("connection high-water mark", () => {
  test("the warning starts at 70% of max_connections and not below", () => {
    expect(connectionPeakWarns({ peak: 69, max: 100, samples: 3 })).toBe(false);
    expect(connectionPeakWarns({ peak: 70, max: 100, samples: 3 })).toBe(true);
    expect(connectionPeakWarns({ peak: 100, max: 100, samples: 3 })).toBe(true);
  });

  test("the report names the peak, the limit, and the sampling bound", () => {
    const report = connectionPeakReport("Postgres 18 shard s3", {
      peak: 12,
      max: 100,
      samples: 40,
    });
    expect(report.summary).toContain("### Postgres connections: Postgres 18 shard s3");
    expect(report.summary).toContain("peak 12 of max_connections 100 (12%), 40 samples every 2 s");
    expect(report.warning).toBeUndefined();
  });

  test("a high peak adds a warning line and the report still ends the same way", () => {
    const report = connectionPeakReport("Postgres 18 shard s3", { peak: 85, max: 100, samples: 9 });
    expect(report.line).toBe("peak 85 of max_connections 100 (85%)");
    expect(report.warning).toContain("reached 85% of max_connections");
    expect(report.warning).toContain("starts at 70%");
  });

  test("no sample is reported as such and never as a warning", () => {
    for (const none of [undefined, { peak: 0, max: 0, samples: 0 }]) {
      const report = connectionPeakReport("job", none);
      expect(report.summary).toContain("no sample could be read from the primary");
      expect(report.warning).toBeUndefined();
    }
  });

  test("a primary nobody listens on yields no peak and does not throw", async () => {
    const sampler = await sampleConnections("postgres://okm:okm@127.0.0.1:1/okm");
    expect(await sampler.stop()).toBeUndefined();
  }, 30_000);
});

describe("suiteSteps", () => {
  const files = ["tests/a-pg.test.ts", "tests/replication.test.ts", "tests/b-pg.test.ts"];

  test("a shard runs the batch in parallel and then the lane one file at a time", () => {
    expect(suiteSteps(files, true)).toEqual([
      { flags: ["--parallel=2"], files: ["tests/a-pg.test.ts", "tests/b-pg.test.ts"] },
      { flags: [], files: ["tests/replication.test.ts"] },
    ]);
  });

  test("a run that is not a shard is one serial step, and an empty step is left out", () => {
    expect(suiteSteps(files, false)).toEqual([{ flags: [], files }]);
    expect(suiteSteps(["tests/replication.test.ts"], true)).toEqual([
      { flags: [], files: ["tests/replication.test.ts"] },
    ]);
  });
});

test("--files takes a comma list and refuses an empty one", () => {
  expect(parseSuiteFiles(["bun", "postgres-suite.ts"])).toBeUndefined();
  expect(parseSuiteFiles(["bun", "x", "--files", "a.test.ts,b.test.ts"])).toEqual([
    "a.test.ts",
    "b.test.ts",
  ]);
  for (const argv of [["--files"], ["--files", ""]]) {
    expect(() => parseSuiteFiles(argv)).toThrow("--files");
  }
});
