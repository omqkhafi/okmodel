/**
 * Compiles marked schema fences into the Run worker.
 *
 * The worker and the PGlite files land in `site/public/docs-run`, which is
 * not committed. The content-hashed worker URL is written to
 * `site/lib/run-worker-url.gen.ts` (also gitignored) so `dev` does not dirty
 * the tracked tree. A page loads the worker only after Run is pressed. The
 * scratch checker is replaced with a stub so `postgres` stays out of the
 * bundle.
 */

import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

import { isListedRun, RUN_FENCES } from "../../scripts/docs-run/examples";
import { packageSourceImports } from "../../scripts/handbook-imports";
import { markedRunFences, rewritePackageImports } from "../lib/handbook-fences";
import { repoRoot, siteRoot } from "../lib/repo";

const ASSETS = ["pglite.wasm", "pglite.data", "initdb.wasm"] as const;

/**
 * Node built-ins PGlite 0.6 calls from `ENVIRONMENT_IS_NODE`.
 *
 * The Run worker is a browser bundle. Those calls never run there.
 */
const NODE_BUILTINS = [
  "node:child_process",
  "node:crypto",
  "node:fs",
  "node:module",
  "node:net",
  "node:path",
  "node:tls",
  "node:url",
] as const;

/**
 * Writes the worker bundle and the wasm files.
 */
async function prepare(): Promise<void> {
  const root = repoRoot();
  const site = siteRoot();
  const cache = join(root, ".cache/docs-run");
  const out = join(site, "public/docs-run");
  rmSync(cache, { recursive: true, force: true });
  mkdirSync(cache, { recursive: true });
  const imports = packageSourceImports(root);
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const page of schemaPages(join(site, "content/docs"))) {
    const text = readFileSync(page.path, "utf8");
    for (const fence of markedRunFences(text, page.rel)) {
      if (!isListedRun(page.rel, fence.title)) {
        throw new Error(`${page.rel} marks ${fence.title}, which is not a Run example.`);
      }
      const body = rewritePackageImports(fence.body, imports);
      writeFileSync(join(cache, `${fence.id}.ts`), body.endsWith("\n") ? body : `${body}\n`);
      ids.push(fence.id);
      seen.add(`${page.rel}\0${fence.title}`);
    }
  }
  for (const fence of RUN_FENCES) {
    if (!seen.has(`${fence.page}\0${fence.title}`)) {
      throw new Error(`${fence.page} is a Run example and its ${fence.title} fence has no run flag.`);
    }
  }
  if (ids.length !== RUN_FENCES.length) {
    throw new Error(`expected ${String(RUN_FENCES.length)} Run examples, found ${String(ids.length)}.`);
  }

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const stub = join(root, "scripts/docs-run/scratch-stub.ts");
  const dist = join(site, "node_modules/@electric-sql/pglite/dist");
  const pglite = join(dist, "index.js");
  const hashedAssets = new Map(ASSETS.map((name) => [name, hashedAssetName(join(dist, name), name)]));
  const built = await Bun.build({
    entrypoints: [join(root, "scripts/docs-run/worker.ts")],
    outdir: out,
    target: "browser",
    format: "esm",
    splitting: true,
    minify: true,
    naming: {
      entry: "worker-[hash].[ext]",
      chunk: "[name]-[hash].[ext]",
      asset: "[name]-[hash].[ext]",
    },
    plugins: [
      {
        name: "docs-run",
        setup(build) {
          build.onResolve({ filter: /scratch-check\.js$/ }, () => ({ path: stub }));
          build.onResolve({ filter: /^@electric-sql\/pglite$/ }, () => ({ path: pglite }));
          build.onLoad({ filter: /[/\\]asset-sizes\.ts$/ }, () => ({
            contents: assetSizesSource(hashedAssets, dist),
            loader: "ts",
          }));
          build.onLoad({ filter: /[/\\]docs-run[/\\]registry\.ts$/ }, () => ({
            contents: registrySource(ids),
            loader: "ts",
          }));
          build.onLoad({ filter: /[/\\]pglite[/\\]dist[/\\].*\.js$/ }, ({ path }) => ({
            contents: stripNodeBuiltins(rewriteAssetNames(readFileSync(path, "utf8"), hashedAssets)),
            loader: "js",
          }));
        },
      },
    ],
  });
  if (!built.success) {
    const detail = built.logs.map((log) => log.message).join("\n");
    throw new Error(detail.length === 0 ? "The Run worker failed to bundle." : detail);
  }
  const javascript = built.outputs.filter((file) => file.path.endsWith(".js"));
  const text = javascript.map((file) => readFileSync(file.path, "utf8")).join("\n");
  for (const [name, hashed] of hashedAssets) {
    if (text.includes(name)) throw new Error(`The Run worker bundle still references ${name}.`);
    if (!text.includes(hashed)) throw new Error(`The Run worker bundle does not reference ${hashed}.`);
  }
  for (const banned of ["node:tls", "node:fs", "node:net", "node:child_process"]) {
    if (text.includes(banned)) throw new Error(`The Run worker bundle references ${banned}.`);
  }
  for (const name of ASSETS) cpSync(join(dist, name), join(out, hashedAssets.get(name) ?? name));
  const entry = built.outputs.find((file) => file.kind === "entry-point");
  if (entry === undefined) throw new Error("The Run worker bundle has no entry.");
  for (const file of readdirSync(out)) {
    if (!/-[A-Za-z0-9_]{8,}\.[A-Za-z0-9]+$/.test(file)) {
      throw new Error(`Run output ${file} has no content hash.`);
    }
  }
  writeFileSync(
    join(site, "lib/run-worker-url.gen.ts"),
    `/**\n * Generated by \`site/scripts/docs-run-prepare.ts\`. Not committed.\n */\nexport const RUN_WORKER_URL = ${JSON.stringify(`/docs-run/${basename(entry.path)}`)};\n`,
  );
}

