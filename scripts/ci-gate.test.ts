/**
 * `gate / check` fails a job that should have run and did not succeed.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { GATE_JOBS, gateFailures, parseGateJson, type GateNeeds } from "./ci-gate.js";
import { ciPlan } from "./ci-paths.js";
import { repoRoot } from "./root.js";

/** Every job with `success`, except the ones named. */
function needs(results: Readonly<Record<string, string>> = {}): GateNeeds {
  return Object.fromEntries(
    Object.keys(GATE_JOBS).map((name) => [name, { result: results[name] ?? "success" }]),
  );
}

const OPTIONAL = [
  "test",
  "suite",
  "postgres",
  "lifecycle",
  "site",
  "docscode",
  "pack",
  "docsloop",
] as const;

/** The plan key that asks for each optional job. */
const ASKED_BY: Readonly<Record<(typeof OPTIONAL)[number], readonly string[]>> = {
  test: ["testjobs"],
  suite: ["full", "floors", "examples", "pooler"],
  postgres: ["pgjobs"],
  lifecycle: ["lifecycle"],
  site: ["site"],
  docscode: ["docscode"],
  pack: ["pack"],
  docsloop: ["docsloop"],
};

test("a job the plan asked for and that was skipped fails", () => {
  for (const job of OPTIONAL) {
    for (const key of ASKED_BY[job]) {
      expect(gateFailures(needs({ [job]: "skipped" }), { [key]: "true" })).toEqual([
        `${job}: skipped`,
      ]);
      expect(gateFailures(needs(), { [key]: "true" })).toEqual([]);
    }
  }
});

test("a list asks for its job when it has an item", () => {
  const floors = JSON.stringify([{ driver: "pg", version: "latest" }]);
  expect(gateFailures(needs({ suite: "skipped" }), { floors })).toEqual(["suite: skipped"]);
  expect(gateFailures(needs({ suite: "skipped" }), { floors: "[]" })).toEqual([]);
  const pgjobs = JSON.stringify([{ shard: "1/1", files: "tests/pull-pg.test.ts" }]);
  expect(gateFailures(needs({ postgres: "skipped" }), { pgjobs })).toEqual(["postgres: skipped"]);
  expect(gateFailures(needs({ postgres: "skipped" }), { pgjobs: "[]" })).toEqual([]);
});

test("a job the plan did not ask for may be skipped", () => {
  const skipped = Object.fromEntries(OPTIONAL.map((job) => [job, "skipped"]));
  const plan = Object.fromEntries(Object.keys(ciPlan([])).map((key) => [key, "false"]));
  expect(gateFailures(needs(skipped), plan)).toEqual([]);
  expect(gateFailures(needs(skipped), {})).toEqual([]);
});

test("a job that always runs may not be skipped", () => {
  for (const job of ["changes", "static", "pull"]) {
    expect(gateFailures(needs({ [job]: "skipped" }), {})).toEqual([`${job}: skipped`]);
  }
});

test("a failed or cancelled job fails, asked or not", () => {
  for (const result of ["failure", "cancelled"]) {
    for (const job of Object.keys(GATE_JOBS)) {
      expect(gateFailures(needs({ [job]: result }), {})).toEqual([`${job}: ${result}`]);
    }
  }
});

test("a job the gate does not know fails, and so does a known job needs leaves out", () => {
  expect(gateFailures({ ...needs(), extra: { result: "success" } }, {})).toEqual([
    "extra: the gate does not know this job",
  ]);
  expect(gateFailures({ ...needs(), extra: { result: "skipped" } }, {})).toHaveLength(1);
  const { static: _gone, ...rest } = needs();
  expect(gateFailures(rest, {})).toEqual(["static: missing from needs"]);
});

test("the gate knows exactly the jobs ci.yml needs, and every plan key that selects one", () => {
  const workflow = readFileSync(join(repoRoot(), ".github/workflows/ci.yml"), "utf8");
  const jobs = (Bun.YAML.parse(workflow) as { jobs: Record<string, { needs?: string[] }> }).jobs;
  expect([...(jobs.check?.needs ?? [])].sort()).toEqual(Object.keys(GATE_JOBS).sort());
  // Every job but the gate and the report-only bench is one the gate waits for.
  expect(
    Object.keys(jobs)
      .filter((job) => job !== "check" && job !== "bench")
      .sort(),
  ).toEqual(Object.keys(GATE_JOBS).sort());
  for (const key of Object.values(ASKED_BY).flat()) expect(Object.keys(ciPlan([]))).toContain(key);
  expect(workflow).toContain("NEEDS: ${{ toJSON(needs) }}");
  expect(workflow).toContain("PLAN: ${{ toJSON(needs.changes.outputs) }}");
});

test("NEEDS and PLAN must be JSON objects", () => {
  expect(parseGateJson("PLAN", "{}")).toEqual({});
  for (const text of [undefined, "", "null", "[]", "1"]) {
    expect(() => parseGateJson("PLAN", text)).toThrow(/PLAN/);
  }
  expect(() => parseGateJson("NEEDS", "{")).toThrow();
});
