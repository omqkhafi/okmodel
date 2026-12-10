/**
 * `defineConfig` is a closed set: a key or a value it does not take fails the command with
 * OKM1120 instead of leaving the setting out (decision:connect-closes-its-keys-per-driver).
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { checkConfig } from "../src/tooling/migrate/config-check.js";

function refusal(config: Record<string, unknown>): OkmError {
  try {
    checkConfig(config);
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("the config was accepted");
}

test("a valid config passes", () => {
  expect(() =>
    checkConfig({
      schema: "./schema.ts",
      database: "postgres://okm:okm@127.0.0.1:1/okm",
      targets: { prod: { url: "postgres://x", protected: true }, dev: "postgres://y" },
      timeouts: { lock: 5, statement: 30 },
      backfill: { batchSize: 100 },
      raw: { include: ["sql/*.sql"] },
      external: ["a"],
      allowPooler: false,
      fleet: { parallel: 2 },
    }),
  ).not.toThrow();
});

test("a top-level typo names the key and the nearest one", () => {
  const error = refusal({ databse: "postgres://x" });
  expect(error.code).toBe("OKM1120");
  expect(error.message).toContain("databse");
  expect(error.fix.summary).toContain("database");
});

test("a nested key outside its set is refused", () => {
  for (const config of [
    { timeouts: { lok: 1 } },
    { backfill: { batch: 1 } },
    { raw: { includes: [] } },
    { fleet: { nope: 1 } },
    { targets: { prod: { url: "x", protect: true } } },
    { database: { url: "x", nope: 1 } },
  ]) {
    expect(refusal(config).code).toBe("OKM1120");
  }
});

test("a value of the wrong kind is refused", () => {
  for (const config of [
    { schema: 5 },
    { allowPooler: "yes" },
    { timeouts: { lock: true } },
    { timeouts: [] },
    { raw: { include: "sql/*.sql" } },
    { external: "a" },
    { targets: { prod: 5 } },
    { targets: { prod: { url: "postgres://x", protected: "yes" } } },
  ]) {
    expect(refusal(config).code).toBe("OKM1120");
  }
  const protectedValue = refusal({
    targets: { prod: { url: "postgres://x", protected: "yes" } },
  });
  expect(protectedValue.message).toContain("protected");
  expect(protectedValue.fix.summary).toContain("true or false");
});
