/**
 * The probe that decides whether the `standard_conforming_strings = off` cases run.
 */

import { expect, test } from "bun:test";

import { probeStringsOff } from "../packages/harness/src/strings-off.js";

/** A driver that records statements and throws `error` on the first `set`. */
function fakeDriver(error?: Error): {
  readonly sent: string[];
  readonly run: (sql: string) => Promise<unknown>;
} {
  const sent: string[] = [];
  return {
    sent,
    run: (sql) => {
      sent.push(sql);
      if (error !== undefined && sql.startsWith("set ")) return Promise.reject(error);
      return Promise.resolve([]);
    },
  };
}

function serverError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

test("a server that takes the setting is supported, and the setting is put back", async () => {
  const driver = fakeDriver();
  expect(await probeStringsOff(driver.run)).toBe("supported");
  expect(driver.sent).toEqual([
    "set standard_conforming_strings = off",
    "reset standard_conforming_strings",
  ]);
});

test("the Postgres 19 refusal is not supported", async () => {
  const driver = fakeDriver(serverError("0A000", "non-standard string literals are not supported"));
  expect(await probeStringsOff(driver.run)).toBe("not supported");
  expect(driver.sent).toEqual(["set standard_conforming_strings = off"]);
});

test("any other error is thrown, not read as a skip", async () => {
  const denied = serverError("42501", "permission denied to set parameter");
  await expect(probeStringsOff(fakeDriver(denied).run)).rejects.toBe(denied);
  const sameCode = serverError(
    "0A000",
    "cannot set parameter inside a security-restricted operation",
  );
  await expect(probeStringsOff(fakeDriver(sameCode).run)).rejects.toBe(sameCode);
  const noCode = new Error("non-standard string literals are not supported");
  await expect(probeStringsOff(fakeDriver(noCode).run)).rejects.toBe(noCode);
});
