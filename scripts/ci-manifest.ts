/**
 * What a change to a `package.json` or to `bun.lock` can change, read from its content.
 *
 * The file name says nothing: a release edits `version` alone, and a driver bump edits one range.
 * Anything this module cannot place starts every job.
 */

/** A file at the merge-base and at the head. `undefined` is a file that is not there. */
export interface ManifestText {
  readonly before: string | undefined;
  readonly after: string | undefined;
}

/** What the changed manifests can change. */
export interface ManifestEffect {
  /** A change this module cannot place: every job. */
  readonly everything: boolean;
  /** `files`, `bin`, or `exports` changed. */
  readonly pack: boolean;
  /** `exports` changed. */
  readonly exports: boolean;
  /** A field of the root `package.json` that the site shows changed. */
  readonly identity: boolean;
  /** Drivers whose declared range or locked version changed. */
  readonly drivers: ReadonlySet<string>;
  /** Drivers whose locked version changed, so the suite runs another one. */
  readonly locked: ReadonlySet<string>;
}

/** Each driver package, by the name of the floor driver it belongs to. */
export const DRIVER_PACKAGES: Readonly<Record<string, string>> = {
  postgres: "postgres",
  pg: "pg",
  "@neondatabase/serverless": "neon",
  "@electric-sql/pglite": "pglite",
  "@electric-sql/pglite-pgvector": "pglite",
  "@electric-sql/pglite-socket": "pglite",
};

/** Keys of the root `package.json` the site tests read. */
const SITE_KEYS: readonly string[] = ["version", "description", "license"];

/** `package.json` keys that start nothing else. */
const INERT_KEYS: ReadonlySet<string> = new Set([
  "version",
  "description",
  "keywords",
  "homepage",
  "bugs",
  "license",
  "author",
  "repository",
]);

const DEPENDENCY_KEYS: ReadonlySet<string> = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
]);

/**
 * Whether a changed path is read by content.
 *
 * @param path - Path from the repository root
 * @returns True for the root and workspace `package.json` files and `bun.lock`
 */
export function isManifest(path: string): boolean {
  return (
    path === "package.json" || path === "bun.lock" || /^packages\/[^/]+\/package\.json$/.test(path)
  );
}

interface Effect {
  everything: boolean;
  pack: boolean;
  exports: boolean;
  identity: boolean;
  drivers: Set<string>;
  locked: Set<string>;
}

/**
 * The effect of every changed manifest.
 *
 * @param paths - Changed manifest paths
 * @param texts - Their content. A path with no entry, or that cannot be read, starts everything
 * @returns What they can change
 */
export function manifestEffect(
  paths: readonly string[],
  texts: Readonly<Record<string, ManifestText>>,
): ManifestEffect {
  const effect: Effect = {
    everything: false,
    pack: false,
    exports: false,
    identity: false,
    drivers: new Set(),
    locked: new Set(),
  };
  for (const path of paths) {
    const text = texts[path];
    const before = parse(text?.before);
    const after = parse(text?.after);
    if (before === undefined || after === undefined) effect.everything = true;
    else if (path === "bun.lock") lockEffect(before, after, effect);
    else {
      packageEffect(before, after, effect);
      if (path === "package.json") {
        effect.identity = changedKeys(before, after).some((key) => SITE_KEYS.includes(key));
      }
    }
  }
  return effect;
}

function packageEffect(before: Json, after: Json, effect: Effect): void {
  for (const key of changedKeys(before, after)) {
    if (INERT_KEYS.has(key)) continue;
    if (key === "files" || key === "bin") effect.pack = true;
    else if (key === "exports") {
      effect.pack = true;
      effect.exports = true;
    } else if (DEPENDENCY_KEYS.has(key)) {
      for (const name of changedKeys(object(before[key]), object(after[key]))) {
        dependency(name, effect);
      }
    } else effect.everything = true;
  }
}

/** `bun.lock` records each workspace's ranges and one resolved entry per installed package. */
function lockEffect(before: Json, after: Json, effect: Effect): void {
  for (const key of changedKeys(before, after)) {
    if (key === "workspaces") {
      const [old, now] = [object(before[key]), object(after[key])];
      for (const name of changedKeys(old, now)) {
        if (old[name] === undefined || now[name] === undefined) effect.everything = true;
        // A workspace entry holds a `package.json`'s dependencies and its own name and version.
        else packageEffect(object(old[name]), object(now[name]), effect);
      }
    } else if (key === "packages") {
      for (const name of changedKeys(object(before[key]), object(after[key]))) {
        dependency(name, effect);
        const driver = DRIVER_PACKAGES[name];
        if (driver !== undefined) effect.locked.add(driver);
      }
    } else effect.everything = true;
  }
}

function dependency(name: string, effect: Effect): void {
  const driver = DRIVER_PACKAGES[name];
  if (driver === undefined) effect.everything = true;
  else effect.drivers.add(driver);
}

type Json = Readonly<Record<string, unknown>>;

/** A JSON object, with the trailing commas `bun.lock` has. */
function parse(text: string | undefined): Json | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = Bun.JSONC.parse(text);
    return typeof value === "object" && value !== null ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

function object(value: unknown): Json {
  return typeof value === "object" && value !== null ? (value as Json) : {};
}

function changedKeys(before: Json, after: Json): readonly string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
  );
}

/**
 * The version `bun.lock` installs for a package.
 *
 * @param lock - Text of `bun.lock`
 * @param name - Package name
 * @returns The version, or undefined when the package is not locked
 */
export function lockedVersion(lock: string, name: string): string | undefined {
  const entry = object(parse(lock)?.packages)[name];
  if (!Array.isArray(entry) || typeof entry[0] !== "string") return undefined;
  return entry[0].slice(entry[0].lastIndexOf("@") + 1);
}
