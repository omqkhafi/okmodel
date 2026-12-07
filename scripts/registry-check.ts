/**
 * No public entry may fill a module-level registry when it is imported.
 *
 * Before 0.12 `okmodel/validate` called `addSchemaHook` and `addSchemaExtension`
 * on import, so what `schema()` returned depended on which entries a program
 * had imported and in what order. This check runs the same program in separate
 * processes: one imports nothing, one imports every entry in package order, one
 * in reverse, and one per entry alone. Every run builds the same schema, and the
 * schema must be the same each time: the same own keys, the same hooks, the same
 * model keys. A banned-names scan reads the built package and the source for the
 * helpers that were removed.
 *
 *   bun ./scripts/registry-check.ts
 *
 * Run `bun run build` first.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { repoRoot } from "./root.js";

/** Helpers removed in 0.12. None may appear in the built package or in `src`. */
export const BANNED_NAMES = [
  "addSchemaHook",
  "addSchemaExtension",
  "registeredHooks",
  "registeredExtensions",
  "SchemaExtras",
  "WithExtras",
  "preloadValidation",
  "armValidation",
] as const;

/** What one probe process printed. */
type Outcome = {
  readonly keys: readonly string[];
  readonly hooks: readonly string[];
  readonly model: readonly string[];
  readonly skipped: readonly string[];
};

/**
 * Runs the probe in a fresh process.
 *
 * @param root - Repository root, where `scripts/registry-probe.ts` is
 * @param dist - The built package directory
 * @param entries - Entries to import before the schema is built
 * @returns What the probe printed
 */
async function probe(root: string, dist: string, entries: readonly string[]): Promise<Outcome> {
  const child = Bun.spawn(
    [process.execPath, join(root, "scripts/registry-probe.ts"), dist, ...entries],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_OPTIONS: "" } },
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  const line = out.trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(line) as Outcome;
  } catch {
    throw new Error(`registry probe printed no result for [${entries.join(", ")}]: ${err}`);
  }
}

/**
 * The files of the package's public entries, as paths under `dist` without the extension.
 *
 * @param manifest - A parsed `package.json`
 * @returns One path per `exports` key that has an `import` file
 */
export function entryFiles(manifest: { readonly exports?: Record<string, unknown> }): string[] {
  const found: string[] = [];
  for (const target of Object.values(manifest.exports ?? {})) {
    const file = (target as { readonly import?: unknown }).import;
    if (typeof file !== "string" || !file.startsWith("./dist/")) continue;
    found.push(file.slice("./dist/".length).replace(/\.js$/, ""));
  }
  return found;
}

const same = (a: Outcome, b: Outcome): boolean =>
  JSON.stringify([a.keys, a.hooks, a.model]) === JSON.stringify([b.keys, b.hooks, b.model]);

/**
 * Runs the import-order check.
 *
 * @param root - Repository root, or a copy of it
 * @param dist - The built package directory
 * @param entries - Public entries, as paths under `dist`
 * @returns One sentence per difference. Empty when no entry changed what `schema()` returns
 */
export async function importOrderFindings(
  root: string,
  dist: string,
  entries: readonly string[],
): Promise<string[]> {
  const findings: string[] = [];
  const bare = await probe(root, dist, []);
  const orders: [string, readonly string[]][] = [
    ["every entry in package order", entries],
    ["every entry in reverse order", [...entries].reverse()],
    ...entries.map((entry): [string, readonly string[]] => [`${entry} alone`, [entry]]),
  ];
  const runs = await Promise.all(orders.map(([, list]) => probe(root, dist, list)));
  runs.forEach((run, index) => {
    if (same(bare, run)) return;
    const [label] = orders[index] as [string, readonly string[]];
    findings.push(
      `importing ${label} changes what schema() returns: keys ${JSON.stringify(run.keys)} against ${JSON.stringify(bare.keys)}, hooks ${JSON.stringify(run.hooks)} against ${JSON.stringify(bare.hooks)}.`,
    );
  });
  return findings;
}

function* walk(directory: string, extension: RegExp): Generator<string> {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) yield* walk(path, extension);
    else if (extension.test(name)) yield path;
  }
}

/**
 * Finds a removed helper's name in the built package or in `src`.
 *
 * @param root - Repository root
 * @returns One sentence per file and name
 */
export function bannedNameFindings(root: string): string[] {
  const findings: string[] = [];
  for (const [folder, extension] of [
    ["dist", /\.(?:js|d\.ts)$/],
    ["src", /\.ts$/],
  ] as const) {
    const base = join(root, folder);
    if (!existsSync(base)) continue;
    for (const file of walk(base, extension)) {
      const text = readFileSync(file, "utf8");
      for (const name of BANNED_NAMES) {
        if (new RegExp(`\\b${name}\\b`).test(text)) {
          findings.push(`${relative(root, file)} names ${name}, which was removed.`);
        }
      }
    }
  }
  return findings;
}

if (import.meta.main) {
  const root = repoRoot();
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const found = [
    ...(await importOrderFindings(root, join(root, "dist"), entryFiles(manifest))),
    ...bannedNameFindings(root),
  ];
  for (const line of found) console.error(`registry-check: ${line}`);
  console.log(`registry-check: ${found.length} problem(s)`);
  process.exit(found.length === 0 ? 0 : 1);
}
