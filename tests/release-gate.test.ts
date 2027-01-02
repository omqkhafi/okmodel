/**
 * The Docker suite discovers every test file, and the release workflow waits for it.
 */

import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { POSTGRES_VERSIONS } from "../packages/harness/src/version.js";
import { POSTGRES_SHARDS } from "../scripts/ci-postgres-shards.js";
import { docsConstants } from "../scripts/docs-support.js";
import { renderCompatibility, supportSentence } from "../scripts/compatibility.js";
import { ensurePackedDocs } from "../scripts/docs-pack.js";
import { verifyVersions } from "../scripts/verify.js";
import { changelogReleaseNotes } from "../scripts/github-release.js";
import {
  ATTEMPTS,
  WAIT_MS,
  provenanceCommitProblem,
  publishedInstallArgs,
  publishedPackageProblem,
} from "../scripts/npm-smoke.js";
import {
  POSTGRES_EXCLUSIONS,
  POSTGRES_KNOWN_FAILURES,
  discoverTestFiles,
  postgresSuitePlan,
} from "../scripts/postgres-suite.js";
import {
  NPM_FLOOR,
  NODE_FLOOR,
  publishCommand,
  readPackedVersion,
  versionBelow,
} from "../scripts/publish-npm.js";
import {
  afterMergeWorkflowProblems,
  releaseWorkflowProblems,
} from "../scripts/release-workflow.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();

test("the postgres suite runs every test file except the named omissions", () => {
  const discovered = discoverTestFiles(root);
  expect(discovered.length).toBeGreaterThan(0);
  expect(discovered).toContain("tests/migrate-pg.test.ts");
  expect(discovered).toContain("tests/quickstart.test.ts");
  expect(discovered).toContain("scripts/bump-version.test.ts");
  expect(discovered.some((file) => file.startsWith("examples/"))).toBe(false);
  for (const item of POSTGRES_EXCLUSIONS) {
    expect(item.reason.trim().length).toBeGreaterThan(0);
    expect(discovered, item.file).toContain(item.file);
  }
  for (const item of POSTGRES_KNOWN_FAILURES) {
    expect(item.reason.trim().length).toBeGreaterThan(0);
    expect(item.versions.length).toBeGreaterThan(0);
    expect(discovered, item.file).toContain(item.file);
    for (const version of item.versions) {
      expect(POSTGRES_VERSIONS).toContain(version);
    }
  }
  const excluded = new Set(POSTGRES_EXCLUSIONS.map((item) => item.file));
  for (const version of POSTGRES_VERSIONS) {
    const plan = postgresSuitePlan(root, version);
    const known = new Set(
      POSTGRES_KNOWN_FAILURES.filter((item) => item.versions.includes(version)).map(
        (item) => item.file,
      ),
    );
    expect(plan.known.map((item) => item.file)).toEqual([...known]);
    for (const file of discovered) {
      const runs = plan.run.includes(file);
      if (excluded.has(file) || known.has(file)) expect(runs).toBe(false);
      else expect(runs).toBe(true);
    }
  }
});

test("compatibility names the supported majors", () => {
  ensurePackedDocs(root);
  const sentence = supportSentence();
  const constants = docsConstants(root);
  expect(sentence).toContain(constants.supportPhrase);
  expect(constants.testedMajors.map(String).join(",")).toBe([...POSTGRES_VERSIONS].join(","));
  const committed = readFileSync(join(root, "docs/compatibility.md"), "utf8");
  expect(committed).toContain(sentence);
  expect(renderCompatibility([])).toContain(sentence);
});

test("changelog release notes are the version section", () => {
  const notes = changelogReleaseNotes(
    "## Unreleased\n\n## v0.1.1 — 2026-10-03\n\n- One\n\n## v0.1.0 — 2026-10-03\n\n- Older\n",
    "0.1.1",
  );
  expect(notes).toBe("- One\n");
  const shipped = changelogReleaseNotes(readFileSync(join(root, "changelog.md"), "utf8"), "0.1.1");
  expect(shipped).toContain("Supported Postgres majors are 15, 16, 17, and 18.");
  expect(shipped.startsWith("## v")).toBe(false);
});

