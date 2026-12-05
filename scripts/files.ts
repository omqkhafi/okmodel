import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Lists `.ts` and `.tsx` files under `root`, skipping declaration files.
 */
export function listTypeScriptFiles(root: string): readonly string[] {
  const files: string[] = [];
  walk(root, files);
  return files;
}

function walk(dir: string, files: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") {
      continue;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(path, files);
      continue;
    }
    if (entry.isFile() && isTypeScriptFile(entry.name)) {
      files.push(path);
    }
  }
}

function isTypeScriptFile(name: string): boolean {
  return (name.endsWith(".ts") || name.endsWith(".tsx")) && !name.endsWith(".d.ts");
}

/**
 * Resolves a relative import specifier to a source file.
 *
 * A `.js` specifier maps to `.ts` or `.tsx`, and a directory to its `index.ts`.
 *
 * @param fromFile - File that contains the import
 * @param specifier - Relative specifier
 * @returns The absolute path, or undefined when no file matches
 */
export function resolveRelative(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base];
  if (base.endsWith(".js")) {
    const withoutJs = base.slice(0, -3);
    candidates.push(`${withoutJs}.ts`, `${withoutJs}.tsx`, join(withoutJs, "index.ts"));
  }
  candidates.push(`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx"));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
}
