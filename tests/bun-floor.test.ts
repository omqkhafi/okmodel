/**
 * The Bun floor is one number in three places, and the Bun adapter refuses below it.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { assertBunFloor, BUN_FLOOR } from "../src/adapters/pg/bun-floor.js";
import { OkmError } from "../src/contracts/error.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();

test("engines.bun, .bun-version, and the adapter floor are the same version", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    engines: { bun: string };
  };
  const pinned = readFileSync(join(root, ".bun-version"), "utf8").trim();
  expect(manifest.engines.bun).toBe(`>=${BUN_FLOOR}`);
  expect(pinned).toBe(BUN_FLOOR);
});

test("a Bun below the floor is refused with OKM1947 and names the version found", () => {
  for (const found of ["1.4.3", "1.3.12", "1.0.0", "0.9.9", "not-a-version"]) {
    let failure: unknown;
    try {
      assertBunFloor(found);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(OkmError);
    expect((failure as OkmError).code).toBe("OKM1947");
    expect((failure as OkmError).message).toContain(found);
  }
});

test("the floor and every newer version pass", () => {
  for (const found of [BUN_FLOOR, "1.4.5", "1.10.0", "2.0.0", "1.4.4-canary.1"]) {
    expect(() => assertBunFloor(found)).not.toThrow();
  }
});

test("the running Bun is at or above the floor", () => {
  expect(() => assertBunFloor(Bun.version)).not.toThrow();
});
