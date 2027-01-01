/**
 * The gate of an `edited` event, which runs no tests.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { editVerdict, failedJobs } from "./ci-gate-mirror.js";
import { repoRoot } from "./root.js";

const job = (name: string, conclusion: string | null) => ({ name, conclusion });
const run = (id: number, status = "completed", conclusion: string | null = "failure") => ({
  id,
  name: "CI",
  status,
  conclusion,
});

/** A full run whose title lint failed, so its gate did. */
const titleOnly = [
  job("static", "success"),
  job("test / changed (1/3)", "success"),
  job("lint / pull request", "failure"),
  job("suite", "skipped"),
  job("perf / bench", "failure"),
  job("gate / check", "failure"),
];
const redTest = titleOnly.map((item) =>
  item.name === "test / changed (1/3)" ? job(item.name, "failure") : item,
);
/** An edit run: the title lint and the gate. */
const editRun = [job("static", "skipped"), job("lint / pull request", "success")];

test("a title fixed after a title-only failure passes", () => {
  const jobsOf = (id: number) => (id === 1 ? titleOnly : editRun);
  expect(editVerdict("success", [run(2, "in_progress", null), run(1)], 2, jobsOf)).toEqual({
    code: 0,
    line: "run 1 passed",
  });
});

test("a title edited while a test is red stays red", () => {
  const jobsOf = (id: number) => (id === 1 ? redTest : editRun);
  // An earlier green title edit is not a full run and is passed over.
  const runs = [run(3, "in_progress", null), run(2, "completed", "success"), run(1)];
  expect(editVerdict("success", runs, 3, jobsOf)).toEqual({
    code: 1,
    line: "run 1 failed: test / changed (1/3)",
  });
});

test("a title edit whose own lint fails is red whatever the full run did", () => {
  for (const result of ["failure", "cancelled", "skipped"]) {
    expect(editVerdict(result, [run(1)], 2, () => titleOnly)).toMatchObject({ code: 1 });
  }
});

test("a title edit during the first run waits and does not cancel it", () => {
  const going = [job("static", null), job("test / changed (1/3)", "success")];
  const jobsOf = (id: number) => (id === 1 ? going : []);
  expect(editVerdict("success", [run(1, "in_progress", null)], 2, jobsOf)).toBe("pending");
  const workflow = readFileSync(join(repoRoot(), ".github/workflows/ci.yml"), "utf8");
  expect(workflow).toContain(
    "${{ github.event.action != 'edited' && (github.event.action != 'labeled' || github.event.label.name == 'ci: full') }}",
  );
});

test("an edit queued behind this run is not waited for", () => {
  const jobsOf = (id: number) => (id === 1 ? titleOnly : []);
  expect(editVerdict("success", [run(3, "pending", null), run(1)], 2, jobsOf)).toMatchObject({
    code: 0,
  });
  // With no full run yet, the queued run may be the one.
  expect(editVerdict("success", [run(3, "queued", null)], 2, () => [])).toBe("pending");
  expect(editVerdict("success", [], 2, () => [])).toEqual({
    code: 1,
    line: "no full CI run for this commit",
  });
});

test("a cancelled full run is not passed over for an older green one", () => {
  const cancelled = [job("static", "cancelled")];
  const jobsOf = (id: number) => (id === 3 ? cancelled : titleOnly);
  expect(
    editVerdict("success", [run(3, "completed", "cancelled"), run(1)], 4, jobsOf),
  ).toMatchObject({ code: 1 });
  expect(failedJobs(cancelled)).toEqual(["static"]);
});

test("a title edit followed by a body edit still lints the title", () => {
  // The body edit replaced the waiting title run. Its own lint reads the new title, which fails.
  const green = [job("static", "success"), job("lint / pull request", "success")];
  expect(editVerdict("failure", [run(1, "completed", "success")], 2, () => green)).toEqual({
    code: 1,
    line: "lint / pull request was failure",
  });
  const workflow = readFileSync(join(repoRoot(), ".github/workflows/ci.yml"), "utf8");
  const jobs = (Bun.YAML.parse(workflow) as { jobs: Record<string, { if?: string }> }).jobs;
  expect(jobs.pull?.if).toBeUndefined();
  expect(workflow).toContain("TITLE_RESULT: ${{ needs.pull.result }}");
  expect(editVerdict("", [run(1)], 2, () => green)).toMatchObject({ code: 1 });
});

/** The concurrency group of one event, from the expression in `ci.yml`. */
function groupOf(action: string, label: string | undefined, runId: number): string {
  const workflow = readFileSync(join(repoRoot(), ".github/workflows/ci.yml"), "utf8");
  const { group } = (Bun.YAML.parse(workflow) as { concurrency: { group: string } }).concurrency;
  const github = {
    event: {
      action,
      label: label === undefined ? undefined : { name: label },
      pull_request: { number: 7 },
    },
    run_id: runId,
  };
  const format = (text: string, value: unknown) => text.replace("{0}", String(value));
  // These operators mean the same in an Actions expression and in JavaScript.
  return group.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) =>
    // oxlint-disable-next-line typescript/no-implied-eval -- the text is this repository's workflow
    String(new Function("github", "format", `return (${expression});`)(github, format)),
  );
}

test("only a plain label has a concurrency group of its own", () => {
  expect(groupOf("labeled", "type: ci", 11)).toBe("ci-7-label-11");
  expect(groupOf("labeled", "area: repo", 12)).toBe("ci-7-label-12");
  expect(groupOf("labeled", "ci: full", 11)).toBe("ci-7");
  // A push and an edit.
  expect(groupOf("synchronize", undefined, 11)).toBe("ci-7");
  expect(groupOf("edited", undefined, 11)).toBe("ci-7");
});

test("two label runs of one commit both end with the full run's result", () => {
  // As GitHub lists a label run: every job of the plan is skipped from the start.
  const labelRun = [job("static", "skipped"), job("lint / pull request", null)];
  const runs = [run(3, "in_progress", null), run(2, "in_progress", null), run(1)];
  for (const [full, code] of [
    [titleOnly, 0],
    [redTest, 1],
  ] as const) {
    const jobsOf = (id: number) => (id === 1 ? full : labelRun);
    for (const current of [2, 3]) {
      expect(editVerdict("success", runs, current, jobsOf)).toMatchObject({ code });
    }
  }
  // Both wait for a full run that is still going.
  const going = (id: number) => (id === 1 ? [job("static", null)] : labelRun);
  const unfinished = [...runs.slice(0, 2), run(1, "in_progress", null)];
  for (const current of [2, 3]) {
    expect(editVerdict("success", unfinished, current, going)).toBe("pending");
  }
});

test("two label runs with no full run do not wait for each other", () => {
  const labelRun = [job("static", "skipped"), job("lint / pull request", null)];
  const runs = [run(3, "in_progress", null), run(2, "in_progress", null)];
  for (const current of [2, 3]) {
    expect(editVerdict("success", runs, current, () => labelRun)).toEqual({
      code: 1,
      line: "no full CI run for this commit",
    });
  }
});

test("a body edit after a red test stays red", () => {
  const jobsOf = (id: number) =>
    id === 1 ? redTest : [...editRun, job("gate / check", "success")];
  expect(editVerdict("success", [run(2, "completed", "success"), run(1)], 3, jobsOf)).toEqual({
    code: 1,
    line: "run 1 failed: test / changed (1/3)",
  });
});
