/**
 * Imports a project's own TypeScript files the way a bundler or Bun resolves them.
 *
 * Node resolves only the file a specifier names, so `import { notes } from "./tables"`
 * in a schema file fails there while Bun resolves it. The two runtimes now agree on
 * the two forms a TypeScript project writes without an extension: `./tables` for
 * `tables.ts`, and `./lib` for `lib/index.ts`. A `./tables.js` for a `tables.ts` stays
 * an error on Node, with the message `okm seed` already gives for it.
 */

import { existsSync, statSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Suffixes tried for a specifier that names no file, in order. */
const SUFFIXES = [".ts", ".mts", "/index.ts", "/index.mts"] as const;

let installed = false;

/**
 * Imports one project file, fresh on every call.
 *
 * @param path - Absolute path of the file
 * @returns The module namespace
 */
export async function importProjectFile(path: string): Promise<unknown> {
  installResolver();
  // import-once: allow user file, a variable path imported fresh on each call
  return import(`${pathToFileURL(path).href}?okm=${Date.now()}`);
}

/**
 * Adds the fallback to this process once. Bun needs none.
 *
 * The hook runs only after Node's own resolution fails, only for a relative
 * specifier, and never for a file under `node_modules`, so a package's missing
 * import still fails the way it does today.
 */
function installResolver(): void {
  if (installed || typeof Bun !== "undefined") return;
  installed = true;
  // A namespace read, not a named import: Bun has no `registerHooks` and a missing named
  // export is a link error there. Node 22.18, the floor, has it.
  const { registerHooks } = nodeModule;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const found = fallback(specifier, context.parentURL);
        if (found === undefined) throw error;
        return nextResolve(pathToFileURL(found).href, context);
      }
    },
  });
}

/**
 * Finds the TypeScript file a relative specifier means.
 *
 * @param specifier - Import specifier that Node could not resolve
 * @param parentURL - URL of the importing file
 * @returns Absolute path, or `undefined` when this is not a project-relative import
 */
function fallback(specifier: string, parentURL: string | undefined): string | undefined {
  if (parentURL === undefined || !parentURL.startsWith("file:")) return undefined;
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
  if (parentURL.includes("/node_modules/")) return undefined;
  const base = fileURLToPath(new URL(specifier, parentURL));
  for (const suffix of SUFFIXES) {
    if (isFile(`${base}${suffix}`)) return `${base}${suffix}`;
  }
  return undefined;
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}
