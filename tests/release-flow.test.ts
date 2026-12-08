/**
 * The automated release: the guard, the publish command, the registry poll,
 * the promote steps, and the shape of release.yml. No network, no npm, no git.
 * A fake registry answers E404 a set number of times, then the record.
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { githubReleaseArgs, prereleaseNote } from "../scripts/github-release.js";
import { packedVersionProblem, publishCommand, tokenProblem } from "../scripts/publish-npm.js";
import {
  POLL_BUDGET_MS,
  POLL_INTERVAL_MS,
  pollAttempts,
  pollRegistry,
} from "../scripts/release-poll.js";
import {
  LATEST_BUDGET_MS,
  PromoteError,
  distTagAddCommand,
  failureSummary,
  latestProblem,
  promote,
  type PromoteDeps,
} from "../scripts/release-promote.js";
import {
  RELEASE_REF,
  isPrerelease,
  newerThanLatest,
  releaseGuardProblems,
  releasePlan,
  releaseVersionProblem,
  type ReleaseGuardInput,
} from "../scripts/release-ref.js";
import {
  afterMergeWorkflowProblems,
  releaseWorkflowProblems,
} from "../scripts/release-workflow.js";
import { repoRoot } from "../scripts/root.js";
import {
  assessRecorded,
  parseVerifyArgs,
  waitForTarball,
  writeReleaseRecord,
} from "../scripts/verify-release.js";

const root = repoRoot();
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);

const changelog = (version: string, body = "- Fixed a thing."): string =>
  `## Unreleased\n\n## v${version} — 2026-12-05\n\n${body}\n\n## v0.0.1 — 2026-01-01\n\n- First.\n`;

function guardInput(overrides: Partial<ReleaseGuardInput> = {}): ReleaseGuardInput {
  return {
    ref: RELEASE_REF,
    version: "0.11.3",
    packageVersion: "0.11.3",
    changelog: changelog("0.11.3"),
    tagExists: false,
    onNpm: false,
    latest: "0.11.2",
    ...overrides,
  };
}

test("the guard passes a stable version that is ready", () => {
  expect(releaseGuardProblems(guardInput())).toEqual([]);
  expect(releaseGuardProblems(guardInput({ latest: undefined }))).toEqual([]);
});

test("the guard refuses a ref that is not main", () => {
  for (const ref of ["refs/heads/work", "refs/tags/v0.11.3", "main", "", undefined]) {
    const problems = releaseGuardProblems(guardInput({ ref }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`A release runs only from ${RELEASE_REF}`);
  }
  expect(releaseGuardProblems(guardInput({ ref: "refs/heads/work" }))[0]).toContain(
    "Refusing to release from refs/heads/work.",
  );
  expect(releaseGuardProblems(guardInput({ ref: undefined }))[0]).toContain("from (unset).");
});

test("the guard refuses a package.json version that differs from the input", () => {
  const problems = releaseGuardProblems(guardInput({ packageVersion: "0.11.2" }));
  expect(problems).toEqual(["Refusing to release 0.11.3. package.json at this commit is 0.11.2."]);
});

test("the guard refuses a stable version with a missing or empty changelog section", () => {
  const missing = releaseGuardProblems(guardInput({ changelog: changelog("0.11.2") }));
  expect(missing).toEqual(["Refusing to release 0.11.3. changelog.md has no ## v0.11.3 section."]);
  const empty = releaseGuardProblems(guardInput({ changelog: changelog("0.11.3", "  ") }));
  expect(empty).toEqual(["Refusing to release 0.11.3. changelog.md ## v0.11.3 section is empty."]);
  expect(releaseGuardProblems(guardInput({ changelog: "" }))).toHaveLength(1);
});

test("the guard refuses a tag that exists and a version that is on npm", () => {
  expect(releaseGuardProblems(guardInput({ tagExists: true }))).toEqual([
    "Refusing to release 0.11.3. Tag v0.11.3 already exists.",
  ]);
  expect(releaseGuardProblems(guardInput({ onNpm: true }))).toEqual([
    "Refusing to release 0.11.3. okmodel@0.11.3 is already on npm.",
  ]);
});

test("the guard refuses a stable version that is not newer than latest", () => {
  const equal = releaseGuardProblems(guardInput({ latest: "0.11.3" }));
  expect(equal).toEqual(["Refusing to release 0.11.3. It is not newer than latest 0.11.3."]);
  expect(releaseGuardProblems(guardInput({ latest: "0.12.0" }))).toHaveLength(1);
  expect(releaseGuardProblems(guardInput({ latest: "1.0.0" }))).toHaveLength(1);
  // Numeric, not textual: 0.10.0 is newer than 0.9.9.
  expect(newerThanLatest("0.10.0", "0.9.9")).toBe(true);
  expect(newerThanLatest("0.9.9", "0.10.0")).toBe(false);
  expect(newerThanLatest("0.11.3", "0.11.2")).toBe(true);
  expect(newerThanLatest("1.0.0", "0.99.99")).toBe(true);
  expect(newerThanLatest("0.11.3", undefined)).toBe(true);
});

test("the guard lists every refusal, as a dispatch from a branch with a shipped version shows", () => {
  const problems = releaseGuardProblems(
    guardInput({
      ref: "refs/heads/chore/automated-release-workflow",
      version: "0.11.2",
      packageVersion: "0.11.2",
      changelog: changelog("0.11.2"),
      tagExists: true,
      onNpm: true,
      latest: "0.11.2",
    }),
  );
  expect(problems).toHaveLength(4);
  expect(problems[0]).toContain("refs/heads/chore/automated-release-workflow");
  expect(problems.join("\n")).toContain("Tag v0.11.2 already exists");
  expect(problems.join("\n")).toContain("okmodel@0.11.2 is already on npm");
  expect(problems.join("\n")).toContain("not newer than latest 0.11.2");
});

test("a prerelease skips the changelog and newer-than-latest rules only", () => {
  const next = "0.12.0-next.1";
  const ready = guardInput({
    version: next,
    packageVersion: next,
    changelog: "## Unreleased\n",
    latest: "0.11.2",
  });
  expect(releaseGuardProblems(ready)).toEqual([]);
  expect(releaseGuardProblems({ ...ready, latest: "9.9.9" })).toEqual([]);
  expect(releaseGuardProblems({ ...ready, ref: "refs/heads/work" })).toHaveLength(1);
  expect(releaseGuardProblems({ ...ready, packageVersion: "0.12.0-next.2" })).toHaveLength(1);
  expect(releaseGuardProblems({ ...ready, tagExists: true })).toHaveLength(1);
  expect(releaseGuardProblems({ ...ready, onNpm: true })).toHaveLength(1);
  expect(isPrerelease(next)).toBe(true);
  expect(isPrerelease("0.12.0")).toBe(false);
});

test("the version input is X.Y.Z or X.Y.Z-pre.N and nothing else", () => {
  for (const good of ["0.11.3", "1.0.0", "10.20.30", "0.12.0-next.1", "1.2.3-rc.12"]) {
    expect(releaseVersionProblem(good), good).toBeUndefined();
  }
  for (const bad of [
    "",
    "v0.11.3",
    "0.11",
    "0.11.3-next",
    "0.11.3-1",
    "01.2.3",
    "0.11.3 ",
    "0.11.3+b",
    "0.11.3-next.01",
    "latest",
  ]) {
    const problem = releaseVersionProblem(bad);
    expect(problem ?? "", bad).toContain("is not X.Y.Z or X.Y.Z-pre.N");
    expect(releaseGuardProblems(guardInput({ version: bad })), bad).toEqual([problem ?? ""]);
  }
  expect(releaseVersionProblem("")).toContain("(unset)");
});

test("a dry run publishes nothing and a real run does", () => {
  expect(releasePlan("0.11.3", true)).toEqual({
    tag: "v0.11.3",
    prerelease: false,
    publish: false,
  });
  expect(releasePlan("0.11.3", false)).toEqual({
    tag: "v0.11.3",
    prerelease: false,
    publish: true,
  });
  expect(releasePlan("0.12.0-next.1", true).publish).toBe(false);
  expect(releasePlan("0.12.0-next.1", false)).toEqual({
    tag: "v0.12.0-next.1",
    prerelease: true,
    publish: true,
  });
  // The guard has no dry-run switch: a rehearsal is refused where the release would be.
  expect(releaseGuardProblems(guardInput({ ref: "refs/heads/work" }))).toHaveLength(1);
});

test("publish always uses the next tag, never a token, and only the guarded version", () => {
  const command = publishCommand("./packed/okmodel.tgz");
  expect(command.slice(0, 3)).toEqual(["npm", "publish", "./packed/okmodel.tgz"]);
  expect(command.slice(-2)).toEqual(["--tag", "next"]);
  expect(command).toContain("--provenance");
  expect(command).not.toContain("stage");
  expect(publishCommand("/tmp/okmodel.tgz").slice(-2)).toEqual(["--tag", "next"]);
  expect(() => publishCommand("okmodel.tgz")).toThrow(/git shorthand/);

  expect(tokenProblem({})).toBeUndefined();
  expect(tokenProblem({ NPM_TOKEN: "x" })).toContain("npm token");
  expect(tokenProblem({ NODE_AUTH_TOKEN: "x" })).toContain("npm token");
  expect(tokenProblem({ NPM_TOKEN: "", NODE_AUTH_TOKEN: undefined })).toContain("npm token");

  expect(packedVersionProblem("0.11.3", "0.11.3")).toBeUndefined();
  expect(packedVersionProblem("0.11.3", "0.11.4")).toContain(
    "The tarball is 0.11.3, the release is 0.11.4",
  );
  expect(packedVersionProblem("0.11.3", undefined)).toContain("(unset)");
});

test("publish refuses a token when the script runs", () => {
  for (const name of ["NPM_TOKEN", "NODE_AUTH_TOKEN"]) {
    const proc = Bun.spawnSync(["bun", "./scripts/publish-npm.ts", "./packed/okmodel.tgz"], {
      cwd: root,
      env: { ...process.env, [name]: "secret" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, name).toBe(1);
    expect(proc.stderr.toString()).toContain("Refusing to publish with an npm token");
  }
});

/** A fake registry that answers E404 `misses` times, then the value. */
function fakeRegistry<T>(
  misses: number,
  value: T,
): { read: () => Promise<T>; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    read: async () => {
      calls++;
      if (calls <= misses) {
        throw new Error(
          `npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/okmodel (attempt ${String(calls)})`,
        );
      }
      return value;
    },
  };
}

