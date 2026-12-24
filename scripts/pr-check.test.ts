import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import {
  SNAPSHOT_TESTS,
  STATIC_STEPS,
  changedTestFiles,
  failureAdvice,
  formatTimings,
  jobSteps,
  jobsNotRun,
  localDiffPaths,
  packagingChanged,
  pinnedBunRefusal,
  postgresJobs,
  prCheckSteps,
  runPrCheck,
} from "./pr-check.js";
import { ciPlan, diffPaths, docsLoopPages } from "./ci-paths.js";
import { repoRoot } from "./root.js";
import { removeTempRepos, tempRepo, writeFiles } from "./temp-repo.js";

test("the gates run in the documented order and the baseline gates name an update", () => {
  const names = STATIC_STEPS.map((step) => step.name);
  expect(names[0]).toBe("format:check");
  expect(names.indexOf("build")).toBeLessThan(names.indexOf("entry-cost"));
  expect(names.at(-1)).toBe("size");
  expect(STATIC_STEPS.find((step) => step.name === "pack-contract")?.update).toContain("scripts/");
});

test("entry-cost names no update command: a stale baseline is report-only there", () => {
  const step = STATIC_STEPS.find((candidate) => candidate.name === "entry-cost");
  expect(step?.update).toBeUndefined();
  const advice = failureAdvice(step as NonNullable<typeof step>).join("\n");
  expect(advice).toContain("never fails this gate");
  expect(advice).toContain("forbidden module");
  expect(advice).toContain("dialect");
  // The cross-cutting step says the same instead of sending the agent to update a baseline.
  const cross = STATIC_STEPS.find((candidate) => candidate.name === "cross-cutting tests");
  expect(cross?.update).toContain("report-only");
  expect(cross?.update).not.toContain("entry-cost.ts update");
});

test("a gate with an update command tells the person to read the diff", () => {
  const advice = failureAdvice({ name: "x", argv: ["x"], update: "bunx oxfmt" }).join("\n");
  expect(advice).toContain("bunx oxfmt");
  expect(advice).toContain("Do not update blindly");
  expect(failureAdvice({ name: "y", argv: ["y"] })).toEqual([]);
});

test("timings list each step and a total", () => {
  expect(
    formatTimings([
      ["lint", 1500],
      ["build", 2500],
    ]),
  ).toEqual(["lint   1.5s", "build  2.5s", "total  4.0s"]);
});

test("a Bun that differs from .bun-version is refused before any gate runs", () => {
  const root = repoRoot();
  const message = pinnedBunRefusal("0.0.1", root);
  expect(message).toContain("0.0.1");
  expect(message).toContain("bun-v");
  expect(message).toContain('curl -fsSL https://bun.sh/install | bash -s "bun-v');
  const gates = [{ name: "never", argv: ["false"] }];
  expect(runPrCheck(gates, "0.0.1")).toBe(1);
});

test("the pinned Bun passes the refusal check", () => {
  const root = repoRoot();
  const pinned = readFileSync(join(root, ".bun-version"), "utf8").trim().replace(/^v/, "");
  expect(pinnedBunRefusal(pinned, root)).toBeUndefined();
  expect(runPrCheck([], pinned)).toBe(0);
});

afterEach(removeTempRepos);

function git(cwd: string, ...args: string[]): string {
  return spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
}

const workflow = readFileSync(join(repoRoot(), ".github/workflows/ci.yml"), "utf8");

const SAMPLE_DIFFS = [
  ["docs/rules.md"],
  ["site/content/docs/schema/views.mdx"],
  ["src/runtime/client.ts", "tests/client.test.ts"],
  ["src/dialects/pg/table.ts", "examples/snaplink/src/index.ts"],
  ["src/tooling/migrate/plan.ts"],
  ["scripts/pr-check.ts"],
] as const;

function names(
  paths: readonly string[],
  flags: { postgres?: boolean; full?: boolean; suite?: boolean } = {},
): string[] {
  return prCheckSteps(repoRoot(), {
    plan: ciPlan(paths),
    base: "HEAD",
    paths,
    postgres: flags.postgres ?? true,
    full: flags.full ?? false,
    suite: flags.suite ?? false,
  }).map((step) => step.name);
}

