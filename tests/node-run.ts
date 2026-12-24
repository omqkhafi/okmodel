/**
 * Runs a test worker under Node. Node stops the process on an unhandled rejection; Bun reports it
 * and goes on, so only a Node child proves that a caught call leaves none.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";

/** What the child left behind. */
export type NodeRun = {
  readonly code: number;
  /** Lines of stdout. */
  readonly lines: readonly string[];
  readonly stderr: string;
};

/**
 * Bundles `tests/<worker>` for Node and runs it.
 *
 * @param worker - File name under `tests/`
 * @param env - Added to the child's environment
 * @returns Exit code and output
 */
export async function runNodeWorker(
  worker: string,
  env: Readonly<Record<string, string>> = {},
): Promise<NodeRun> {
  const out = await mkdtemp(join(tmpdir(), "okm-node-"));
  try {
    const built = await Bun.build({
      entrypoints: [join(repoRoot(), "tests", worker)],
      target: "node",
      outdir: out,
      naming: "worker.mjs",
    });
    if (!built.success) throw new Error(built.logs.map((log) => log.message).join("\n"));
    const child = Bun.spawn(["node", join(out, "worker.mjs")], {
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, lines: stdout.split("\n").filter((line) => line !== ""), stderr };
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}