test("publish uses an explicit path and always the next tag", () => {
  const expected = [
    "npm",
    "publish",
    "./packed/okmodel.tgz",
    "--access",
    "public",
    "--provenance",
    "--tag",
    "next",
  ];
  expect(publishCommand("./packed/okmodel.tgz")).toEqual(expected);
  expect(() => publishCommand("packed/okmodel.tgz")).toThrow(/git shorthand/);
  expect(NPM_FLOOR).toBe("11.21.0");
  expect(versionBelow("11.20.9", NPM_FLOOR)).toBe(true);
  expect(versionBelow("11.21.0", NPM_FLOOR)).toBe(false);
  expect(versionBelow("12.2.3", NPM_FLOOR)).toBe(false);
  expect(versionBelow("22.13.1", NODE_FLOOR)).toBe(true);
  expect(versionBelow("22.14.0", NODE_FLOOR)).toBe(false);
  expect(versionBelow("24.0.0", NODE_FLOOR)).toBe(false);
});

test("the published version is read from the tarball, not the checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-publish-"));
  try {
    const pkg = join(dir, "package");
    mkdirSync(pkg);
    writeFileSync(
      join(pkg, "package.json"),
      `${JSON.stringify({ name: "okmodel", version: "0.10.0-next.4" })}\n`,
    );
    const tarball = join(dir, "okmodel.tgz");
    const packed = Bun.spawnSync(["tar", "-czf", tarball, "-C", dir, "package"]);
    expect(packed.exitCode).toBe(0);
    expect(readPackedVersion(tarball)).toBe("0.10.0-next.4");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the release workflow is SHA-pinned and scopes publish permissions", () => {
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  expect(releaseWorkflowProblems(release)).toEqual([]);
  const dependabot = readFileSync(join(root, ".github/dependabot.yml"), "utf8");
  expect(dependabot).toContain("package-ecosystem: github-actions");
});

test("npm smoke waits out registry processing and skips bun's manifest cache", () => {
  expect((ATTEMPTS - 1) * WAIT_MS).toBeGreaterThanOrEqual(15 * 60 * 1000);
  expect(publishedInstallArgs("0.8.0")).toEqual([
    "bun",
    "add",
    "--no-cache",
    "okmodel@0.8.0",
    "postgres",
  ]);
});

test("published package problem names a missing version and missing provenance", () => {
  expect(publishedPackageProblem({ version: "0.1.0" }, "0.1.1")).toContain("0.1.0");
  expect(publishedPackageProblem({ version: "0.1.1" }, "0.1.1")).toContain("provenance");
  expect(
    publishedPackageProblem(
      {
        version: "0.1.1",
        "dist.attestations": { provenance: { predicateType: "https://slsa.dev/provenance/v1" } },
      },
      "0.1.1",
    ),
  ).toBeUndefined();
  expect(
    publishedPackageProblem(
      {
        version: "0.1.1",
        dist: { attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } },
      },
      "0.1.1",
    ),
  ).toBeUndefined();
});

test("published provenance must record the QA'd commit", () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  expect(provenanceCommitProblem(provenanceDocument([sha]), sha)).toBeUndefined();
  expect(provenanceCommitProblem(provenanceDocument([sha.toUpperCase()]), sha)).toBeUndefined();
  expect(provenanceCommitProblem(provenanceDocument([other]), sha)).toBe(
    `provenance records commit ${other}, not the QA'd commit ${sha}`,
  );
  expect(provenanceCommitProblem(provenanceDocument([sha, other]), sha)).toContain(other);
  expect(provenanceCommitProblem(provenanceDocument([]), sha)).toBe(
    "provenance does not record a git commit",
  );
  expect(provenanceCommitProblem({ attestations: [] }, sha)).toBe(
    "provenance attestation is missing",
  );
  expect(provenanceCommitProblem({}, sha)).toBe(
    "npm attestations response is not an attestations document",
  );
  expect(provenanceCommitProblem(provenanceDocument([sha]), "abc")).toContain("40-hex");
  expect(provenanceCommitProblem(provenanceDocument([sha], true), sha)).toBeUndefined();
});

