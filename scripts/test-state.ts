/**
 * What the local rerun tools share: the state directory, one `bun test` run
 * that reports which files failed, and a snapshot of the working tree.
 *
 * `scripts/test-resume.ts` and `scripts/postgres-suite.ts --failed` use it. CI
 * never does: `CI` set turns every cache and state file off.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** What one `bun test` run did, as far as its junit file and console say. */
export type TestRun = {
  /** Exit code of `bun test`. */
  readonly code: number;
  /** Test files that ran, from the junit file. */
  readonly ran: readonly string[];
  /**
   * Files with a failing test, or an error outside a test (a bad import, a throwing
   * `describe`). The junit file lists neither of the second kind, so the console is read too.
   */
  readonly failed: readonly string[];
};

/**
 * Whether caches and state files are off. CI sets `CI` and runs everything.
 *
 * @param env - Environment to read
 * @returns True when `CI` is set to anything but empty, `0`, or `false`
 */
export function cachesOff(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env.CI;
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

/**
 * Where a state file lives. `.cache/` is ignored by git.
 *
 * @param root - Repository root
 * @param tool - Directory of the tool under `.cache/`
 * @param name - File name
 */
export function stateFile(root: string, tool: string, name: string): string {
  return join(root, ".cache", tool, name);
}

/**
 * Reads a state file. A missing file is nothing; a corrupt one prints one line and is nothing.
 *
 * @param path - JSON file
 * @param guard - Accepts the parsed value
 * @param note - Receives the one line about a corrupt file
 * @returns The state, or undefined
 */
export function readState<T>(
  path: string,
  guard: (value: unknown) => value is T,
  note: (line: string) => void = console.error,
): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (guard(value)) return value;
  } catch {
    // Falls through to the one line below.
  }
  note(`${path} is corrupt or from another version: ignored`);
  return undefined;
}

/**
 * Writes a state file through a temporary name, so a crash never leaves half a file.
 *
 * @param path - JSON file. Its directory is created
 * @param value - JSON-serialisable state
 */
export function writeState(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`);
  renameSync(temporary, path);
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
// Under GitHub Actions Bun opens each file with `::group::<path>`.
const FILE_HEADER = /^(?:::group::)?(\S+\.(?:test|spec|_test)\.[cm]?[jt]sx?):?$/;

/**
 * The test files a junit report lists, and those with a failing test.
 *
 * File suites have no `line` attribute; the suites of a `describe` inside them do.
 *
 * @param xml - The junit report
 * @returns File paths as Bun printed them
 */
export function parseJunit(xml: string): { ran: string[]; failed: string[] } {
  const ran: string[] = [];
  const failed: string[] = [];
  for (const tag of xml.matchAll(/<testsuite\s([^>]*)>/g)) {
    const attributes = new Map<string, string>();
    for (const pair of (tag[1] ?? "").matchAll(/([\w:-]+)="([^"]*)"/g)) {
      attributes.set(pair[1] ?? "", unescapeXml(pair[2] ?? ""));
    }
    const file = attributes.get("file");
    if (file === undefined || attributes.has("line")) continue;
    ran.push(file);
    if (Number(attributes.get("failures") ?? 0) + Number(attributes.get("errors") ?? 0) > 0) {
      failed.push(file);
    }
  }
  return { ran, failed };
}

/**
 * Files the console names above an error that is not a test failure.
 *
 * A module that does not load, or a `describe` that throws, prints
 * `# Unhandled error between tests` under the file's header and leaves no trace in the junit file.
 *
 * @param output - Console output of `bun test`
 * @returns File paths as Bun printed them
 */
export function parseConsoleFailures(output: string): string[] {
  const failed = new Set<string>();
  let current: string | undefined;
  for (const line of output.replace(ANSI, "").split("\n")) {
    const header = FILE_HEADER.exec(line);
    if (header !== null) current = header[1];
    else if (
      current !== undefined &&
      (line.startsWith("(fail) ") || line.includes("# Unhandled error"))
    ) {
      failed.add(current);
    }
  }
  return [...failed];
}

function unescapeXml(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Runs `bun test`, shows its output as usual, and reports which files failed.
 *
 * Bun writes no junit file when no test file registered a test, so a missing file is an
 * empty `ran`.
 *
 * @param root - Directory to run in
 * @param args - Arguments after `bun test`
 * @param env - Environment of the child
 * @param quiet - Show nothing. The tools' own tests run `bun test` inside `bun test`
 * @returns The exit code and the files
 */
export async function runTracked(
  root: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  quiet = false,
): Promise<TestRun> {
  const scratch = mkdtempSync(join(tmpdir(), "okm-test-state-"));
  const report = join(scratch, "junit.xml");
  try {
    const proc = Bun.spawn(
      ["bun", "test", "--reporter=junit", `--reporter-outfile=${report}`, ...args],
      {
        cwd: root,
        env: { ...env, ...(process.stderr.isTTY ? { FORCE_COLOR: "1" } : {}) },
        stdout: quiet ? "ignore" : "inherit",
        stderr: "pipe",
      },
    );
    // The console stays as Bun prints it. The copy is what finds a file that failed to load.
    let output = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      if (!quiet) process.stderr.write(chunk);
      output += decoder.decode(chunk, { stream: true });
    }
    const code = await proc.exited;
    const junit = existsSync(report)
      ? parseJunit(readFileSync(report, "utf8"))
      : { ran: [], failed: [] };
    return {
      code,
      ran: junit.ran,
      failed: [...new Set([...junit.failed, ...parseConsoleFailures(output)])],
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The failed files to record after a run.
 *
 * @param run - The run
 * @param carried - Files recorded before this run and not yet shown to pass
 * @returns The files, or `unknown` when the run failed and named none
 */
export function failedAfter(
  run: TestRun,
  carried: readonly string[],
): readonly string[] | "unknown" {
  const ran = new Set(run.ran);
  const failed = [...new Set([...carried.filter((file) => !ran.has(file)), ...run.failed])];
  return run.code !== 0 && failed.length === 0 ? "unknown" : failed;
}

function git(root: string, args: readonly string[], env: Record<string, string> = {}): string {
  const ran = spawnSync("git", [...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (ran.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${(ran.stderr || ran.error?.message) ?? ""}`.trim(),
    );
  }
  return ran.stdout.trim();
}

/**
 * A commit object holding the working tree: tracked files and untracked files that are not
 * ignored, as they are on disk now.
 *
 * It is built in a temporary index. No ref, no stash; the worktree and the real index are not
 * touched. `git gc` may remove the object after its prune delay, and a reader checks for it.
 *
 * @param root - Repository root
 * @returns The commit id
 * @throws When this is not a git repository or a git command fails
 */
export function snapshotTree(root: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "okm-test-state-"));
  try {
    const env = {
      GIT_INDEX_FILE: join(scratch, "index"),
      GIT_AUTHOR_NAME: "okm test-resume",
      GIT_AUTHOR_EMAIL: "test-resume@localhost",
      GIT_COMMITTER_NAME: "okm test-resume",
      GIT_COMMITTER_EMAIL: "test-resume@localhost",
    };
    git(root, ["add", "-A"], env);
    const tree = git(root, ["write-tree"], env);
    return git(root, ["commit-tree", tree, "-m", "okm test-resume green tree"], env);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Whether a commit id is still an object in this repository.
 *
 * @param root - Repository root
 * @param commit - Commit id
 */
export function commitExists(root: string, commit: string): boolean {
  return (
    /^[0-9a-f]{40,64}$/.test(commit) &&
    spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: root }).status === 0
  );
}