function pollSpy(): {
  readonly options: { sleep: (ms: number) => Promise<void>; log: (line: string) => void };
  readonly sleeps: number[];
  readonly logs: string[];
} {
  const sleeps: number[] = [];
  const logs: string[] = [];
  return {
    sleeps,
    logs,
    options: {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (line) => logs.push(line),
    },
  };
}

test("the poll asks every 15 seconds for 10 minutes", () => {
  expect(POLL_INTERVAL_MS).toBe(15_000);
  expect(POLL_BUDGET_MS).toBe(600_000);
  expect(pollAttempts()).toBe(41);
});

test("verify polls a registry that answers E404 and then the record", async () => {
  const bytes = await fixtureTarball({
    "package/package.json": `${JSON.stringify({ name: "okmodel", version: "0.11.3" })}\n`,
    "package/index.js": "export {}\n",
  });
  const registry = fakeRegistry(3, bytes);
  const spy = pollSpy();
  const published = await waitForTarball("okmodel@0.11.3", registry.read, spy.options);
  expect(registry.calls()).toBe(4);
  expect(spy.sleeps).toEqual([15_000, 15_000, 15_000]);
  expect(spy.logs).toHaveLength(4);
  // Each attempt prints what the registry returned.
  expect(spy.logs[0]).toBe("[okmodel@0.11.3] attempt 1/41: npm error code E404");
  expect(spy.logs[3]).toBe("[okmodel@0.11.3] attempt 4/41: found");
  // Then the copy is compared with the release record as before.
  const record = await recordOf(bytes);
  const assessed = await assessRecorded(published, "0.11.3", record);
  expect(assessed.problems).toEqual([]);
  const wrong = await assessRecorded(published, "0.11.3", { ...record, sha256: "0".repeat(64) });
  expect(wrong.problems.length).toBeGreaterThan(0);
});