test("the release workflow guards the dispatch before any build", () => {
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  expect(release).toContain("workflow_dispatch:");
  expect(release).not.toMatch(/^ {2}push:/m);
  expect(release).not.toContain("tags:");
  expect(release).not.toContain("inputs.commit");
  expect(release).not.toContain("pull_request_target");
  expect(release).toContain("ref: ${{ github.sha }}");
  const guard = release.indexOf("bun ./scripts/release-ref.ts");
  const build = release.indexOf("run: bun run build");
  expect(guard).toBeGreaterThan(-1);
  expect(build).toBeGreaterThan(guard);
});

test("the site deploys only after a successful release of a stable tag", () => {
  const yaml = readFileSync(join(root, ".github/workflows/deploy-site.yml"), "utf8");
  expect(yaml).toContain("workflows: [Release]");
  expect(yaml).toContain("types: [completed]");
  expect(yaml).toContain("workflow_dispatch:");
  expect(yaml).toContain("required: true");
  expect(yaml).toContain("github.event_name == 'workflow_dispatch' ||");
  expect(yaml).toContain("github.event.workflow_run.conclusion == 'success' &&");
  expect(yaml).toContain(
    "github.event.workflow_run.head_repository.full_name == github.repository",
  );
  expect(yaml).toContain("group: deploy-site");
  expect(yaml).toContain("cancel-in-progress: false");
  expect(yaml).toContain("permissions: {}");
  expect(yaml).toContain("contents: read");
  expect(yaml).toContain("packages: write");
  expect(yaml).not.toContain("contents: write");
  expect(yaml.match(/secrets\.\w+/g)).toEqual(["secrets.DOKPLOY_API_KEY"]);
  expect(yaml).toContain("bun ./scripts/deploy-ref.ts");
  expect(yaml).toContain("bun ./scripts/deploy-ref.ts --confirm");
  expect(yaml).toContain("DEPLOY_HEAD_SHA: ${{ github.event.workflow_run.head_sha }}");
  expect(yaml).not.toContain("head_branch");
  expect(yaml.match(/if: steps\.release\.outputs\.deploy == 'true'/g)).toHaveLength(3);
  expect(yaml.match(/&& vars\.DOKPLOY_APP_ID != ''/g)).toHaveLength(2);
  expect(readFileSync(join(root, ".bun-version"), "utf8").trim()).toBe("1.5.0");
  expect(yaml).toContain(".bun-version");
  expect(yaml).toContain("bun-version-file: .bun-version");
  expect(yaml).toContain(".bun-version is missing or empty");
  expect(yaml).not.toContain("steps.bun-pin.outputs.version");
  expect(yaml).toContain("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1");
  expect(yaml).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2");
  expect(yaml).not.toContain("type: choice");
  expect(yaml).not.toContain("inputs.target");
  expect(yaml).not.toContain("--preview-url");
  expect(yaml).not.toContain("bunx vercel");
  expect(yaml).not.toContain("VERCEL_");
  expect(yaml).not.toContain("git push");
  expect(yaml).not.toContain("refs/heads/release");
  expect(yaml).toContain('docker push "$IMAGE:$VERSION"');
  expect(yaml).toContain('docker push "$IMAGE:latest"');
  expect(yaml.split("\n").filter((line) => line.includes("permissions:"))).toEqual([
    "permissions: {}",
    "    permissions:",
  ]);
  const dockerfile = readFileSync(join(root, "site/Dockerfile"), "utf8");
  expect(dockerfile).toContain("ARG BUN_VERSION=1.5.0\n");
  expect(yaml).not.toMatch(/^environment:/m);
  const deployRef = readFileSync(join(root, "scripts/deploy-ref.ts"), "utf8");
  expect(deployRef).toContain("releaseRefProblem");
  expect(deployRef).toContain("site/lib/site-identity.ts");
  expect(deployRef).toContain("declaredSiteOrigin");
  expect(deployRef).not.toContain("preview-url");
  expect(deployRef).not.toContain("DEPLOY_JSON");
  const vercel = JSON.parse(readFileSync(join(root, "site/vercel.json"), "utf8")) as unknown;
  // Only the git gate and the one cache rule for the browser runner's assets.
  expect(vercel).toEqual({
    git: { deploymentEnabled: { "**": false, release: true } },
    headers: [
      {
        source: "/docs-run/(.*)",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ],
  });
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  expect(release).not.toContain("deploy-site");
});

// GitHub blocks `pull_request_target` in a public repository (2026-12-02). The
// run ends in `startup_failure` with no job, which no workflow linter reports.
test("no workflow uses pull_request_target, and a title edit starts CI", () => {
  const folder = join(root, ".github/workflows");
  for (const name of readdirSync(folder)) {
    const yaml = readFileSync(join(folder, name), "utf8");
    // The event as an `on:` key or list item. A comment may name it.
    expect({
      name,
      blocked: /^[^#\n]*\bpull_request_target\b/m.test(yaml),
    }).toEqual({ name, blocked: false });
  }
  const ci = readFileSync(join(folder, "ci.yml"), "utf8");
  expect(ci).toContain("types: [opened, synchronize, reopened, edited, labeled]");
  const pull = ci.slice(ci.indexOf("  pull:\n"), ci.indexOf("  suite:\n"));
  expect(pull).not.toMatch(/^ {4}if:/m);
  expect(pull).toContain("bun ./scripts/pr-lint.ts");
  expect(pull).toContain("bun ./scripts/pr-labels.ts");
  // A fork's token cannot write labels: the lint runs, both label steps do not.
  expect(pull.match(/head\.repo\.full_name == github\.repository/g)).toHaveLength(2);
});

test("workflows pin third-party actions and release waits for the matrix", () => {
  const workflows = readdirSync(join(root, ".github/workflows")).filter((name) =>
    name.endsWith(".yml"),
  );
  expect(workflows).toContain("postgres-suite.yml");
  expect(workflows).toContain("postgres-tarball.yml");
  expect(workflows).toContain("release.yml");
  for (const name of workflows) {
    const yaml = readFileSync(join(root, ".github/workflows", name), "utf8");
    expect(unpinnedActions(yaml), name).toEqual([]);
  }
  const suite = readFileSync(join(root, ".github/workflows/postgres-suite.yml"), "utf8");
  const tarball = readFileSync(join(root, ".github/workflows/postgres-tarball.yml"), "utf8");
  expect(suite).toContain("bun ./scripts/postgres-suite.ts");
  expect(suite).not.toContain("tests/harness.test.ts");
  expect(suite).toContain("fromJSON(inputs.versions)");
  expect(tarball).toContain("bun ./scripts/tarball-smoke.ts");
  expect(tarball).toContain("fromJSON(inputs.versions)");
  expect(tarball).toContain("OKMODEL_TARBALL");
  expect(tarball).toContain("inputs.tarball_artifact");
  expect(matrixVersions(suite)).toEqual([]);
  expect(matrixVersions(tarball)).toEqual([]);
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  expect(release).toContain("group: release");
  expect(release).toContain("cancel-in-progress: false");
  expect(release).toContain("uses: ./.github/workflows/after-merge.yml");
  expect(release).not.toContain("uses: ./.github/workflows/postgres-suite.yml");
  expect(release).toContain("uses: ./.github/workflows/postgres-tarball.yml");
  expect(release).toContain("needs: tag");
  expect(release).toContain("name: publish / npm");
  const releaseRef = release.indexOf("bun ./scripts/release-ref.ts");
  const gate = release.indexOf("uses: ./.github/workflows/after-merge.yml");
  expect(releaseRef).toBeGreaterThan(-1);
  expect(releaseRef).toBeLessThan(gate);
  expect(release.indexOf("bun ./scripts/release-ref.ts", releaseRef + 1)).toBe(-1);
  expect(release).toContain("tarball_artifact: release-tarball");
  expect(release).toContain("bun ./scripts/publish-npm.ts ./packed/okmodel.tgz");
  expect(release).toContain("environment: release");
  expect(release).toContain("bun ./scripts/release-promote.ts");
  expect(release).toContain("name: verify / published");
  expect(release).toContain("needs: [tag, publish]");
  expect(release).toContain("bun ./scripts/verify-release.ts");
  expect(release).toContain("--recorded");
  expect(release).toContain("name: release-record");
  expect(release).toContain("GITHUB_STEP_SUMMARY");
  expect(release).toContain("bun pm pack");
  const publishAt = release.indexOf("name: publish / npm");
  const verifyAt = release.indexOf("--recorded");
  expect(publishAt).toBeGreaterThan(-1);
  expect(verifyAt).toBeGreaterThan(publishAt);
  expect(
    afterMergeWorkflowProblems(
      readFileSync(join(root, ".github/workflows/after-merge.yml"), "utf8"),
    ),
  ).toEqual([]);
  expect(release).not.toContain("bun ./scripts/npm-smoke.ts");
  expect(jsonVersionLists(release, "versions")).toEqual([[...POSTGRES_VERSIONS]]);
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const after = readFileSync(join(root, ".github/workflows/after-merge.yml"), "utf8");
  expect(ci).toContain("uses: ./.github/workflows/postgres-suite.yml");
  expect(ci).not.toContain("postgres-tarball.yml");
  expect(ci).toContain("versions: '[\"18\"]'");
  expect(ci).toContain("name: lint / pull request");
  expect(ci).not.toContain("tests/harness.test.ts");
  expect(ci).not.toMatch(/push:\n {4}branches:\n {6}- main\n/);
  expect(ci).toContain("pull_request:");
  expect(ci).toContain("types: [opened, synchronize, reopened, edited, labeled]");
  expect(ci).toContain(
    "${{ github.event.action != 'edited' && (github.event.action != 'labeled' || github.event.label.name == 'ci: full') }}",
  );
  expect(ci).toContain("ci-${{ github.event.pull_request.number }}");
  expect(ci).toContain("bun ./scripts/ci-gate-mirror.ts");
  expect(ci).toContain("TITLE_RESULT: ${{ needs.pull.result }}");
  expect(ci).not.toContain("upload-artifact");
  expect(ci).not.toContain("download-dist");
  // Every `bun test` in a workflow names its timeout: bunfig's `[test]` timeout is not read.
  for (const name of readdirSync(join(root, ".github/workflows"))) {
    const yaml = readFileSync(join(root, ".github/workflows", name), "utf8");
    for (const line of yaml.split("\n")) {
      if (line.trimStart().startsWith("#") || !/\bbun (?:run )?test\b(?!:)/.test(line)) continue;
      expect(line, name).toContain("--timeout 30000");
    }
  }
  expect(ci).toContain('git show "$base:.bun-version"');
  const pullJob = ci.slice(ci.indexOf("name: lint / pull request"));
  expect(pullJob).toContain('git show "$base:.bun-version"');
  expect(pullJob).toContain("base .bun-version is missing or empty");
  expect(ci).toMatch(/name: gate \/ check[\s\S]*?if: \$\{\{ always\(\) && !cancelled\(\) \}\}/);
  expect(ci).toContain("bun ./scripts/ci-gate.ts");
  const docsLoopJob = ci.slice(ci.indexOf("  docsloop:\n"), ci.indexOf("  lifecycle:\n"));
  expect(docsLoopJob).toContain("name: docs loop / 18");
  expect(docsLoopJob).toContain("needs.changes.outputs.docsloop == 'true'");
  expect(docsLoopJob).toContain("timeout-minutes:");
  expect(docsLoopJob).toContain("run: bun test --timeout 30000 tests/docs-examples-pg.test.ts");
  expect(docsLoopJob).toContain('POSTGRES_VERSION: "18"');
  expect(docsLoopJob).not.toContain("needs.suite");
  expect(ci).toContain("name: package / tarball");
  expect(ci).toContain("bun run pack-contract");
  // A pull request runs the files its plan selected, and Before release runs every file.
  expect(ci).toContain("bun test --timeout 30000 --parallel");
  expect(ci).toContain("matrix.files");
  expect(ci).not.toContain("--changed=");
  expect(ci).toContain("bun ./scripts/size-report.ts");
  expect(after).toContain("bun run size");
  expect(after).toContain("workflow_dispatch:");
  expect(after).toContain("workflow_call:");
  expect(after).not.toMatch(/^ {2}push:\n/m);
  expect(after).not.toContain("cron:");
  expect(after).toContain("uses: ./.github/workflows/postgres-suite.yml");
  expect(after).toContain("uses: ./.github/workflows/postgres-tarball.yml");
  expect(after).not.toContain("name: gate / issue");
  expect(after).not.toContain("issues: write");
  const prMeta = readFileSync(join(root, ".github/workflows/pr-meta.yml"), "utf8");
  expect(prMeta).not.toContain("synchronize");
  expect(prMeta).not.toContain("opened");
  expect(prMeta).not.toContain("milestoned");
  expect(prMeta).toContain("bun ./scripts/pr-labels.ts");
  expect(prMeta).toContain("bun-version-file: .bun-version");
  expect(prMeta).toContain(".bun-version is missing or empty");
  expect(prMeta).not.toContain("head.sha");
  expect(prMeta).not.toContain("steps.bun-pin.outputs.version");
  expect(suite).toContain("fail-fast: false");
  // The docs loop runs in the suite workflow, on every major a caller passes.
  const docsJob = suite.slice(suite.indexOf("\n  docs:\n"), suite.indexOf("\n  floors:\n"));
  expect(docsJob).toContain("version: ${{ fromJSON(inputs.versions) }}");
  expect(docsJob).toContain('shard: ["1/2", "2/2"]');
  expect(docsJob).toContain("run: bun test --timeout 30000 tests/docs-examples-pg.test.ts");
  expect(docsJob).toContain("OKM_DOCS_SHARD: ${{ matrix.shard }}");
  expect(suite).toContain("bun ./scripts/postgres-suite.ts --shard");
  expect(suite).toContain("bun ./scripts/pooler-proof.ts");
  expect(suite).toContain("docker pull");
  const setupBun = readFileSync(join(root, ".github/actions/setup-bun/action.yml"), "utf8");
  expect(setupBun).toContain("actions/cache@caa296126883cff596d87d8935842f9db880ef25");
  expect(unpinnedActions(setupBun)).toEqual([]);
  for (const shard of POSTGRES_SHARDS) {
    expect(suite).toContain(`- ${shard}\n`);
  }
  expect(after).toContain("name: test / ${{ matrix.group }}");
  expect(after).toContain("bun ./scripts/ci-test-groups.ts --matrix");
  expect(after).toContain("fromJSON(needs.changes.outputs.source)");
  expect(after).toContain("fromJSON(needs.changes.outputs.built)");
  const checks = ci.slice(ci.indexOf("  static:\n"), ci.indexOf("  test:\n"));
  // Each check runs after an earlier one failed, so one push shows every problem.
  const runs = checks.match(/^ {8}run: /gm)?.length ?? 0;
  expect(runs).toBe(17);
  expect(checks.match(/^ {8}if: \$\{\{ !cancelled\(\) && steps\./gm)).toHaveLength(runs + 1);
  expect(after).toContain("name: runtimes / portable");
  expect(after).toContain("name: temporal / node ${{ matrix.node }}");
  expect(after).toContain("name: package / checks");
  expect(ci).toContain("name: gate / check");
  expect(after).toContain("name: attest / measure");
  const checkScript = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: { check: string };
  };
  const covered = `${ci}\n${after}`;
  for (const part of checkScript.scripts.check.split(" && ")) {
    expect(covered, part).toContain(part);
  }
  expect(jsonVersionLists(after, "versions")).toEqual([
    [...POSTGRES_VERSIONS],
    [...POSTGRES_VERSIONS],
  ]);
  expect(existsSync(join(root, ".github/workflows/weekly.yml"))).toBe(false);
});

/**
 * The first argument of every `npm publish <target>` in a workflow that is not a flag.
 *
 * npm reads a target such as `packed/okmodel.tgz` as the git shorthand `user/repo` and tries
 * to clone `github.com/packed/okmodel.tgz`. Only a target that starts with `./` or `/` is a file.
 *
 * @param yaml - Workflow text
 * @returns Targets that are neither an explicit relative path nor an absolute path
 */
function bareNpmPublishTargets(yaml: string): readonly string[] {
  const bare: string[] = [];
  for (const line of yaml.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    for (const match of line.matchAll(/\bnpm(?:[ \t]+stage)?[ \t]+publish[ \t]+([^\s]+)/g)) {
      const target = match[1] ?? "";
      if (target.startsWith("-") || target.startsWith("./") || target.startsWith("/")) continue;
      bare.push(target);
    }
  }
  return bare;
}

test("npm publish is given the tarball by explicit path, never a bare name", () => {
  for (const name of readdirSync(join(root, ".github/workflows")).filter((file) =>
    file.endsWith(".yml"),
  )) {
    const yaml = readFileSync(join(root, ".github/workflows", name), "utf8");
    expect(bareNpmPublishTargets(yaml), name).toEqual([]);
  }
  // The guard itself: the form that failed release run 37264007346 is caught.
  expect(bareNpmPublishTargets("run: npm publish packed/okmodel.tgz --access public")).toEqual([
    "packed/okmodel.tgz",
  ]);
  expect(bareNpmPublishTargets("run: npm publish ./packed/okmodel.tgz --access public")).toEqual(
    [],
  );
  expect(bareNpmPublishTargets("run: npm publish /tmp/okmodel.tgz")).toEqual([]);
  expect(bareNpmPublishTargets("run: npm publish --access public")).toEqual([]);
  expect(bareNpmPublishTargets("run: npm stage publish packed/okmodel.tgz")).toEqual([
    "packed/okmodel.tgz",
  ]);
  expect(bareNpmPublishTargets("run: npm stage publish ./packed/okmodel.tgz --provenance")).toEqual(
    [],
  );
});

test("every job that runs bun run check sets up Node the way the runtimes job does", () => {
  const after = readFileSync(join(root, ".github/workflows/after-merge.yml"), "utf8");
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  expect(checkSetupProblems(after, after)).toEqual([]);
  expect(checkSetupProblems(release, after)).toEqual([]);
  expect(checkJobs(release)).toEqual([]);
});

test("the setup guard names a check job without Node, or with Node after Check", () => {
  const after = readFileSync(join(root, ".github/workflows/after-merge.yml"), "utf8");
  const noNode = ["jobs:", "  publish:", "    steps:", "      - run: bun run check"].join("\n");
  expect(checkSetupProblems(noNode, after)).toEqual([
    "publish: runs bun run check without setup-node 22 before it, as the runtimes job has",
  ]);
  const late = [
    "jobs:",
    "  publish:",
    "    steps:",
    "      - run: bun run check",
    "      - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0",
    "        with:",
    "          node-version: 22",
  ].join("\n");
  expect(checkSetupProblems(late, after)).toEqual([
    "publish: runs bun run check without setup-node 22 before it, as the runtimes job has",
  ]);
});

test("verify runs one version unless --all", () => {
  expect(verifyVersions([], {})).toEqual(["17"]);
  expect(verifyVersions([], { POSTGRES_VERSION: "16" })).toEqual(["16"]);
  expect(verifyVersions(["--all"], { POSTGRES_VERSION: "16" })).toEqual([...POSTGRES_VERSIONS]);
  expect(verifyVersions(["--", "--all"], {})).toEqual([...POSTGRES_VERSIONS]);
  expect(() => verifyVersions(["--nope"], {})).toThrow(/Usage/);
  expect(() => verifyVersions([], { POSTGRES_VERSION: "nope" })).toThrow(/outside 15/);
  const lines: string[] = [];
  const write = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((part) => String(part)).join(" "));
  };
  try {
    expect(verifyVersions([], { POSTGRES_VERSION: "20" })).toEqual(["20"]);
  } finally {
    console.error = write;
  }
  expect(lines).toEqual(["Postgres 20 is outside the tested range 15 to 19; running it."]);
});

/**
 * An attestations document whose SLSA statement records `commits`.
 *
 * @param commits - `gitCommit` digests to put in the statement
 * @param withPublish - Also include the npm publish attestation, which has no git commit
 * @returns The document `provenanceCommitProblem` reads
 */
function provenanceDocument(commits: readonly string[], withPublish = false): unknown {
  const statement = {
    predicate: {
      buildDefinition: {
        resolvedDependencies: commits.map((gitCommit) => ({ digest: { gitCommit } })),
      },
    },
  };
  const payload = Buffer.from(JSON.stringify(statement), "utf8").toString("base64");
  const attestations: unknown[] = [];
  if (withPublish) {
    attestations.push({
      predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
    });
  }
  attestations.push({
    predicateType: "https://slsa.dev/provenance/v1",
    bundle: { dsseEnvelope: { payload } },
  });
  return { attestations };
}

function unpinnedActions(yaml: string): readonly string[] {
  const problems: string[] = [];
  for (const match of yaml.matchAll(/^\s*uses:\s*(\S+)/gm)) {
    const uses = match[1];
    if (uses === undefined || uses.startsWith("./")) continue;
    if (/@[0-9a-f]{40}$/.test(uses)) continue;
    problems.push(uses);
  }
  return problems;
}

function jsonVersionLists(yaml: string, key: string): readonly (readonly string[])[] {
  const found: string[][] = [];
  for (const match of yaml.matchAll(new RegExp(`${key}:\\s*'(\\[[^']*\\])'`, "g"))) {
    const body = match[1];
    if (body === undefined) continue;
    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      throw new Error(`${key} is not a string list`);
    }
    found.push(parsed);
  }
  if (found.length === 0) throw new Error(`missing ${key}`);
  return found;
}

