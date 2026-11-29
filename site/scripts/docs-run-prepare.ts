/**
 * Compiles marked schema fences into the Run worker.
 *
 * The worker and the PGlite files land in `site/public/docs-run`, which is
 * not committed. A page loads them only after Run is pressed. The scratch
 * checker is replaced with a stub so `postgres` stays out of the bundle.
 */

import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { isListedRun, RUN_FENCES } from "../../scripts/docs-run/examples";
import { packageSourceImports } from "../../scripts/handbook-imports";
import { markedRunFences, rewritePackageImports } from "../lib/handbook-fences";
import { repoRoot, siteRoot } from "../lib/repo";

const ASSETS = ["pglite.wasm", "pglite.data", "initdb.wasm"] as const;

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
  const pglite = join(site, "node_modules/@electric-sql/pglite/dist/index.js");
  const built = await Bun.build({
    entrypoints: [join(root, "scripts/docs-run/worker.ts")],
    outdir: out,
    target: "browser",
    format: "esm",
    splitting: true,
    minify: true,
    naming: {
      entry: "worker.js",
      chunk: "[name]-[hash].[ext]",
      asset: "[name]-[hash].[ext]",
    },
    plugins: [
      {
        name: "docs-run",
        setup(build) {
          build.onResolve({ filter: /scratch-check\.js$/ }, () => ({ path: stub }));
          build.onResolve({ filter: /^@electric-sql\/pglite$/ }, () => ({ path: pglite }));
          build.onLoad({ filter: /[/\\]registry\.ts$/ }, () => ({
            contents: registrySource(ids),
            loader: "ts",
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
  if (!text.includes("pglite.wasm")) {
    throw new Error("The Run worker bundle does not reference pglite.wasm.");
  }
  for (const banned of ["node:tls", "node:fs", "node:net", "node:child_process"]) {
    if (text.includes(banned)) throw new Error(`The Run worker bundle references ${banned}.`);
  }
  const dist = join(site, "node_modules/@electric-sql/pglite/dist");
  for (const name of ASSETS) cpSync(join(dist, name), join(out, name));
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

await prepare();
