/**
 * The gate of an `edited` event, which runs no tests.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  exitCodeForConclusion,
  gateConclusion,
  mirrorOnly,
  selectMirrorSource,
  editVerdict,
  failedJobs,
} from "./ci-gate-mirror.js";
import { repoRoot } from "./root.js";

test("exitCodeForConclusion is 0 only for success", () => {
  expect(exitCodeForConclusion("success")).toBe(0);
  expect(exitCodeForConclusion("failure")).toBe(1);
  expect(exitCodeForConclusion("cancelled")).toBe(1);
  expect(exitCodeForConclusion(undefined)).toBe(1);
});

test("gateConclusion reads gate / check only", () => {
  expect(
    gateConclusion([
      { name: "lint / static", conclusion: "success" },
      { name: "gate / check", conclusion: "failure" },
    ]),
  ).toBe("failure");
  expect(gateConclusion([{ name: "lint / static", conclusion: "success" }])).toBeUndefined();
});

test("selectMirrorSource skips a body-edit mirror and waits for a running CI", () => {
  const runs = [
    { id: 8, name: "CI", status: "completed", conclusion: "failure" },
    { id: 2, name: "CI", status: "completed", conclusion: "success" },
  ];
  const jobs = (id: number) =>
    id === 8
      ? [
          { name: "gate / check", conclusion: "failure" },
          { name: "lint / static", conclusion: "skipped" },
        ]
      : [
          { name: "gate / check", conclusion: "success" },
          { name: "lint / static", conclusion: "success" },
        ];
  expect(mirrorOnly(jobs(8))).toBe(true);
  expect(mirrorOnly(jobs(2))).toBe(false);
  expect(selectMirrorSource(runs, 9, jobs)).toEqual({ runId: 2, conclusion: "success" });
  expect(
    selectMirrorSource(
      [{ id: 3, name: "CI", status: "in_progress", conclusion: null }],
      9,
      () => [],
    ),
  ).toBe("pending");
  expect(
    selectMirrorSource(
      [
        { id: 4, name: "CI", status: "completed", conclusion: "failure" },
        { id: 2, name: "CI", status: "completed", conclusion: "failure" },
      ],
      9,
      (id) =>
        id === 4
          ? [
              { name: "gate / check", conclusion: "failure" },
              { name: "suite", conclusion: "skipped" },
            ]
          : [
              { name: "gate / check", conclusion: "failure" },
              { name: "suite", conclusion: "failure" },
            ],
    ),
  ).toEqual({ runId: 2, conclusion: "failure" });
});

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
  expect(workflow).toContain("cancel-in-progress: ${{ github.event.action != 'edited' }}");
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

test("a body edit repeats the last gate, a title edit's included", () => {
  const jobsOf = (id: number) =>
    id === 1 ? titleOnly : [...editRun, job("gate / check", "success")];
  expect(editVerdict("", [run(2, "completed", "success"), run(1)], 3, jobsOf)).toEqual({
    code: 0,
    line: "run 2 gate / check was success",
  });
  expect(editVerdict("", [run(1)], 3, jobsOf)).toMatchObject({ code: 1 });
});
