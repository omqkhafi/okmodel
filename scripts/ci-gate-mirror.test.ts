/**
 * Mirror helpers for a no-op CI event.
 */

import { expect, test } from "bun:test";

import {
  exitCodeForConclusion,
  gateConclusion,
  mirrorOnly,
  priorCompletedRun,
  selectMirrorSource,
} from "./ci-gate-mirror.js";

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

test("priorCompletedRun skips the current run, other workflows, and unfinished runs", () => {
  expect(
    priorCompletedRun(
      [
        { id: 3, name: "CI", status: "in_progress", conclusion: null },
        { id: 4, name: "Site", status: "completed", conclusion: "success" },
        { id: 2, name: "CI", status: "completed", conclusion: "success" },
        { id: 1, name: "CI", status: "completed", conclusion: "failure" },
      ],
      3,
    ),
  ).toEqual({ id: 2, name: "CI", status: "completed", conclusion: "success" });
  expect(
    priorCompletedRun([{ id: 9, name: "CI", status: "completed", conclusion: "success" }], 9),
  ).toBeUndefined();
  expect(
    priorCompletedRun(
      [
        { id: 5, name: "CI", status: "completed", conclusion: "cancelled" },
        { id: 2, name: "CI", status: "completed", conclusion: "success" },
      ],
      9,
    ),
  ).toEqual({ id: 2, name: "CI", status: "completed", conclusion: "success" });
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
