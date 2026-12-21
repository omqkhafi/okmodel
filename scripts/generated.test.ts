import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { changedPaths, checkGenerated, dirtyState } from "./generated.js";
import { removeTempRepos, tempRepo } from "./temp-repo.js";

afterEach(removeTempRepos);

const writer = (name: string, text: string): readonly string[] => [
  "-e",
  `await Bun.write(${JSON.stringify(name)}, ${JSON.stringify(text)})`,
];

test("a writer that changes nothing passes", () => {
  const root = tempRepo({ "out.json": "same\n" });
  expect(checkGenerated(root, [writer("out.json", "same\n")])).toBe(0);
});

test("a stale file, a new file, and an already modified file that is rewritten all fail", () => {
  const root = tempRepo({ "out.json": "old\n" });
  expect(checkGenerated(root, [writer("out.json", "new\n")])).toBe(1);
  expect(checkGenerated(root, [writer("extra.json", "x\n")])).toBe(1);
  writeFileSync(join(root, "out.json"), "edited\n");
  const before = dirtyState(root);
  writeFileSync(join(root, "out.json"), "rewritten\n");
  expect(changedPaths(before, dirtyState(root))).toEqual(["out.json"]);
});

test("a writer that exits non-zero fails", () => {
  const root = tempRepo({});
  expect(checkGenerated(root, [["-e", "process.exit(1)"]])).toBe(1);
});
