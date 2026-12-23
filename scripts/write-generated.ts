/**
 * Writes a generated file that other processes may be reading.
 *
 * Parallel test files each run the docs generator. A reader sees the old bytes or the new ones,
 * never an empty or partly written file, and an unchanged file is not touched.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * @param root - Repository root. The staging file is under its `.cache`, on the same file system
 * @param path - File to write
 * @param text - Its whole content
 */
export function writeGenerated(root: string, path: string, text: string): void {
  try {
    if (readFileSync(path, "utf8") === text) return;
  } catch {
    // Not written yet.
  }
  const staging = join(root, ".cache/generated");
  mkdirSync(staging, { recursive: true });
  const next = join(staging, `${String(process.pid)}-${basename(path)}`);
  writeFileSync(next, text);
  renameSync(next, path);
}
