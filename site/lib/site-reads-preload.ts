/**
 * Records what the site tests read from outside `site/` and fails the run when that differs from
 * `SITE_READS`, the paths CI starts them for. `bun run test` preloads this file first, so the
 * `node:fs` mock is in place before anything imports it. A read in a child process is not seen.
 */

import { afterAll, mock } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { siteReadProblems } from "../../scripts/site-reads";

const site = resolve(import.meta.dir, "..");
const root = resolve(site, "..");
const { existsSync, readdirSync } = fs;
const seen = new Set<string>();

function record(target: unknown): void {
  if (typeof target !== "string" && !(target instanceof URL)) return;
  const path = resolve(target instanceof URL ? fileURLToPath(target) : target);
  if (existsSync(path)) seen.add(path);
}

/** The module with each named function recording the path it is given. */
function recording<T extends object>(module: T, names: readonly string[]): T {
  const wrapped: Record<string, unknown> = { ...(module as Record<string, unknown>) };
  for (const name of names) {
    const read = wrapped[name] as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]) => {
      record(args[0]);
      return read(...args);
    };
  }
  return { ...wrapped, default: wrapped } as T;
}

const mockedFs = recording(fs, ["existsSync", "readFileSync", "readdirSync", "statSync"]);
const mockedPromises = recording(fsPromises, ["readFile", "readdir", "stat"]);
void mock.module("node:fs", () => mockedFs);
void mock.module("node:fs/promises", () => mockedPromises);

/** Every file `bun run test` names. With all of them loaded, an unread entry is stale. */
function testFiles(): readonly string[] {
  const lib = readdirSync(join(site, "lib"))
    .filter((name) => name.endsWith(".site-test.ts"))
    .map((name) => join(site, "lib", name));
  return [...lib, join(site, "scripts/content.site-test.ts")];
}

afterAll(() => {
  const loaded = Object.keys(require.cache);
  const reads = [...seen, ...loaded]
    .map((path) => relative(root, path).split(sep).join("/"))
    .filter(
      (path) =>
        path !== "" &&
        !path.startsWith("..") &&
        !path.startsWith("site/") &&
        path !== "site" &&
        !path.split("/").includes("node_modules"),
    );
  const problems = siteReadProblems(
    reads,
    testFiles().every((file) => loaded.includes(file)),
  );
  if (problems.length > 0) throw new Error(`\n${problems.join("\n")}`);
});