test("verify fails with the last registry answer when the version never appears", async () => {
  const registry = fakeRegistry(Number.POSITIVE_INFINITY, new Uint8Array());
  const spy = pollSpy();
  let message = "";
  try {
    await waitForTarball("okmodel@0.11.3", registry.read, spy.options);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(registry.calls()).toBe(41);
  expect(spy.sleeps).toHaveLength(40);
  expect(message).toContain("did not answer after 41 attempts over 600 s");
  expect(message).toContain("E404");
  expect(message).toContain("(attempt 41)");
});

test("the poll stops at the first answer and keeps its own timing", async () => {
  const spy = pollSpy();
  const value = await pollRegistry("latest", async () => ({ ok: true, value: 7 }), spy.options);
  expect(value).toBe(7);
  expect(spy.sleeps).toEqual([]);
  const quick = pollSpy();
  const exhausted = await pollRegistry("latest", async () => ({ ok: false, detail: "" }), {
    ...quick.options,
    intervalMs: 10_000,
    budgetMs: 30_000,
  }).catch((error: unknown) => error);
  expect((exhausted as Error).message).toContain("after 4 attempts over 30 s");
  expect(quick.logs[0]).toBe("[latest] attempt 1/4: (empty answer)");
});

test("verify takes a record, a release commit, and a wait flag", () => {
  expect(parseVerifyArgs([])).toEqual({ wait: false });
  expect(parseVerifyArgs(["--recorded", "r.json", "--commit", SHA, "--wait"])).toEqual({
    recorded: "r.json",
    commit: SHA,
    wait: true,
  });
  expect(parseVerifyArgs(["--wait", "--recorded", "r.json"])).toEqual({
    recorded: "r.json",
    wait: true,
  });
  expect(parseVerifyArgs(["--commit", "abc123"])).toBeUndefined();
  expect(parseVerifyArgs(["--recorded"])).toBeUndefined();
  expect(parseVerifyArgs(["--recorded", "--wait"])).toBeUndefined();
  expect(parseVerifyArgs(["--wait", "--wait"])).toBeUndefined();
  expect(parseVerifyArgs(["--recorded", "a", "--recorded", "b"])).toBeUndefined();
  expect(parseVerifyArgs(["--other"])).toBeUndefined();
});

/** Records every command and answers the registry and GitHub from a script. */
function promoteHarness(options: {
  readonly latestReads?: readonly (string | undefined)[];
  readonly failOn?: string;
  readonly releaseExists?: boolean;
  readonly tagCommit?: string | undefined;
}): { deps: PromoteDeps; commands: string[]; notes: string[]; changelogReads: () => number } {
  const commands: string[] = [];
  const notes: string[] = [];
  let reads = 0;
  let changelogReads = 0;
  const deps: PromoteDeps = {
    run: async (argv) => {
      commands.push(argv.join(" "));
      if (options.failOn !== undefined && argv.join(" ").includes(options.failOn)) {
        return { code: 1, output: "boom" };
      }
      return { code: 0, output: "" };
    },
    readLatest: async () => {
      const answers = options.latestReads ?? ["0.11.3"];
      const answer = answers[Math.min(reads, answers.length - 1)];
      reads++;
      return answer;
    },
    releaseExists: async () => options.releaseExists ?? false,
    tagCommit: async () => ("tagCommit" in options ? options.tagCommit : SHA),
    changelog: () => {
      changelogReads++;
      return changelog("0.11.3", "- The notes.");
    },
    writeNotes: (text) => {
      notes.push(text);
      return "/tmp/notes.md";
    },
    poll: { intervalMs: 1, budgetMs: 2, sleep: async () => {}, log: () => {} },
  };
  return { deps, commands, notes, changelogReads: () => changelogReads };
}

test("promote moves latest for a stable version, then creates the release and checks the tag", async () => {
  const run = promoteHarness({ latestReads: [undefined, "0.11.2", "0.11.3"] });
  const lines = await promote({ version: "0.11.3", sha: SHA }, run.deps);
  expect(run.commands).toEqual([
    "npm dist-tag add okmodel@0.11.3 latest",
    `gh release create v0.11.3 --title v0.11.3 --target ${SHA} --notes-file /tmp/notes.md`,
  ]);
  expect(run.notes).toEqual(["- The notes.\n"]);
  expect(lines).toEqual([
    "latest reads 0.11.3.",
    `GitHub Release v0.11.3 created at ${SHA}.`,
    `Tag v0.11.3 peels to ${SHA}.`,
  ]);
  expect(distTagAddCommand("0.11.3")).toEqual([
    "npm",
    "dist-tag",
    "add",
    "okmodel@0.11.3",
    "latest",
  ]);
  expect(latestProblem("0.11.3", "0.11.2")).toBe("latest reads 0.11.2, not 0.11.3.");
  expect(latestProblem("0.11.3", undefined)).toBe("latest reads (none), not 0.11.3.");
  expect(LATEST_BUDGET_MS).toBe(300_000);
});

test("promote never touches latest for a prerelease", async () => {
  const run = promoteHarness({});
  const lines = await promote({ version: "0.12.0-next.1", sha: SHA }, run.deps);
  expect(run.commands).toEqual([
    `gh release create v0.12.0-next.1 --title v0.12.0-next.1 --target ${SHA} --prerelease --notes ${prereleaseNote("0.12.0-next.1")}`,
  ]);
  expect(run.commands.join("\n")).not.toContain("dist-tag");
  expect(run.changelogReads()).toBe(0);
  expect(run.notes).toEqual([]);
  expect(lines[0]).toBe("0.12.0-next.1 is a prerelease. latest is not moved.");
  expect(prereleaseNote("0.12.0-next.1")).not.toContain("\n");
});

test("promote leaves latest alone when the dist-tag step fails, and says so", async () => {
  const run = promoteHarness({ failOn: "dist-tag" });
  const error = await promote({ version: "0.11.3", sha: SHA }, run.deps).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PromoteError);
  const failure = error as PromoteError;
  expect(failure.latestMoved).toBe(false);
  expect(run.commands).toHaveLength(1);
  const summary = failureSummary("0.11.3", failure).join("\n");
  expect(summary).toContain("okmodel@0.11.3 stays on the `next` dist-tag. `latest` is unchanged.");
  expect(summary).toContain("Re-run failed jobs");
});