function matrixVersions(yaml: string): readonly (readonly string[])[] {
  const lists: string[][] = [];
  for (const match of yaml.matchAll(/version:\s*\[([^\]]+)\]/g)) {
    const body = match[1] ?? "";
    lists.push(
      body
        .split(",")
        .map((item) => item.trim().replaceAll('"', ""))
        .filter((item) => item.length > 0),
    );
  }
  return lists;
}

interface WorkflowStep {
  readonly uses?: string;
  readonly run?: string;
  readonly with?: Record<string, unknown>;
}

/** The `[job name, steps]` pairs of a workflow file that run `bun run check`. */
function checkJobs(yaml: string): readonly (readonly [string, readonly WorkflowStep[]])[] {
  const parsed: unknown = Bun.YAML.parse(yaml);
  const jobs = isRecord(parsed) && isRecord(parsed.jobs) ? parsed.jobs : {};
  const found: [string, readonly WorkflowStep[]][] = [];
  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    const steps = job.steps.filter(isRecord) as WorkflowStep[];
    if (steps.some((step) => step.run?.trim() === "bun run check")) found.push([name, steps]);
  }
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Step positions of `bun run check` and the steps before it. */
function stepsBeforeCheck(steps: readonly WorkflowStep[]): readonly WorkflowStep[] {
  return steps.slice(
    0,
    steps.findIndex((step) => step.run?.trim() === "bun run check"),
  );
}

