/**
 * Proves a shard layout runs exactly the files it should.
 *
 * Every Postgres file is on one shard, no file is on two, and no shard is empty. A shard's parallel
 * batch and serial lane hold each of its files once, and every lane entry is a file the suite runs. With `--against
 * <ref>` the layout in that git ref (its `scripts/ci-postgres-shards.ts`) is read as well, and the
 * two must hold the same set of files: a change to how files are dealt moves files, and loses none.
 * The ref is read without the files it excluded. A file this checkout excludes since then is
 * printed with its reason and is not a problem.
 *
 *   bun ./scripts/ci-shard-proof.ts
 *   bun ./scripts/ci-shard-proof.ts --against origin/main
 *   bun ./scripts/ci-shard-proof.ts --against origin/main --list
 *   bun ./scripts/ci-shard-proof.ts --changed origin/main~40
 *
 * `--list` prints `shard<TAB>file` for the current layout. `--changed <base>` does the same for the
 * `test / changed` job: it asks Bun for the files `--changed=<base>` selects with no shard, with the
 * two shards the job had (no timings), and with the three it has (the committed timings), and
 * proves the three runs hold the same files. No test body runs: a name filter matches nothing.
 * The exit code is 1 on any problem.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { POSTGRES_SERIAL_LANE, splitSerialLane } from "./postgres-serial-lane.js";

/** Shard name to the files it runs. */
export type Layout = ReadonlyMap<string, readonly string[]>;

/**
 * What is wrong with a layout.
 *
 * @param expected - Every file that has to run
 * @param layout - Shard to files
 * @returns One sentence per problem, empty when the layout is exact
 */
export function layoutProblems(expected: readonly string[], layout: Layout): readonly string[] {
  const problems: string[] = [];
  const want = new Set(expected);
  const seen = new Map<string, string>();
  for (const [shard, files] of layout) {
    if (files.length === 0) problems.push(`shard ${shard} has no files`);
    for (const file of files) {
      const before = seen.get(file);
      if (before !== undefined) problems.push(`${file} is on ${before} and on ${shard}`);
      else seen.set(file, shard);
      if (!want.has(file)) problems.push(`${file} on ${shard} is not a file that has to run`);
    }
  }
  for (const file of expected) if (!seen.has(file)) problems.push(`${file} is on no shard`);
  return problems;
}

/**
 * Whether two layouts run the same set of files.
 *
 * @param left - One layout
 * @param right - The other
 * @returns The files only one of them runs
 */
export function layoutDifference(left: Layout, right: Layout): readonly string[] {
  const names = (layout: Layout): Set<string> => new Set([...layout.values()].flat());
  const a = names(left);
  const b = names(right);
  return [
    ...[...a].filter((file) => !b.has(file)).map((file) => `${file} only in the first`),
    ...[...b].filter((file) => !a.has(file)).map((file) => `${file} only in the second`),
  ].sort();
}

/**
 * What is wrong with the two runs each shard makes (`scripts/postgres-serial-lane.ts`).
 *
 * @param expected - Every file that has to run
 * @param layout - Shard to files
 * @returns One sentence per problem, empty when the split is exact
 */
export function laneProblems(expected: readonly string[], layout: Layout): readonly string[] {
  const want = new Set(expected);
  const lane = POSTGRES_SERIAL_LANE.map((item) => item.file);
  const problems = lane
    .filter((file) => !want.has(file))
    .map((file) => `${file} is in the serial lane and is not a file that has to run`);
  if (new Set(lane).size !== lane.length) problems.push("the serial lane names a file twice");
  for (const [shard, files] of layout) {
    const split = splitSerialLane(files);
    const both = [...split.parallel, ...split.serial].sort();
    if (both.join("\n") !== [...files].sort().join("\n")) {
      problems.push(`shard ${shard}: the parallel batch and the lane are not its files`);
    }
  }
  return problems;
}