test("promote reports a latest that does not read the version, and a failed release", async () => {
  const stuck = promoteHarness({ latestReads: ["0.11.2"] });
  const stuckError = (await promote({ version: "0.11.3", sha: SHA }, stuck.deps).catch(
    (e: unknown) => e,
  )) as PromoteError;
  expect(stuckError.message).toContain("latest reads 0.11.2, not 0.11.3.");
  expect(stuckError.latestMoved).toBe(true);
  expect(stuck.commands).toHaveLength(1);

  const noRelease = promoteHarness({ failOn: "gh release create" });
  const releaseError = (await promote({ version: "0.11.3", sha: SHA }, noRelease.deps).catch(
    (e: unknown) => e,
  )) as PromoteError;
  expect(releaseError.latestMoved).toBe(true);
  expect(failureSummary("0.11.3", releaseError).join("\n")).toContain(
    "`latest` was moved to 0.11.3 before the failure",
  );

  const prerelease = promoteHarness({ failOn: "gh release create" });
  const preError = (await promote({ version: "0.12.0-next.1", sha: SHA }, prerelease.deps).catch(
    (e: unknown) => e,
  )) as PromoteError;
  expect(preError.latestMoved).toBe(false);
});

test("promote refuses a tag that does not peel to the release commit", async () => {
  for (const tagCommit of [OTHER, undefined]) {
    const run = promoteHarness({ tagCommit });
    const error = (await promote({ version: "0.11.3", sha: SHA }, run.deps).catch(
      (e: unknown) => e,
    )) as PromoteError;
    expect(error).toBeInstanceOf(PromoteError);
    expect(error.message).toContain("Tag v0.11.3 points at");
    expect(error.message).toContain(`not the QA'd commit ${SHA}`);
  }
});

