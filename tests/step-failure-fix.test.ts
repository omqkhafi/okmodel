/**
 * A lock timeout and any other step failure get different advice.
 */

import { expect, test } from "bun:test";

import { lockFailure } from "../src/tooling/migrate/lock-wait.js";
import { missingRoleError, stepFailureFix } from "../src/tooling/migrate/runner.js";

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

const failed = (sqlstate: string, message = "refused"): Error =>
  Object.assign(new Error(message), { sqlstate });

const FAILURES: readonly (readonly [string, Error])[] = [
  ["a statement the server refused", new Error("syntax error")],
  ["a row that breaks a constraint", failed("23505")],
  ["a missing function", failed("42883")],
  ["a permission", failed("42501")],
];

for (const [title, error] of FAILURES) {
  test(`${title}: a push names okm push, and an apply keeps its wording`, () => {
    const pushed = stepFailureFix(error, "push").summary;
    const applied = stepFailureFix(error, "apply").summary;
    expect(pushed).toContain("run okm push again");
    expect(applied).toContain("run apply again");
    expect(pushed).toBe(applied.replace("run apply again", "run okm push again"));
  });
}

test("a push that meets a lock names okm push", () => {
  const error = failed("55P03", "canceling statement due to lock timeout");
  const pushed = stepFailureFix(error, "push").summary;
  expect(pushed).toContain("Run okm push again when that lock is free.");
  expect(pushed).not.toContain("apply");
});

test("a missing role names the command that ran the step", () => {
  const error = failed("42704", 'role "okm_app" does not exist');
  expect(missingRoleError(error, "push")?.fix.summary).toContain("Then run okm push again.");
  expect(missingRoleError(error)?.fix.summary).toContain("Then run apply again.");
});

test("an index a lock left INVALID names the command that ran the step", () => {
  const outcome = {
    attempts: 1,
    waitedMs: 10,
    blockedBy: [],
    left: '"d_s_idx"',
    earlier: false,
    ran: false,
  };
  const text = (command?: "push"): string =>
    lockFailure("0001_init", 1, new Error("lock"), outcome, "fix", command).message;
  expect(text("push")).toContain("The next okm push prints the statement that drops it.");
  expect(text("push")).not.toContain("migrate apply");
  expect(text()).toContain("The next okm migrate apply drops and rebuilds it.");
});
