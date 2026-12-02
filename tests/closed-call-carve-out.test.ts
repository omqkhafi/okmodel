/**
 * The two cases that call a pool after `close()`.
 *
 * Neon answers that call with OKM1120 (kind `invalid`, not retryable) by
 * design, and the shared suites expect a `DriverError` of kind `unavailable`.
 * A driver that says so with `closeIsInvalid` has both cases recorded as
 * unsupported, with the reason as the capability. No database is needed: the
 * registrar only records.
 */

import { expect, test } from "bun:test";

import { registerDriverSuite, type SuiteTest } from "../packages/harness/src/driver-suite.js";
import { registerErrorMappingSuite } from "../packages/harness/src/error-suite.js";
import type { DriverCapabilities, DriverPool } from "../src/contracts/driver.js";

const REASON = "a call after close() is OKM1120 by design";
const WIRE = "close rejects a later execute";
const ERROR = "maps a connection failure";

const capabilities: DriverCapabilities = {
  transactions: "interactive",
  stream: false,
  listen: false,
  cancel: false,
};

type Recorded = {
  readonly run: string[];
  readonly unsupported: Map<string, string>;
};

function recorder(): { readonly test: SuiteTest; readonly seen: Recorded } {
  const seen: Recorded = { run: [], unsupported: new Map() };
  const register: SuiteTest = (name) => {
    seen.run.push(name);
  };
  register.skip = (name) => {
    seen.run.push(`skip ${name}`);
  };
  register.unsupported = (name, capability) => {
    seen.unsupported.set(name, capability);
  };
  return { test: register, seen };
}

function neverOpen(): DriverPool {
  throw new Error("the recorder does not run a case");
}

function register(extra: { readonly closeIsInvalid?: true }): Recorded {
  const wire = recorder();
  const errors = recorder();
  registerDriverSuite({
    name: "neon",
    open: neverOpen,
    openLimited: neverOpen,
    openOther: neverOpen,
    size: 4,
    capabilities,
    ...extra,
    test: wire.test,
  });
  registerErrorMappingSuite({
    name: "neon",
    open: neverOpen,
    capabilities,
    ...extra,
    test: errors.test,
  });
  return {
    run: [...wire.seen.run, ...errors.seen.run],
    unsupported: new Map([...wire.seen.unsupported, ...errors.seen.unsupported]),
  };
}

test("both close cases run by default", () => {
  const seen = register({});
  expect(seen.run).toContain(`neon ${WIRE}`);
  expect(seen.run).toContain(`neon ${ERROR}`);
  expect(seen.unsupported.has(`neon ${WIRE}`)).toBe(false);
  expect(seen.unsupported.has(`neon ${ERROR}`)).toBe(false);
});

test("closeIsInvalid records both close cases as unsupported with the reason", () => {
  const seen = register({ closeIsInvalid: true });
  expect(seen.unsupported.get(`neon ${WIRE}`)).toBe(REASON);
  expect(seen.unsupported.get(`neon ${ERROR}`)).toBe(REASON);
  expect(seen.run).not.toContain(`neon ${WIRE}`);
  expect(seen.run).not.toContain(`neon ${ERROR}`);
});

test("closeIsInvalid leaves every other case alone", () => {
  const plain = register({});
  const carved = register({ closeIsInvalid: true });
  const others = (seen: Recorded): string[] =>
    seen.run.filter((name) => !name.endsWith(WIRE) && !name.endsWith(ERROR));
  expect(others(carved)).toEqual(others(plain));
  const unsupported = (seen: Recorded): string[] =>
    [...seen.unsupported.keys()]
      .filter((name) => !name.endsWith(WIRE) && !name.endsWith(ERROR))
      .sort();
  expect(unsupported(carved)).toEqual(unsupported(plain));
});
