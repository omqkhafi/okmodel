/**
 * The waiting pool `connect()` returns for a URL with a query string or an `ssl` object.
 *
 * It carries only the methods the real pool has, so `pool.describe !== undefined` means a describe works.
 */

import { expect, test } from "bun:test";

import type { DescribeResult, DriverCapabilities, DriverPool } from "../src/contracts/driver.js";
import { deferPool } from "../src/runtime/connect-options.js";

const capabilities: DriverCapabilities = {
  transactions: "interactive",
  stream: true,
  listen: true,
  cancel: true,
};

const opened = { capabilities } as unknown as DriverPool;

test("a node-postgres or Bun.sql waiting pool has no describe, which those pools do not have", () => {
  expect("describe" in deferPool(Promise.resolve(opened), capabilities, 2)).toBe(false);
  expect("describe" in deferPool(Promise.resolve(opened), capabilities, 4)).toBe(false);
});

test("a postgres.js waiting pool forwards describe to the pool it opens", async () => {
  const described: DescribeResult = { columns: [], parameterCount: 0, parameters: [], fields: [] };
  const real = {
    capabilities,
    describe: () => Promise.resolve(described),
  } as unknown as DriverPool;
  const pool = deferPool(Promise.resolve(real), capabilities, 1);
  expect(await pool.describe!("select 1")).toBe(described);
});