/**
 * Schema pages, in path order.
 *
 * @param docs - `site/content/docs`
 */
function schemaPages(docs: string): { readonly rel: string; readonly path: string }[] {
  const schema = join(docs, "schema");
  const found: { rel: string; path: string }[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!name.endsWith(".mdx")) continue;
      found.push({ rel: `schema/${relative(schema, path).replaceAll("\\", "/")}`, path });
    }
  };
  walk(schema);
  found.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  return found;
}

/**
 * The registry the bundle loads instead of the typecheck stub.
 *
 * @param ids - Compiled example ids
 */
function registrySource(ids: readonly string[]): string {
  const cases = ids
    .map((id) => `    case ${JSON.stringify(id)}: return import(${JSON.stringify(`../../.cache/docs-run/${id}.ts`)});`)
    .join("\n");
  return `export async function loadExample(id: string): Promise<Record<string, unknown>> {\n  switch (id) {\n${cases}\n    default: throw new Error("This example is not on the page.");\n  }\n}\n`;
}

/**
 * The module the worker reads to know how big each database file is.
 *
 * @param names - Original name to hashed name
 * @param dist - The PGlite distribution folder
 */
function assetSizesSource(names: ReadonlyMap<string, string>, dist: string): string {
  const sizes: Record<string, number> = {};
  for (const [name, hashed] of names) sizes[hashed] = statSync(join(dist, name)).size;
  return `export const RUN_ASSET_BYTES: Readonly<Record<string, number>> = ${JSON.stringify(sizes)};\n`;
}

/**
 * Content-hashed asset name, `pglite-1a2b3c4d.wasm`.
 *
 * @param path - The file in the PGlite package
 * @param name - The name PGlite fetches
 */
function hashedAssetName(path: string, name: string): string {
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 8);
  const dot = name.lastIndexOf(".");
  return `${name.slice(0, dot)}-${hash}${name.slice(dot)}`;
}

/**
 * Points PGlite's runtime fetches at the hashed files.
 *
 * @param source - One PGlite distribution file
 * @param names - Original name to hashed name
 */
function rewriteAssetNames(source: string, names: ReadonlyMap<string, string>): string {
  let next = source;
  for (const [name, hashed] of names) next = next.replaceAll(name, hashed);
  return next;
}

/**
 * Replaces Node built-in calls in one PGlite file with a throw.
 *
 * PGlite 0.6 keeps `require("node:fs")` and `import("node:module")` inside
 * `ENVIRONMENT_IS_NODE`. The browser branch loads the wasm files with `fetch`.
 *
 * @param source - One PGlite distribution file
 * @returns The same file, with those calls removed when present
 */
function stripNodeBuiltins(source: string): string {
  let next = source;
  let stripped = false;
  for (const name of NODE_BUILTINS) {
    const quoted = JSON.stringify(name);
    const required = `require(${quoted})`;
    const imported = `import(${quoted})`;
    if (!next.includes(required) && !next.includes(imported)) continue;
    stripped = true;
    next = next.replaceAll(required, "okmNodeBuiltin()");
    next = next.replaceAll(imported, "okmNodeBuiltin()");
  }
  if (!stripped) return source;
  return `function okmNodeBuiltin(){throw new Error("PGlite's Node filesystem is not available in this page.")}\n${next}`;
}

await prepare();
