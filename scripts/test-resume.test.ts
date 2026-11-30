/**
 * test-resume: the strategy, run with real `bun test` in a temporary git repository.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { removeTempRepos, tempDir, tempRepo, writeFiles } from "./temp-repo.js";
import { resume, splitArgs, statePath, type ResumeState } from "./test-resume.js";
import { parseConsoleFailures, parseJunit } from "./test-state.js";

const PASS = `import { test } from "bun:test";\ntest("ok", () => {});\n`;
const FAIL = `import { expect, test } from "bun:test";\ntest("no", () => expect(1).toBe(2));\n`;
const BROKEN_IMPORT = `import "./does-not-exist.js";\n`;

afterEach(removeTempRepos);

const env = { ...process.env, CI: "" };

async function go(root: string, ...args: string[]) {
  const lines: string[] = [];
  const result = await resume({ root, args, env, quiet: true, log: (line) => lines.push(line) });
  return { ...result, lines };
}

function stateOf(root: string, ...args: string[]): ResumeState {
  return JSON.parse(readFileSync(statePath(root, args), "utf8")) as ResumeState;
}

describe("test-resume", () => {
  test("a failed file runs first, alone, and a pass then runs what changed", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS, "tests/b.test.ts": FAIL });
    const first = await go(root);
    expect(first.phases.map((phase) => phase.label)).toEqual(["full"]);
    expect(first.code).not.toBe(0);
    expect(stateOf(root).failed).toEqual(["tests/b.test.ts"]);

    writeFiles(root, { "tests/b.test.ts": PASS });
    const second = await go(root);
    expect(second.phases[0]?.label).toBe("failed first");
    expect(second.phases[0]?.args).toContain("--bail");
    expect(second.phases[0]?.run.ran).toEqual(["tests/b.test.ts"]);
    expect(second.code).toBe(0);
    expect(stateOf(root).failed).toEqual([]);
  }, 60_000);

  test("--bail stops at the first failing file and keeps the others recorded", async () => {
    const root = tempRepo({
      "tests/x.test.ts": FAIL,
      "tests/y.test.ts": FAIL,
      "tests/z.test.ts": PASS,
    });
    await go(root);
    expect([...(stateOf(root).failed as string[])].sort()).toEqual([
      "tests/x.test.ts",
      "tests/y.test.ts",
    ]);
    const again = await go(root);
    expect(again.phases).toHaveLength(1);
    expect(again.phases[0]?.run.ran).toHaveLength(1);
    expect(again.code).not.toBe(0);
    expect([...(stateOf(root).failed as string[])].sort()).toEqual([
      "tests/x.test.ts",
      "tests/y.test.ts",
    ]);
  }, 60_000);

  test("after a full green run only the changed test file runs, and a resume pass records nothing", async () => {
    const root = tempRepo({
      "tests/a.test.ts": `import { x } from "./lib.ts";\n${PASS}void x;\n`,
      "tests/lib.ts": "export const x = 1;\n",
      "tests/b.test.ts": PASS,
    });
    const full = await go(root);
    expect(full.recordedGreen).toBe(true);
    const green = stateOf(root).green;
    expect(green).toMatch(/^[0-9a-f]{40,}$/);

    writeFiles(root, { "tests/lib.ts": "export const x = 2;\n" });
    const resumed = await go(root);
    expect(resumed.phases.map((phase) => phase.label)).toEqual(["changed since green"]);
    expect(resumed.phases[0]?.run.ran).toEqual(["tests/a.test.ts"]);
    expect(resumed.recordedGreen).toBe(false);
    expect(
      resumed.lines.some((line) => line.startsWith("resume pass: 1 files, not a full pass")),
    ).toBe(true);
    expect(stateOf(root).green).toBe(green);
  }, 60_000);

  test("an untracked new test file is included", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS });
    await go(root);
    writeFiles(root, { "tests/new.test.ts": PASS });
    const resumed = await go(root);
    expect(resumed.phases[0]?.run.ran).toEqual(["tests/new.test.ts"]);
  }, 60_000);

  test("an untracked file counts as changed on every run until it is added", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS });
    writeFiles(root, { "tests/loose.test.ts": PASS });
    await go(root);
    const again = await go(root);
    expect(again.phases[0]?.run.ran).toEqual(["tests/loose.test.ts"]);
    expect(again.lines.some((line) => line.includes("untracked"))).toBe(true);
    expect(spawnSync("git", ["add", "tests/loose.test.ts"], { cwd: root }).status).toBe(0);
    const added = await go(root);
    expect(added.phases[0]?.run.ran).toEqual([]);
    expect(added.code).toBe(0);
  }, 60_000);

  test("--all ignores the state and runs everything", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS, "tests/b.test.ts": PASS });
    await go(root);
    const all = await go(root, "--all");
    expect(all.phases.map((phase) => phase.label)).toEqual(["full"]);
    expect([...(all.phases[0]?.run.ran ?? [])].sort()).toEqual([
      "tests/a.test.ts",
      "tests/b.test.ts",
    ]);
    expect(all.recordedGreen).toBe(true);
  }, 60_000);

  test("a failing --all keeps the earlier green tree", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS });
    await go(root);
    const green = stateOf(root).green;
    writeFiles(root, { "tests/a.test.ts": FAIL });
    const all = await go(root, "--all");
    expect(all.code).not.toBe(0);
    expect(stateOf(root)).toMatchObject({ failed: ["tests/a.test.ts"], green });
  }, 60_000);

  test("a file that does not load counts as failed", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS, "tests/c.test.ts": BROKEN_IMPORT });
    await go(root);
    expect(stateOf(root).failed).toEqual(["tests/c.test.ts"]);
  }, 60_000);

  test("a corrupt state file is ignored with one line", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS });
    mkdirSync(join(root, ".cache", "test-resume"), { recursive: true });
    writeFileSync(statePath(root, []), "{not json");
    const run = await go(root);
    expect(run.lines.filter((line) => line.includes("corrupt"))).toHaveLength(1);
    expect(run.phases.map((phase) => phase.label)).toEqual(["full"]);
    expect(run.code).toBe(0);
  }, 60_000);

  test("a recorded green tree that git no longer has falls back to a full run", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS });
    await go(root);
    const path = statePath(root, []);
    const state = stateOf(root);
    writeFileSync(path, JSON.stringify({ ...state, green: "0".repeat(40) }));
    const run = await go(root);
    expect(run.phases.map((phase) => phase.label)).toEqual(["full"]);
    expect(run.lines.some((line) => line.includes("gone from git"))).toBe(true);
  }, 60_000);

  test("no git repository is a full run with one line", async () => {
    const root = tempDir({ "tests/a.test.ts": PASS });
    const run = await go(root);
    expect(run.code).toBe(0);
    expect(run.lines.filter((line) => line.startsWith("git is not usable"))).toHaveLength(1);
    expect(existsSync(join(root, ".cache"))).toBe(false);
  }, 60_000);

  test("CI set runs everything and writes nothing", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS });
    const lines: string[] = [];
    const run = await resume({
      root,
      args: [],
      env: { ...process.env, CI: "true" },
      quiet: true,
      log: (line) => lines.push(line),
    });
    expect(run.code).toBe(0);
    expect(lines).toEqual(["CI is set: full run, nothing read or written"]);
    expect(existsSync(join(root, ".cache"))).toBe(false);
  }, 60_000);

  test("arguments that pick a subset run as given and record nothing", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS });
    const run = await go(root, "-t", "ok");
    expect(run.phases.map((phase) => phase.label)).toEqual(["passthrough"]);
    expect(existsSync(join(root, ".cache"))).toBe(false);
  }, 60_000);

  test("a different set of arguments has its own state", async () => {
    const root = tempRepo({ "tests/a.test.ts": PASS, "tests/b.test.ts": FAIL });
    await go(root, "tests/a.test.ts");
    expect(existsSync(statePath(root, ["tests/a.test.ts"]))).toBe(true);
    expect(existsSync(statePath(root, []))).toBe(false);
  }, 60_000);
});

describe("splitArgs", () => {
  test("a flag with a separate value keeps its value out of the filters", () => {
    expect(splitArgs(["--timeout", "9000", "tests/a.test.ts", "--bail=2", "-t", "x"])).toEqual({
      flags: ["--timeout", "9000", "--bail=2", "-t", "x"],
      filters: ["tests/a.test.ts"],
    });
  });
});

describe("junit and console", () => {
  test("only file suites count, and a suite with a failure is failed", () => {
    const xml = `<testsuites><testsuite name="a &amp; b.test.ts" file="a &amp; b.test.ts" failures="1">
      <testsuite name="inner" file="a &amp; b.test.ts" line="2" failures="0"></testsuite></testsuite>
      <testsuite name="c.test.ts" file="c.test.ts" failures="0"></testsuite></testsuites>`;
    expect(parseJunit(xml)).toEqual({
      ran: ["a & b.test.ts", "c.test.ts"],
      failed: ["a & b.test.ts"],
    });
  });

  test("a GitHub Actions group header names the file without its prefix", () => {
    const output =
      "::group::tests/d.test.ts\n\n# Unhandled error between tests\nerror: boom\n::endgroup::\n";
    expect(parseConsoleFailures(output)).toEqual(["tests/d.test.ts"]);
  });

  test("an unhandled error under a file header names that file", () => {
    const output =
      "tests/ok.test.ts:\n(pass) a\n\ntests/d.test.ts:\n\n# Unhandled error between tests\nerror: boom\n";
    expect(parseConsoleFailures(output)).toEqual(["tests/d.test.ts"]);
  });
});
