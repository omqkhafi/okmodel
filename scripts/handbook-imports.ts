/**
 * Points handbook imports at this checkout.
 *
 * The fence scan itself lives in `site/lib/handbook-fences.ts` so the site
 * can use it without pulling in `node:fs`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Package export mapped to the TypeScript source it publishes.
 *
 * Longer specifiers come first so `okmodel/pg/pglite` is replaced before
 * `okmodel/pg`.
 *
 * @param root - Repository root
 */
export function packageSourceImports(root: string): readonly (readonly [string, string])[] {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    exports: Record<string, { import?: string }>;
  };
  const pairs: (readonly [string, string])[] = [];
  for (const [key, value] of Object.entries(manifest.exports)) {
    if (key === "." || value.import === undefined) continue;
    const relative = value.import.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts");
    const path = join(root, relative);
    if (!existsSync(path)) continue;
    const specifier = key === "." ? "okmodel" : `okmodel/${key.replace(/^\.\//, "")}`;
    pairs.push([specifier, path]);
  }
  pairs.sort((left, right) => right[0].length - left[0].length);
  return pairs;
}
