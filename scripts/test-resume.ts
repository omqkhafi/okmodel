/**
 * `bun test` that remembers what failed, so a rerun after a fix is cheap.
 *
 * Bun 1.4.4 has no "rerun failed" flag. This keeps two things per set of arguments in
 * `.cache/test-resume/`: the files that failed last time, and the "green tree", a commit object
 * of the working tree at the last FULL green run (no ref, no stash; the worktree and the index
 * are not touched).
 *
 *   bun run test:resume [bun test args]          failed files first (--bail), then what changed since green
 *   bun run test:resume --all [bun test args]    a full run, nothing read from the cache
 *
 * Only a full green run records the green tree. A resume run that passes says so and records
 * nothing, so a push is never justified by one: run `--all` first. The import graph does not
 * see a file a test reads at run time (a doc page, a fixture); `--all` does. Bun counts every
 * untracked file as changed on every run, so `git add` new files to stop their importers
 * rerunning. CI never uses this file, and `CI` set makes it run everything and write nothing.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { repoRoot } from "./root.js";
import {
  cachesOff,
  commitExists,
  failedAfter,
  readState,
  runTracked,
  snapshotTree,
  stateFile,
  writeState,
  type TestRun,
} from "./test-state.js";

/** What is kept for one set of `bun test` arguments. */
export type ResumeState = {
  readonly version: 1;
  /** The arguments this state belongs to. */
  readonly scope: readonly string[];
  /** Files that failed in the last run, or `unknown` when a run failed and named none. */
  readonly failed: readonly string[] | "unknown";
  /** Commit of the working tree at the last full green run. */
  readonly green?: string;
};

/** One `bun test` run the tool made. */
export type Phase = {
  readonly label: "failed first" | "changed since green" | "full" | "passthrough";
  readonly args: readonly string[];
  readonly run: TestRun;
};

/** How a call ended. */
export type ResumeResult = {
  readonly code: number;
  readonly phases: readonly Phase[];
  /** Whether this call recorded a new green tree. */
  readonly recordedGreen: boolean;
};

/** Flags whose value is the next argument. Every other flag stands alone or uses `=`. */
const VALUE_FLAGS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--retry",
  "--seed",
  "--max-concurrency",
  "--path-ignore-patterns",
  "--coverage-reporter",
  "--coverage-dir",
  "--preload",
  "-r",
  "--timings",
]);

/** Flags that pick a subset or own the report. A run with one is passed through as given. */
const OWN_RUN = new Set([
  "-t",
  "--test-name-pattern",
  "--only",
  "--changed",
  "--shard",
  "--reporter",
  "--reporter-outfile",
  "--dots",
  "--path-ignore-patterns",
]);

/** Changed files with these extensions are in the import graph. Others are named in a note. */
const CODE = /\.(?:[cm]?[jt]sx?|json)$/;

/**
 * Splits `bun test` arguments into flags (with their values) and file filters.
 *
 * @param args - Arguments after `bun test`
 * @returns The flags and the filters, each in order
 */
export function splitArgs(args: readonly string[]): { flags: string[]; filters: string[] } {
  const flags: string[] = [];
  const filters: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("-")) filters.push(arg);
    else {
      flags.push(arg);
      if (VALUE_FLAGS.has(arg) && index + 1 < args.length) flags.push(args[(index += 1)] ?? "");
    }
  }
  return { flags, filters };
}

function isState(value: unknown): value is ResumeState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  const failed = state.failed;
  return (
    state.version === 1 &&
    Array.isArray(state.scope) &&
    (failed === "unknown" ||
      (Array.isArray(failed) && failed.every((f) => typeof f === "string"))) &&
    (state.green === undefined || typeof state.green === "string")
  );
}

/**
 * Where the state of one set of arguments lives.
 *
 * @param root - Repository root
 * @param scope - The arguments, without `--all`
 */
export function statePath(root: string, scope: readonly string[]): string {
  const key = createHash("sha256").update(JSON.stringify(scope)).digest("hex").slice(0, 12);
  return stateFile(root, "test-resume", `${key}.json`);
}

/**
 * Untracked files that are not ignored. Bun counts every one of them as changed on every run.
 *
 * @param root - Repository root
 */
function untrackedFiles(root: string): string[] {
  const listed = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  });
  return listed.status === 0 ? listed.stdout.split("\n").filter((line) => line !== "") : [];
}

/**
 * Paths that changed between two commits.
 *
 * @param root - Repository root
 * @param from - Older commit
 * @param to - Newer commit
 */
function changedFiles(root: string, from: string, to: string): string[] {
  const diff = spawnSync("git", ["diff", "--name-only", from, to], { cwd: root, encoding: "utf8" });
  return diff.status === 0 ? diff.stdout.split("\n").filter((line) => line !== "") : [];
}

/** The plain `bun test`, for a run this tool does not track. */
async function plain(
  root: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  quiet: boolean,
): Promise<Phase> {
  const proc = Bun.spawn(["bun", "test", ...args], {
    cwd: root,
    env,
    stdout: quiet ? "ignore" : "inherit",
    stderr: quiet ? "ignore" : "inherit",
  });
  const code = await proc.exited;
  return { label: "passthrough", args, run: { code, ran: [], failed: [] } };
}