test("a promote run again accepts the release an earlier try created", async () => {
  const run = promoteHarness({ releaseExists: true });
  const lines = await promote({ version: "0.11.3", sha: SHA }, run.deps);
  expect(run.commands).toEqual(["npm dist-tag add okmodel@0.11.3 latest"]);
  expect(lines).toContain("GitHub Release v0.11.3 already exists. Not creating it again.");
  const refused = await promote({ version: "latest", sha: SHA }, run.deps).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(PromoteError);
});

test("the GitHub Release is created at the release commit with the changelog notes", () => {
  expect(
    githubReleaseArgs({ version: "0.11.3", sha: SHA, prerelease: false, notesPath: "n.md" }),
  ).toEqual([
    "gh",
    "release",
    "create",
    "v0.11.3",
    "--title",
    "v0.11.3",
    "--target",
    SHA,
    "--notes-file",
    "n.md",
  ]);
  const pre = githubReleaseArgs({
    version: "0.12.0-next.1",
    sha: SHA,
    prerelease: true,
    notesPath: "",
  });
  expect(pre).toContain("--prerelease");
  expect(pre).toContain("--target");
  expect(pre).not.toContain("--notes-file");
});

function workflow(name: string): string {
  return readFileSync(join(root, ".github/workflows", name), "utf8");
}

