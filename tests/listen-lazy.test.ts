/**
 * `armListen` does not load the listen chunk when the connect module is imported.
 */

import { expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";

test("importing okmodel, connecting, and running one query loads no listen chunk", async () => {
  const proc = Bun.spawn(["bun", "tests/listen-lazy.worker.ts"], {
    cwd: repoRoot(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect({ code, stderr, stdout: stdout.trim() }).toEqual({ code: 0, stderr: "", stdout: "[]" });
});
