/**
 * Publishes the tested tarball with `npm publish`, always on the `next` tag.
 *
 * npm 11.21.0 or newer and Node 22.14.0 or newer are required. A stable
 * version is published on `next` too. The promote job moves `latest` only
 * after the published copy matches the release record. Provenance is
 * requested explicitly. The version is read from the tarball's
 * `package/package.json` and must equal the version the run releases. No npm
 * token is read. Trusted publishing supplies the OIDC token.
 *
 *   RELEASE_VERSION=0.11.3 bun ./scripts/publish-npm.ts ./packed/okmodel.tgz
 */

import { versionOnNpm } from "./release-registry.js";

/** Oldest npm that runs `npm dist-tag` under trusted publishing. */
export const NPM_FLOOR = "11.21.0";

/** Oldest Node that trusted publishing accepts. */
export const NODE_FLOOR = "22.14.0";

/** The dist-tag every release is published on. */
export const PUBLISH_TAG = "next";

/**
 * True when `actual` is older than `floor`.
 *
 * Numeric dot-separated prefixes are compared. A missing segment is zero.
 *
 * @param actual - Version the tool printed, such as `11.15.0`
 * @param floor - Minimum version, such as `11.15.0`
 * @returns True when `actual` is below `floor`
 */
export function versionBelow(actual: string, floor: string): boolean {
  const left = actual.trim().split(".");
  const right = floor.split(".");
  const width = Math.max(left.length, right.length);
  for (let index = 0; index < width; index++) {
    const part = left[index] ?? "0";
    const required = right[index] ?? "0";
    const have = Number.parseInt(part, 10);
    const need = Number.parseInt(required, 10);
    if (!Number.isInteger(have) || !Number.isInteger(need)) return true;
    if (have < need) return true;
    if (have > need) return false;
  }
  return false;
}

/**
 * Arguments for `npm publish` of one tarball.
 *
 * The tarball must be an explicit `./` or absolute path. npm treats a bare
 * path as a git shorthand. The tag is always `next`.
 *
 * @param tarball - Packed file, such as `./packed/okmodel.tgz`
 * @returns The argv, including `npm`
 */
export function publishCommand(tarball: string): readonly string[] {
  if (!tarball.startsWith("./") && !tarball.startsWith("/")) {
    throw new Error(
      `npm publish needs a path starting with ./ or /, not ${tarball}. A bare path is a git shorthand.`,
    );
  }
  return ["npm", "publish", tarball, "--access", "public", "--provenance", "--tag", PUBLISH_TAG];
}

/**
 * Refuses an npm token in the environment.
 *
 * @param env - Process environment
 * @returns The refusal, or undefined when neither token variable is set
 */
export function tokenProblem(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (env.NPM_TOKEN === undefined && env.NODE_AUTH_TOKEN === undefined) return undefined;
  return "Refusing to publish with an npm token. Trusted publishing uses OIDC.";
}

/**
 * Refuses a tarball whose version is not the version this run releases.
 *
 * @param packed - Version inside the tarball
 * @param expected - Version the guard passed
 * @returns The refusal, or undefined when they match
 */
export function packedVersionProblem(
  packed: string,
  expected: string | undefined,
): string | undefined {
  if (expected !== undefined && expected.length > 0 && packed === expected) return undefined;
  const shown = expected === undefined || expected.length === 0 ? "(unset)" : expected;
  return `Refusing to publish. The tarball is ${packed}, the release is ${shown}.`;
}

/**
 * `version` from `package/package.json` inside a packed tarball.
 *
 * The checkout manifest can differ from the tarball the publish job staged.
 * The tag follows the packed file.
 *
 * @param tarball - Packed file, such as `./packed/okmodel.tgz`
 * @returns The version string
 */
export function readPackedVersion(tarball: string): string {
  const proc = Bun.spawnSync(["tar", "-xOzf", tarball, "package/package.json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `could not read package/package.json from ${tarball}\n${proc.stderr.toString()}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(proc.stdout.toString());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${tarball} package.json is not valid JSON: ${message}`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || !("version" in parsed)) {
    throw new Error(`${tarball} package.json has no version`);
  }
  const version = parsed.version;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(`${tarball} package.json version is not a string`);
  }
  return version;
}

function toolVersion(command: string): string {
  const proc = Bun.spawnSync([command, "--version"], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`${command} --version failed\n${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

if (import.meta.main) {
  const refused = tokenProblem(process.env);
  if (refused !== undefined) {
    console.error(refused);
    process.exit(1);
  }
  const tarball = process.argv[2];
  if (tarball === undefined || tarball.length === 0) {
    console.error(
      "usage: RELEASE_VERSION=<version> bun ./scripts/publish-npm.ts ./packed/okmodel.tgz",
    );
    process.exit(1);
  }
  const node = process.versions.node;
  const npm = toolVersion("npm");
  if (versionBelow(node, NODE_FLOOR) || versionBelow(npm, NPM_FLOOR)) {
    console.error(
      `Refusing to publish. Need Node >= ${NODE_FLOOR} and npm >= ${NPM_FLOOR}. Have Node ${node} and npm ${npm}.`,
    );
    process.exit(1);
  }
  const version = readPackedVersion(tarball);
  const mismatch = packedVersionProblem(version, process.env.RELEASE_VERSION);
  if (mismatch !== undefined) {
    console.error(mismatch);
    process.exit(1);
  }
  // A re-run of a failed publish job. The guard refused a version that was on
  // npm before this run, so this copy came from an earlier try of this run.
  // The verify job compares it with the release record.
  if (await versionOnNpm(version)) {
    console.log(`okmodel@${version} is already on npm. Not publishing again. verify compares it.`);
    process.exit(0);
  }
  const args = publishCommand(tarball);
  const proc = Bun.spawnSync([...args], { stdout: "inherit", stderr: "inherit" });
  process.exit(proc.exitCode ?? 1);
}
