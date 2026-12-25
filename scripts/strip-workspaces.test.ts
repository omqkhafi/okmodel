/**
 * A pack that stops before `postpack` leaves the stripped manifest and its backup. The next pack
 * must still end with the original.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { restoreWorkspaces, stripWorkspaces } from "./strip-workspaces.js";

test("strip, strip, restore returns the original bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-strip-"));
  try {
    const manifest = join(dir, "package.json");
    const original = '{\n  "workspaces": ["packages/*"],\n  "sideEffects": false\n}\n';
    writeFileSync(manifest, original);
    stripWorkspaces(dir);
    stripWorkspaces(dir);
    restoreWorkspaces(dir);
    expect(readFileSync(manifest, "utf8")).toBe(original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
