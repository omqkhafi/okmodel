/**
 * A lock timeout and any other step failure get different advice.
 */

import { expect, test } from "bun:test";

import { stepFailureFix } from "../src/tooling/migrate/runner.js";

test("a lock timeout names the command that should run again", () => {
  const error = Object.assign(new Error("canceling statement due to lock timeout"), {
    sqlstate: "55P03",
  });
  expect(stepFailureFix(error, "check").summary).toBe(
    "I could not get a lock in time and stopped at this step. Run okm migrate verify again when that lock is free. The step does not need a change, so running it again is safe.",
  );
  expect(stepFailureFix(error, "apply").summary).toBe(
    "I could not get a lock in time and stopped at this step. Run okm migrate apply again when that lock is free. Steps committed earlier are not repeated, so running it again is safe. A step that rolled back with its transaction runs again.",
  );
});

test("any other step failure still says to fix the step and run apply", () => {
  expect(stepFailureFix(new Error("syntax error"), "check").summary).toBe(
    "Fix the step and run apply again. Steps committed earlier are not repeated. A step that rolled back with its transaction runs again.",
  );
});
