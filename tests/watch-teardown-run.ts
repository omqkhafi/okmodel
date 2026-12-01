/**
 * Runs one scenario of `watch-teardown.worker.ts` and reads what it measured.
 *
 * Shared by `watch-teardown.test.ts` (PGlite) and `watch-teardown-pg.test.ts`
 * (postgres.js and node-postgres).
 */

import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";

/** Longer than a healthy scenario takes. A process still open after it leaked a timer. */
const ENDS_BY_ITSELF_MS = 25_000;

/** What the worker prints, with how the process ended. */
export type Teardown = {
  readonly exit: number | null;
  readonly order: readonly string[];
  readonly warnings: readonly string[];
  readonly heartsMade: number;
  readonly heartsLive: number;
  /** Listen sockets opened and not closed. */
  readonly unclosed: number;
  /** Listen connections or listeners still alive after the settle. */
  readonly remaining: number | undefined;
  readonly extra: Record<string, unknown> | undefined;
  readonly log: string;
};

/**
 * Runs one worker scenario to the end.
 *
 * @param args - Driver, variant, and the variant's own arguments
 * @returns What the process printed and its exit code. `null` when it had to be killed
 */
export async function runTeardown(...args: readonly string[]): Promise<Teardown> {
  const proc = Bun.spawn(["bun", join(repoRoot(), "tests/watch-teardown.worker.ts"), ...args], {
    cwd: repoRoot(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: ENDS_BY_ITSELF_MS,
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const log = `${out}${err}`;
  const line = out.trim().split("\n").at(-1) ?? "";
  let printed: Record<string, unknown> = {};
  try {
    printed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    // No result line: the summary below shows empty fields and `log` says why.
  }
  const number = (key: string): number => Number(printed[key] ?? Number.NaN);
  return {
    exit: proc.exitCode,
    order: (printed.order as string[] | undefined) ?? [],
    warnings: (printed.warnings as string[] | undefined) ?? [],
    heartsMade: number("heartsMade"),
    heartsLive: number("heartsLive"),
    unclosed: number("opened") - number("closed"),
    remaining: (printed.backends ?? printed.listeners) as number | undefined,
    extra: printed.extra as Record<string, unknown> | undefined,
    log,
  };
}

/** The moments every variant records, in order. */
export const TORN_DOWN_IN_STEP = ["reached", "until-resolved", "released"] as const;

/**
 * What a hub torn down mid-connect leaves behind: nothing.
 *
 * @param heartsMade - Heartbeats the process may have armed. Zero unless a hub settled first
 * @param warnings - Warnings the process may have printed
 * @returns The summary a passing run equals
 */
export function leavesNothing(
  heartsMade: number,
  warnings: readonly string[] = [],
): Omit<Teardown, "log" | "extra"> {
  return {
    exit: 0,
    order: TORN_DOWN_IN_STEP,
    warnings,
    heartsMade,
    heartsLive: 0,
    unclosed: 0,
    remaining: 0,
  };
}

/**
 * Drops the output and `extra`, so a failing run prints the fields that differ.
 *
 * @param run - A finished scenario
 * @returns The comparable part
 */
export function summary(run: Teardown): Omit<Teardown, "log" | "extra"> {
  return {
    exit: run.exit,
    order: run.order,
    warnings: run.warnings,
    heartsMade: run.heartsMade,
    heartsLive: run.heartsLive,
    unclosed: run.unclosed,
    remaining: run.remaining,
  };
}
