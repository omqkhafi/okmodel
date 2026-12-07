/**
 * Runs the packed tarball through the commands a pull request would otherwise not run on it.
 *
 * `bun pm pack` writes the tarball from `dist`. The checks are the Windows checklist
 * (`scripts/windows-audit.ts`) steps that need no Windows and no Postgres server: the install with
 * the three optional drivers, `okm --version`, `okm generate init`, the recorded `source`,
 * `okm dev`, and `okm driver test pglite`. A bundle that cannot compile a catalog
 * (#810: "Catalog compiler is not in this bundle.") fails the driver step with each failed case
 * listed. Every step runs, so one failure does not hide the next. Run `bun run build` first.
 *
 *   bun ./scripts/packed-check.ts
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { repoRoot } from "./root.js";

/** One audit subcommand and the arguments after the smoke directory. */
type Step = {
  readonly name: string;
  readonly command: string;
  /** Appended after the smoke directory. */
  readonly extra: (scratch: string) => readonly string[];
};

/** Steps in run order. `install` has to come first: the others read the install. */
const STEPS: readonly Step[] = [
  { name: "install", command: "install", extra: () => [] },
  { name: "okm --version", command: "versions", extra: () => [] },
  { name: "okm generate init", command: "init", extra: () => [] },
  { name: "recorded source", command: "sources", extra: () => [] },
  { name: "okm dev", command: "dev", extra: () => [] },
  {
    name: "okm driver test pglite",
    command: "driver",
    extra: (scratch) => [join(scratch, "driver-report.txt")],
  },
];

if (import.meta.main) {
  process.exitCode = await main();
}

/**
 * Packs, installs, and runs every step.
 *
 * @returns Exit code. Non-zero when any step failed
 */
async function main(): Promise<number> {
  const scratch = mkdtempSync(join(tmpdir(), "okm-packed-check-"));
  const smoke = join(scratch, "okm smoke");
  try {
    const tarball = pack(scratch);
    const failed: string[] = [];
    for (const step of STEPS) {
      // Nothing else can pass when the tarball did not install.
      if (failed.includes("install")) break;
      process.stdout.write(`\n== ${step.name}\n`);
      const started = performance.now();
      const code = await audit(step, tarball, smoke, scratch);
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      process.stdout.write(`== ${step.name}: ${code === 0 ? "ok" : "FAILED"} in ${seconds} s\n`);
      if (code !== 0) failed.push(step.name);
    }
    if (failed.length > 0) {
      process.stderr.write(`\npacked-check: failed: ${failed.join(", ")}\n`);
      return 1;
    }
    process.stdout.write("\npacked-check: every step passed\n");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Writes the tarball into a fresh directory.
 *
 * @param scratch - Directory that receives `pack/okmodel-*.tgz`
 * @returns Absolute tarball path
 */
function pack(scratch: string): string {
  const destination = join(scratch, "pack");
  mkdirSync(destination);
  const packed = Bun.spawnSync(["bun", "pm", "pack", "--destination", destination], {
    cwd: repoRoot(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (packed.exitCode !== 0) {
    throw new Error(`bun pm pack exited ${String(packed.exitCode)}\n${packed.stderr.toString()}`);
  }
  const names = readdirSync(destination).filter((name) => name.endsWith(".tgz"));
  const [only] = names;
  if (names.length !== 1 || only === undefined) {
    throw new Error(`expected one tarball in ${destination}, found ${String(names.length)}`);
  }
  return join(destination, only);
}

/**
 * Runs one `windows-audit.ts` subcommand with its output passed through.
 *
 * @param step - The step
 * @param tarball - Packed tarball, for `install`
 * @param smoke - Project directory. The path contains a space
 * @param scratch - Scratch directory for report files
 * @returns The subcommand's exit code
 */
async function audit(step: Step, tarball: string, smoke: string, scratch: string): Promise<number> {
  const args = step.command === "install" ? [tarball, smoke] : [smoke, ...step.extra(scratch)];
  const child = Bun.spawn(
    ["bun", join(repoRoot(), "scripts", "windows-audit.ts"), step.command, ...args],
    {
      cwd: repoRoot(),
      stdout: "inherit",
      stderr: "inherit",
      stdin: "ignore",
    },
  );
  return child.exited;
}