test("release.yml has no push trigger and starts from one dispatch", () => {
  const yaml = workflow("release.yml");
  const parsed = Bun.YAML.parse(yaml) as { on: Record<string, unknown> };
  expect(Object.keys(parsed.on)).toEqual(["workflow_dispatch"]);
  expect(parsed.on.push).toBeUndefined();
  expect(releaseWorkflowProblems(yaml)).toEqual([]);
  const withPush = yaml.replace(
    "on:\n  workflow_dispatch:",
    'on:\n  push:\n    tags: ["v*"]\n  workflow_dispatch:',
  );
  expect(releaseWorkflowProblems(withPush)).toContain("the only trigger must be workflow_dispatch");
});

test("only publish and promote have id-token write, and only promote has contents write", () => {
  const parsed = Bun.YAML.parse(workflow("release.yml")) as {
    jobs: Record<string, { permissions?: Record<string, string>; environment?: string }>;
  };
  const oidc = Object.entries(parsed.jobs)
    .filter(([, job]) => job.permissions?.["id-token"] === "write")
    .map(([name]) => name);
  expect(oidc).toEqual(["publish", "promote"]);
  const writers = Object.entries(parsed.jobs)
    .filter(([, job]) => job.permissions?.contents === "write")
    .map(([name]) => name);
  expect(writers).toEqual(["promote"]);
  expect(parsed.jobs.publish?.environment).toBe("release");
  expect(parsed.jobs.promote?.environment).toBe("release");
  expect(parsed.jobs["after-merge"]?.permissions).toEqual({ contents: "read", actions: "write" });
  const yaml = workflow("release.yml");
  const widened = yaml.replace(
    "  build:\n    name: build / pack\n    needs: tag\n    runs-on: ubuntu-24.04\n",
    "  build:\n    name: build / pack\n    needs: tag\n    runs-on: ubuntu-24.04\n    permissions:\n      id-token: write\n      contents: write\n",
  );
  expect(widened).not.toBe(yaml);
  const problems = releaseWorkflowProblems(widened);
  expect(problems).toContain("build sets id-token");
  expect(problems).toContain("build has contents: write");
});