test("the local plan is the plan CI's filter job computes for the same commits", () => {
  for (const sample of SAMPLE_DIFFS) {
    const root = tempRepo({ "README.md": "base\n" });
    const base = git(root, "rev-parse", "HEAD");
    writeFiles(root, Object.fromEntries(sample.map((path) => [path, "change\n"])));
    // Uncommitted first: that is how pr:check can meet a diff.
    const local = ciPlan(localDiffPaths(root, base));
    git(root, "add", "-A");
    git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "change");
    expect(local).toEqual(ciPlan(diffPaths(root, base, git(root, "rev-parse", "HEAD"))));
  }
});

test("ci.yml plans with ci-paths, and every output it gates a job on is one ciPlan returns", () => {
  expect(workflow).toContain("bun ./scripts/ci-paths.ts --base");
  const keys = Object.keys(ciPlan([]));
  const outputs = [...workflow.matchAll(/steps\.plan\.outputs\.(\w+) \}\}/g)].map((m) => m[1]);
  expect(outputs).toEqual(keys);
});

test("every path-selected job has a local step under --full or is named as not run", () => {
  const gated = [...workflow.matchAll(/needs\.changes\.outputs\.(\w+) (?:==|!=) '/g)].map(
    (m) => m[1] as string,
  );
  expect([...new Set(gated)].sort()).toEqual(
    [
      "bench",
      "docscode",
      "docsloop",
      "examples",
      "floors",
      "lifecycle",
      "pack",
      "pgfiles",
      "pooler",
      "postgres",
      "site",
    ].sort(),
  );
  const paths = [
    "src/dialects/pg/table.ts",
    "src/runtime/client.ts",
    "src/adapters/pg/postgresjs.ts",
  ];
  const everything = names(paths, { full: true });
  for (const step of [
    "packed tarball",
    "docs code",
    "generated",
    "registry and snapshot tests",
    "changed tests",
    "site tests",
    "docs loop / 18",
    "lifecycle / 18",
    "examples / frameworks",
  ]) {
    expect(everything).toContain(step);
  }
  const run = { full: true, suite: false, packed: true, docker: true };
  expect(jobsNotRun(ciPlan(paths), run)).toEqual([
    "perf / bench",
    "suite / 18 (every shard, pooler / 18)",
    "floor / *",
  ]);
});

test("the default run leaves the broad steps to --full", () => {
  const paths = ["src/runtime/client.ts", "src/dialects/pg/table.ts"];
  const quick = names(paths);
  for (const step of ["docs code", "generated", "registry and snapshot tests", "site tests"]) {
    expect(quick).toContain(step);
  }
  for (const step of [
    "packed tarball",
    "changed tests",
    "docs loop / 18",
    "lifecycle / 18",
    "examples / frameworks",
  ]) {
    expect(quick).not.toContain(step);
  }
  const run = { full: false, suite: false, packed: false, docker: true };
  // Every job CI runs for this diff that the default does not.
  expect(jobsNotRun(ciPlan(paths), run)).toEqual([
    "test / changed (every file `bun test --changed` selects)",
    "package / tarball (packed tarball)",
    "perf / bench",
    "suite / 18 (every shard, pooler / 18)",
    "suite / 18 / docs (1/2, 2/2)",
    "lifecycle / 18",
    "suite / pooler / 18 (framework examples)",
  ]);
});

test("the default run takes the changed test files and handbook pages", () => {
  const paths = [
    "tests/call-kinds.test.ts",
    "tests/pull-pg.test.ts",
    "tests/error.test.ts",
    "tests/docs-examples-pg.test.ts",
    "tests/deleted-long-ago.test.ts",
  ];
  expect(changedTestFiles(repoRoot(), paths)).toEqual({
    plain: ["tests/call-kinds.test.ts"],
    postgres: ["tests/pull-pg.test.ts"],
  });
  const steps = names([...paths, "site/content/docs/schema/views.mdx"]);
  expect(steps).toContain("changed test files");
  expect(steps).toContain("changed Postgres tests");
  expect(steps).toContain("changed handbook pages");
  expect(names(["docs/rules.md"]).some((name) => name.startsWith("db:up"))).toBe(false);
  // Without a database a Postgres test file still runs its other tests.
  expect(names(["tests/pull-pg.test.ts"], { postgres: false })).toContain("changed test files");
  for (const file of SNAPSHOT_TESTS)
    expect(() => readFileSync(join(repoRoot(), file))).not.toThrow();
});

test("the packed tarball is installed only when files, bin, or the wrappers change", () => {
  const manifest = (extra: object): string =>
    JSON.stringify({ files: ["dist"], bin: { okm: "okm.js" }, ...extra });
  const root = tempRepo({ "package.json": manifest({}) });
  const base = git(root, "rev-parse", "HEAD");
  writeFiles(root, { "package.json": manifest({ version: "2.0.0" }) });
  expect(packagingChanged(root, base, ["package.json"])).toBe(false);
  writeFiles(root, { "package.json": manifest({ files: ["dist", "docs"] }) });
  expect(packagingChanged(root, base, ["package.json"])).toBe(true);
  expect(packagingChanged(root, base, ["scripts/write-bin-wrappers.ts"])).toBe(true);
  expect(packagingChanged(root, base, ["src/runtime/client.ts"])).toBe(false);
});

test("steps run cheapest first and Postgres comes last", () => {
  const order = names(["src/dialects/pg/table.ts"], { full: true });
  const at = (name: string): number => order.indexOf(name);
  expect(at("size")).toBeLessThan(at("generated"));
  expect(at("generated")).toBeLessThan(at("changed tests"));
  expect(at("changed tests")).toBeLessThan(at("site tests"));
  expect(at("site tests")).toBeLessThan(at("db:up 18"));
});

test("the suite runs only when asked, and no Docker drops every Postgres step", () => {
  const paths = ["src/runtime/client.ts"];
  expect(names(paths, { full: true })).not.toContain("suite / 18");
  expect(names(paths, { full: true, suite: true })).toContain("suite / 18");
  // The suite leaves the docs loop out, so the loop still runs beside it.
  expect(names(paths, { full: true, suite: true })).toContain("docs loop / 18");
  expect(names(paths, { full: true, postgres: false })).not.toContain("db:up 18");
  expect(postgresJobs(ciPlan(paths)).join("\n")).toContain("suite / 18");
});

test("job commands and env come from ci.yml", () => {
  const [lifecycle] = jobSteps(workflow, "lifecycle");
  expect(lifecycle?.run).toContain("tests/lifecycle/lifecycle-pg.test.ts");
  expect(lifecycle?.env.OKM_LIFECYCLE).toBe("1");
  expect(() => jobSteps(workflow, "no-such-job")).toThrow("no command");
  const loop = prCheckSteps(repoRoot(), {
    plan: ciPlan(["site/content/docs/schema/views.mdx"]),
    base: "HEAD",
    paths: ["site/content/docs/schema/views.mdx"],
    postgres: true,
    full: true,
    suite: false,
  }).find((step) => step.name === "docs loop / 18");
  // The shard and page list of the CI job are runner expressions, not values.
  expect(loop?.env?.OKM_DOCS_SHARD).toBeUndefined();
  expect(loop?.env?.OKM_DOCS_PAGE).toBe("schema/views.mdx");
});

test("the docs loop is limited to changed pages unless something it runs changed", () => {
  const root = repoRoot();
  const page = "site/content/docs/schema/views.mdx";
  expect(docsLoopPages(root, [page])).toEqual(["schema/views.mdx"]);
  expect(docsLoopPages(root, [page, "tests/closed-loop.ts"])).toBeUndefined();
  expect(docsLoopPages(root, [page, "site/lib/handbook-fences.ts"])).toBeUndefined();
  expect(docsLoopPages(root, [page, "src/contracts/error.ts"])).toBeUndefined();
});

test("--title is passed to pr-lint", () => {
  const steps = prCheckSteps(repoRoot(), {
    plan: ciPlan([]),
    base: "HEAD",
    paths: [],
    title: "nope",
    postgres: false,
    full: false,
    suite: false,
  });
  expect(steps[0]?.argv).toContain("nope");
});