/**
 * Runs `bun test` with the failed-first, changed-since-green strategy.
 *
 * @param options - Repository root, arguments after `bun test` (and `--all`), environment, and a line sink
 * @returns The exit code and every `bun test` run made
 */
export async function resume(options: {
  readonly root: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly log?: (line: string) => void;
  /** Show no `bun test` output. */
  readonly quiet?: boolean;
}): Promise<ResumeResult> {
  const { root } = options;
  const env = options.env ?? process.env;
  const quiet = options.quiet ?? false;
  const log = options.log ?? ((line: string) => console.error(`[test-resume] ${line}`));
  const all = options.args.includes("--all");
  const args = options.args.filter((arg) => arg !== "--all");
  const done = (phases: Phase[], recordedGreen = false): ResumeResult => ({
    code: phases.findLast((phase) => phase.run.code !== 0)?.run.code ?? 0,
    phases,
    recordedGreen,
  });

  if (cachesOff(env)) {
    log("CI is set: full run, nothing read or written");
    return done([await plain(root, args, env, quiet)]);
  }
  const { flags, filters } = splitArgs(args);
  if (flags.some((flag) => OWN_RUN.has(flag.split("=")[0] ?? ""))) {
    log("these arguments select a subset or set a reporter: run as given, nothing read or written");
    return done([await plain(root, args, env, quiet)]);
  }
  let snapshot: string;
  try {
    // Taken before the run: an edit made while it runs is seen as a change by the next one.
    snapshot = snapshotTree(root);
  } catch (error) {
    log(
      `git is not usable (${error instanceof Error ? error.message : String(error)}): full run, nothing recorded`,
    );
    return done([await plain(root, args, env, quiet)]);
  }

  const path = statePath(root, args);
  const previous = readState(path, isState, log);
  const state = all ? undefined : previous;
  const phases: Phase[] = [];
  const save = (failed: ResumeState["failed"], green: string | undefined): void =>
    writeState(path, {
      version: 1,
      scope: args,
      failed,
      ...(green === undefined ? {} : { green }),
    } satisfies ResumeState);

  const first = Array.isArray(state?.failed)
    ? (state.failed as readonly string[]).filter((file) => existsSync(join(root, file)))
    : [];
  if (first.length > 0) {
    log(
      `rerunning ${String(first.length)} failed file${first.length === 1 ? "" : "s"} first, with --bail`,
    );
    const bail = flags.some((flag) => flag.startsWith("--bail")) ? [] : ["--bail"];
    const runArgs = [...flags, ...bail, ...first.map((file) => `./${file}`)];
    const run = await runTracked(root, runArgs, env, quiet);
    phases.push({ label: "failed first", args: runArgs, run });
    if (run.code !== 0) {
      save(failedAfter(run, first), state?.green);
      return done(phases);
    }
  }

  const green = state?.green;
  if (state !== undefined && state.failed !== "unknown" && green !== undefined) {
    if (commitExists(root, green)) {
      const stale = changedFiles(root, green, snapshot).filter((file) => !CODE.test(file));
      if (stale.length > 0) {
        log(
          `${String(stale.length)} changed file${stale.length === 1 ? " is" : "s are"} not code (${stale.slice(0, 3).join(", ")}${stale.length > 3 ? ", ..." : ""}): a test that reads them at run time is not rerun`,
        );
      }
      const loose = untrackedFiles(root);
      if (loose.length > 0) {
        log(
          `${String(loose.length)} untracked file${loose.length === 1 ? "" : "s"} count as changed on every run (git add stops that)`,
        );
      }
      const runArgs = [`--changed=${green}`, ...flags, ...filters];
      const run = await runTracked(root, runArgs, env, quiet);
      phases.push({ label: "changed since green", args: runArgs, run });
      if (run.code !== 0) {
        save(failedAfter(run, []), green);
        return done(phases);
      }
      const files = new Set(phases.flatMap((phase) => phase.run.ran));
      log(`resume pass: ${String(files.size)} files, not a full pass (run --all before a push)`);
      save([], green);
      return done(phases);
    }
    log("the recorded green tree is gone from git: full run");
  } else if (state?.failed === "unknown") {
    log("the last failure named no file: full run");
  } else if (all) {
    log("--all: full run, nothing read from the cache");
  } else {
    log(
      first.length > 0
        ? "no green tree recorded: running everything"
        : "no state: running everything",
    );
  }

  const run = await runTracked(root, [...flags, ...filters], env, quiet);
  phases.push({ label: "full", args: [...flags, ...filters], run });
  if (run.code === 0) {
    save([], snapshot);
    log("full pass: green tree recorded");
    return done(phases, true);
  }
  save(failedAfter(run, []), previous?.green);
  return done(phases);
}

if (import.meta.main) {
  const result = await resume({ root: repoRoot(), args: process.argv.slice(2) });
  process.exit(result.code);
}