test("every release job checks out the release commit and runs after the guard", () => {
  const yaml = workflow("release.yml");
  expect(releaseWorkflowProblems(yaml.replace("ref: ${{ github.sha }}", "ref: main"))).toContain(
    "tag checks out something other than github.sha",
  );
  expect(
    releaseWorkflowProblems(
      yaml.replace(
        "  build:\n    name: build / pack\n    needs: tag\n",
        "  build:\n    name: build / pack\n",
      ),
    ),
  ).toContain("build does not run after the tag job");
  expect(releaseWorkflowProblems(yaml.replace("needs: [tag, gate]", "needs: [tag]"))).toContain(
    "publish job does not need gate",
  );
  expect(
    releaseWorkflowProblems(
      yaml.replace(
        "run: bun ./scripts/publish-npm.ts ./packed/okmodel.tgz",
        "run: npm publish ./packed/okmodel.tgz",
      ),
    ),
  ).toContain("the workflow runs npm publish itself instead of scripts/publish-npm.ts");
  expect(releaseWorkflowProblems(yaml.replace(/^ {2}after-merge:/m, "  suite:"))).toContain(
    "release has its own suite job. Before release runs it",
  );
});

test("after-merge.yml runs by hand and is called", () => {
  const yaml = workflow("after-merge.yml");
  expect(afterMergeWorkflowProblems(yaml)).toEqual([]);
  const parsed = Bun.YAML.parse(yaml) as { on: Record<string, unknown> };
  expect(Object.keys(parsed.on).sort()).toEqual(["workflow_call", "workflow_dispatch"]);
  expect(afterMergeWorkflowProblems(yaml.replace("  workflow_call:\n", ""))).toEqual([
    "after-merge has no workflow_call",
  ]);
  expect(afterMergeWorkflowProblems(yaml.replace("  workflow_dispatch:\n", ""))).toEqual([
    "after-merge has no workflow_dispatch",
  ]);
});

test("the called workflows keep the permissions release grants", () => {
  // The caller grants contents: read and actions: write. A called job may ask for no more.
  const allowed = new Set(["contents:read", "actions:read", "actions:write"]);
  for (const name of [
    "after-merge.yml",
    "postgres-suite.yml",
    "postgres-tarball.yml",
    "windows.yml",
  ]) {
    const parsed = Bun.YAML.parse(workflow(name)) as {
      permissions?: Record<string, string>;
      jobs: Record<string, { permissions?: Record<string, string> }>;
    };
    const blocks = [
      parsed.permissions,
      ...Object.values(parsed.jobs).map((job) => job.permissions),
    ];
    for (const block of blocks) {
      for (const [scope, level] of Object.entries(block ?? {})) {
        expect(allowed.has(`${scope}:${level}`), `${name} ${scope}: ${level}`).toBe(true);
      }
    }
  }
});

/**
 * @param files - Paths and text inside the archive
 * @returns Gzip tarball bytes
 */
async function fixtureTarball(files: Readonly<Record<string, string>>): Promise<Uint8Array> {
  const dir = mkdtempSync(join(tmpdir(), "okm-flow-fixture-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      const abs = join(dir, path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    }
    const out = join(dir, "fixture.tgz");
    const proc = Bun.spawn(["tar", "-czf", out, "-C", dir, "package"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    return new Uint8Array(readFileSync(out));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function recordOf(
  bytes: Uint8Array,
): Promise<Awaited<ReturnType<typeof writeReleaseRecord>>> {
  const dir = mkdtempSync(join(tmpdir(), "okm-flow-record-"));
  try {
    const tarball = join(dir, "okmodel.tgz");
    writeFileSync(tarball, bytes);
    return await writeReleaseRecord(tarball, join(dir, "release-record.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