/**
 * The `node-version` of the job that runs `bun run test:runtimes`.
 *
 * @param reference - Workflow text, `ci.yml` in the guard
 * @returns That job's last setup-node version, when the job exists
 */
function runtimesNodeVersion(reference: string): string | undefined {
  const parsed: unknown = Bun.YAML.parse(reference);
  const jobs = isRecord(parsed) && isRecord(parsed.jobs) ? parsed.jobs : {};
  for (const job of Object.values(jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    const steps = job.steps.filter(isRecord) as WorkflowStep[];
    if (steps.some((step) => step.run?.includes("bun run test:runtimes"))) {
      return nodeVersion(steps);
    }
  }
  return undefined;
}

/** The `node-version` of the last setup-node step in a job. */
function nodeVersion(steps: readonly WorkflowStep[]): string | undefined {
  const setups = steps.filter((step) => step.uses?.includes("actions/setup-node@"));
  const version = setups[setups.length - 1]?.with?.["node-version"];
  return typeof version === "string" || typeof version === "number" ? String(version) : undefined;
}

/** The `node-version` of the last setup-node step before `bun run check`. */
function nodeBeforeCheck(steps: readonly WorkflowStep[]): string | undefined {
  const setups = stepsBeforeCheck(steps).filter((step) =>
    step.uses?.includes("actions/setup-node@"),
  );
  const version = setups[setups.length - 1]?.with?.["node-version"];
  return typeof version === "string" || typeof version === "number" ? String(version) : undefined;
}

/**
 * Problems for jobs in `workflow` that run `bun run check` without the Node
 * version that `reference` (ci.yml) uses on the runtimes job.
 */
function checkSetupProblems(workflow: string, reference: string): readonly string[] {
  const expectedNode = runtimesNodeVersion(reference);
  if (expectedNode === undefined) return ["reference workflow has no runtimes setup-node"];
  const problems: string[] = [];
  for (const [name, steps] of checkJobs(workflow)) {
    if (nodeBeforeCheck(steps) !== expectedNode) {
      problems.push(
        `${name}: runs bun run check without setup-node ${expectedNode} before it, as the runtimes job has`,
      );
    }
  }
  return problems;
}