type Dealt = readonly { readonly name: string; readonly files: readonly string[] }[];

function toLayout(dealt: Dealt | { readonly groups: Dealt }): Layout {
  const groups = Array.isArray(dealt) ? dealt : (dealt as { readonly groups: Dealt }).groups;
  return new Map(groups.map((group) => [group.name, group.files]));
}

/**
 * The test files Bun runs for one `bun test --changed` invocation, without running a test.
 *
 * @param root - Repository root
 * @param base - Git ref the changed set is taken against
 * @param extra - `--shard` and `--timings` flags
 * @returns Test file paths, sorted
 */
function changedFiles(root: string, base: string, extra: readonly string[]): readonly string[] {
  const scratch = mkdtempSync(join(tmpdir(), "okm-changed-proof-"));
  try {
    const report = join(scratch, "junit.xml");
    const run = Bun.spawnSync(
      [
        "bun",
        "test",
        `--changed=${base}`,
        ...extra,
        "--pass-with-no-tests",
        "-t",
        "^no test has this name$",
        "--reporter=junit",
        `--reporter-outfile=${report}`,
      ],
      { cwd: root, stdout: "ignore", stderr: "ignore" },
    );
    if (run.exitCode !== 0)
      throw new Error(`bun test ${extra.join(" ")} exited ${String(run.exitCode)}`);
    const xml = readFileSync(report, "utf8");
    const files = [...xml.matchAll(/<testsuite name="([^"]+\.test\.[cm]?[jt]sx?)"/g)].map(
      (match) => match[1] ?? "",
    );
    return [...new Set(files)].sort();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The files the suite excluded at a git ref, read as text: the module there imports packages that
 * an unpacked copy cannot resolve.
 *
 * @param root - The git repository the ref is read from
 * @param ref - Git ref
 * @returns The excluded paths
 */
export function exclusionsAtRef(root: string, ref: string): ReadonlySet<string> {
  for (const name of ["postgres-exclusions", "postgres-suite"]) {
    const show = Bun.spawnSync(["git", "show", `${ref}:scripts/${name}.ts`], { cwd: root });
    if (show.exitCode !== 0) continue;
    const list = /POSTGRES_EXCLUSIONS: readonly PostgresExclusion\[\] = \[([\s\S]*?)\n\];/.exec(
      show.stdout.toString(),
    )?.[1];
    if (list === undefined) continue;
    return new Set([...list.matchAll(/file: "([^"]+)"/g)].map((match) => match[1] ?? ""));
  }
  throw new Error(`cannot read the suite exclusions at ${ref}`);
}

/**
 * The shard layout `scripts/ci-postgres-shards.ts` dealt at a git ref.
 *
 * The ref's whole `scripts/` directory is unpacked, not the one file: the file imports its siblings
 * (`./ci-shard-timings.js` since #815), and a lone copy cannot resolve them. The unpacked copy
 * is read with `root`, so the timings it deals by are the ones in this checkout.
 *
 * @param root - Repository root, and the git repository the ref is read from
 * @param ref - Git ref
 * @param files - Every Postgres test file
 * @returns The layout, or `undefined` when the ref has no such file
 */
export async function layoutAtRef(
  root: string,
  ref: string,
  files: readonly string[],
): Promise<Layout | undefined> {
  const archive = Bun.spawnSync(["git", "archive", "--format=tar", ref, "scripts"], { cwd: root });
  if (archive.exitCode !== 0) return undefined;
  const scratch = mkdtempSync(join(tmpdir(), "okm-shard-proof-"));
  try {
    const unpacked = Bun.spawnSync(["tar", "-x", "-C", scratch], { stdin: archive.stdout });
    if (unpacked.exitCode !== 0) throw new Error(`cannot unpack scripts/ at ${ref}`);
    const path = join(scratch, "scripts", "ci-postgres-shards.ts");
    if (!existsSync(path)) return undefined;
    const before = (await import(path)) as {
      postgresShards(root: string, files: readonly string[]): Dealt | { readonly groups: Dealt };
    };
    return toLayout(before.postgresShards(root, files));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function flagValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

if (import.meta.main && flagValue("--changed") !== undefined) {
  const { repoRoot } = await import("./root.js");
  const { timingsPath } = await import("./ci-shard-timings.js");
  const root = repoRoot();
  const base = flagValue("--changed") ?? "";
  const timings = `--timings=${timingsPath(root, "changed")}`;
  const all = changedFiles(root, base, []);
  const before: Layout = new Map(
    [1, 2].map((index) => [
      `${String(index)}/2`,
      changedFiles(root, base, [`--shard=${String(index)}/2`]),
    ]),
  );
  const after: Layout = new Map(
    [1, 2, 3].map((index) => [
      `${String(index)}/3`,
      changedFiles(root, base, [`--shard=${String(index)}/3`, timings]),
    ]),
  );
  const problems = [
    ...layoutProblems(all, before).map((problem) => `two shards: ${problem}`),
    ...layoutProblems(all, after).map((problem) => `three shards: ${problem}`),
    ...layoutDifference(before, after),
  ];
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  const sizes = (layout: Layout): string =>
    [...layout.values()].map((files) => String(files.length)).join(" + ");
  console.error(
    `ok: ${String(all.length)} changed files against ${base}; two shards ${sizes(before)}, three shards ${sizes(after)}; each file on exactly one shard, none missing`,
  );
} else if (import.meta.main) {
  const { postgresShards, postgresSuiteFiles } = await import("./ci-postgres-shards.js");
  const { POSTGRES_EXCLUSIONS } = await import("./postgres-exclusions.js");
  const { discoverTestFiles } = await import("./postgres-suite.js");
  const { repoRoot } = await import("./root.js");
  const root = repoRoot();
  const discovered = discoverTestFiles(root);
  const expected = postgresSuiteFiles(root, discovered);
  const layout = toLayout(postgresShards(root, discovered));
  const problems = [...layoutProblems(expected, layout), ...laneProblems(expected, layout)];
  let after = `${String(expected.length)} Postgres files on ${String(layout.size)} shards`;
  const ref = flagValue("--against");
  if (ref !== undefined) {
    // What the ref ran: what it dealt, less what it excluded then.
    const excludedThen = exclusionsAtRef(root, ref);
    const dealtAtRef = await layoutAtRef(root, ref, discovered);
    const old =
      dealtAtRef &&
      new Map(
        [...dealtAtRef].map(([shard, files]) => [
          shard,
          files.filter((file) => !excludedThen.has(file)),
        ]),
      );
    if (old === undefined) {
      console.error(`cannot read scripts/ci-postgres-shards.ts at ${ref}`);
      process.exit(1);
    }
    // A file excluded since the ref left the suite on purpose. Any other difference is a problem.
    const excluded = new Map(POSTGRES_EXCLUSIONS.map((item) => [item.file, item.reason]));
    const before = [...old.values()].flat();
    const left = before.filter((file) => excluded.has(file)).sort();
    const stayed = new Map(
      [...old].map(([shard, files]) => [shard, files.filter((file) => !excluded.has(file))]),
    );
    problems.push(
      ...layoutProblems(expected, stayed).map((problem) => `${ref}: ${problem}`),
      ...layoutDifference(stayed, layout),
    );
    for (const file of left) {
      console.error(`differs from ${ref}: ${file} left the suite (${excluded.get(file) ?? ""})`);
    }
    after += `; ${ref} ran ${String(before.length)} files on ${String(old.size)} shards, ${String(left.length)} left the suite`;
  }
  if (process.argv.includes("--list")) {
    for (const [shard, files] of layout) for (const file of files) console.log(`${shard}\t${file}`);
  }
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  console.error(`ok: ${after}; each file on exactly one shard, none missing`);
}
