/**
 * The sidebar opens every folder. A folder with its own separators replaces
 * the parent label, and the labels are numbered in order. Every page has an icon.
 */

import { expect, test } from "bun:test";
import type * as PageTree from "fumadocs-core/page-tree";

import { flattenSectionFolders } from "../components/chrome/docs-sidebar";
import { hasSidebarIcon } from "./sidebar-icons";
import { source } from "./source";

test("a folder's own separators replace the parent label and the numbers restart in order", () => {
  const tree = {
    name: "Docs",
    children: [
      { type: "page", name: "Documentation", url: "/docs" },
      { type: "separator", name: "1. Get started" },
      {
        type: "folder",
        name: "Get started",
        $id: "start",
        children: [{ type: "page", name: "Introduction", url: "/docs/start" }],
      },
      { type: "separator", name: "4. Schema" },
      {
        type: "folder",
        name: "Schema",
        $id: "schema",
        children: [
          { type: "separator", name: "Tables and columns" },
          { type: "page", name: "Tables", url: "/docs/schema/tables" },
          { type: "separator", name: "Types" },
          { type: "page", name: "Text", url: "/docs/schema/text-columns" },
        ],
      },
    ],
  } as PageTree.Root;

  const flat = flattenSectionFolders(tree);
  expect(flat.children.some((node) => node.type === "folder")).toBe(false);
  expect(
    flat.children.map((node) => {
      if (node.type === "page") return node.url;
      if (node.type === "separator") return node.name;
      return node.type;
    }),
  ).toEqual([
    "/docs",
    "1. Get started",
    "/docs/start",
    "2. Tables and columns",
    "/docs/schema/tables",
    "3. Types",
    "/docs/schema/text-columns",
  ]);
});

test("the handbook sidebar is a flat numbered list", () => {
  const flat = flattenSectionFolders(source.getPageTree());
  expect(flat.children.some((node) => node.type === "folder")).toBe(false);
  const labels = flat.children.flatMap((node) =>
    node.type === "separator" && typeof node.name === "string" ? [node.name] : [],
  );
  expect(labels).toEqual([
    "1. Get started",
    "2. Concepts",
    "3. Tables and columns",
    "4. Types",
    "5. Keys and constraints",
    "6. Security",
    "7. Code in the database",
    "8. Packs",
    "9. Physical layout",
    "10. Queries",
    "11. Migrations",
    "12. Operate",
    "13. Guides",
    "14. Config",
    "15. Frameworks",
    "16. AI Resources",
  ]);
  const urls = flat.children.flatMap((node) => (node.type === "page" ? [node.url] : []));
  expect(urls).toContain("/docs/schema/tables");
  expect(urls).toContain("/docs/schema/extensions");
  expect(urls).toContain("/docs/operate/connect");
  expect(urls).toContain("/docs/reference/cli");
  expect(urls).toContain("/docs/reference/cli/migrate");
  expect(urls).toContain("/docs/reference/environment-variables");
  const cli = urls.indexOf("/docs/reference/cli");
  const migrate = urls.indexOf("/docs/reference/cli/migrate");
  const action = urls.indexOf("/docs/reference/github-action");
  expect(cli).toBeGreaterThan(-1);
  expect(migrate).toBeGreaterThan(cli);
  expect(action).toBeGreaterThan(migrate);
});

test("every public page except the landing has a sidebar icon", () => {
  const missing = source
    .getPages()
    .map((page) => page.url)
    .filter((href) => href !== "/docs" && !hasSidebarIcon(href));
  expect(missing).toEqual([]);
});
