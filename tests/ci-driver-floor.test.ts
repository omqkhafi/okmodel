/**
 * The floor job tests each driver at the version `package.json` declares as its floor.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { FLOOR_DRIVERS, FLOOR_ENTRIES } from "../scripts/ci-driver-floor.js";
import { TZ_FILES } from "../scripts/postgres-suite.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();
const peers = (
  JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    peerDependencies: Record<string, string>;
  }
).peerDependencies;
const workflow = readFileSync(join(root, ".github/workflows/postgres-suite.yml"), "utf8");

const entries = FLOOR_ENTRIES;

test("the workflow's default floors are every floor, which Before release runs", () => {
  const input = /floors:\n(?: {8}.*\n)*? {8}default: '(.*)'\n/.exec(workflow)?.[1];
  expect(JSON.parse(input ?? "null")).toEqual(FLOOR_ENTRIES);
  const release = readFileSync(join(root, ".github/workflows/after-merge.yml"), "utf8");
  expect(release).not.toContain("floors:");
});

test("one suite shard runs the time files in both zones", () => {
  expect(workflow).toContain("matrix.shard == 's2'");
  expect(workflow).toContain("run: bun ./scripts/postgres-suite.ts --zones");
});

test("each driver's exact entry in the floor job is the lowest version its peer range allows", () => {
  for (const [name, driver] of Object.entries(FLOOR_DRIVERS)) {
    const range = peers[driver.pkg];
    expect(range).toBeDefined();
    const floor = (range as string).replace(/^\^/, "");
    const exact = entries.filter((entry) => entry.driver === name && entry.version !== "latest");
    expect(exact.map((entry) => entry.version)).toEqual([floor]);
  }
});

test("every driver but PGlite also runs on the newest release", () => {
  for (const name of Object.keys(FLOOR_DRIVERS)) {
    const latest = entries.some((entry) => entry.driver === name && entry.version === "latest");
    expect(latest).toBe(name !== "pglite");
  }
});

test("the floor job runs on Postgres 18 and cannot pass without a server", () => {
  expect(workflow).toContain("contains(fromJSON(inputs.versions), '18')");
  const script = readFileSync(join(root, "scripts/ci-driver-floor.ts"), "utf8");
  expect(script).toContain('REQUIRE_DOCKER: "1"');
});

test("every file the floor job names exists", () => {
  const files = [
    ...TZ_FILES,
    ...Object.values(FLOOR_DRIVERS).flatMap((driver) => [...driver.shared, ...driver.own]),
  ];
  for (const file of files) expect(() => readFileSync(join(root, file))).not.toThrow();
});
