/**
 * The client-weight cuts: what the shell may not import, and the
 * reduced-motion rule.
 */

import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { siteRoot } from "./repo";

test("the client shell does not import the motion library, the icon barrel, or the static search index", () => {
  const banned = ["framer-motion", "lucide-react", "orama-static", "fumadocs-core/content/md"];
  const files = sourceFiles(join(siteRoot(), "components")).concat(sourceFiles(join(siteRoot(), "app")));
  const offenders: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const name of banned) {
      if (text.includes(name)) offenders.push(`${file} imports ${name}`);
    }
  }
  expect(offenders).toEqual([]);
});

test("motion is cut when the reader prefers reduced motion", () => {
  const css = readFileSync(join(siteRoot(), "app/global.css"), "utf8");
  expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  expect(css).toContain("transition: none");
  const topbar = readFileSync(join(siteRoot(), "components/chrome/topbar.tsx"), "utf8");
  expect(topbar).toContain("motion-reduce:transition-none");
});

/**
 * TypeScript sources under a directory.
 *
 * @param dir - Absolute directory
 */
function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      files.push(...sourceFiles(path));
      continue;
    }
    if (entry.endsWith(".ts") || entry.endsWith(".tsx")) files.push(path);
  }
  return files;
}
