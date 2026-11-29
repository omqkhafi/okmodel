/**
 * Docs sidebar. The tree comes from `meta.json`. Every folder is opened flat,
 * and a folder that carries its own separators replaces the parent label.
 * Schema becomes Tables and columns, Types, and the rest. The sidebar assigns
 * the numbers. Page URLs stay on their folders, which is what `llms.txt`
 * keys on. `/docs` itself is omitted; the header tab already opens it.
 */

"use client";

import { BranchIcon, GithubMark, SearchIcon } from "@/components/chrome/icons";
import { ThemeButton } from "@/components/chrome/theme-button";
import { cn } from "@/lib/cn";
import { gitConfig } from "@/lib/shared";
import { useSearchContext } from "@fumadocs/base-ui/contexts/search";
import type * as PageTree from "fumadocs-core/page-tree";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMemo, type ReactNode } from "react";

/** A leading `4. ` written into an older separator. The sidebar renumbers. */
const NUMBERED_LABEL = /^\d+\.\s*/;

/**
 * Pages of a folder, index first, without listing the index twice.
 *
 * @param node - Folder node
 */
function sectionPages(node: PageTree.Folder): PageTree.Node[] {
  const pages: PageTree.Node[] = [];
  if (node.index) pages.push(node.index);
  for (const child of node.children) {
    if (node.index && child.type === "page" && child.url === node.index.url) continue;
    pages.push(child);
  }
  return pages;
}

/**
 * Replace every folder with its pages, including folders nested inside one.
 *
 * @param nodes - Siblings
 */
function explodeFolders(nodes: readonly PageTree.Node[]): PageTree.Node[] {
  const out: PageTree.Node[] = [];
  for (const node of nodes) {
    if (node.type === "folder") out.push(...explodeFolders(sectionPages(node)));
    else out.push(node);
  }
  return out;
}

/**
 * Separator text without a leftover number.
 *
 * @param name - Separator name
 */
function separatorLabel(name: ReactNode): string {
  if (typeof name !== "string") return "";
  return name.replace(NUMBERED_LABEL, "").trim();
}

/**
 * Drop a separator that opens no pages. A label immediately followed by
 * another label is the parent folder name, and the inner label replaces it.
 *
 * @param nodes - Exploded siblings
 */
function dropEmptySeparators(nodes: readonly PageTree.Node[]): PageTree.Node[] {
  const out: PageTree.Node[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node === undefined) continue;
    if (node.type !== "separator") {
      out.push(node);
      continue;
    }
    const label = separatorLabel(node.name);
    const next = nodes[index + 1];
    if (label.length === 0 || next === undefined || next.type === "separator") continue;
    out.push({ ...node, name: label });
  }
  return out;
}

/**
 * Number the remaining labels in order.
 *
 * @param nodes - Siblings with plain separator names
 */
function renumberSeparators(nodes: readonly PageTree.Node[]): PageTree.Node[] {
  let count = 0;
  return nodes.map((node) => {
    if (node.type !== "separator" || typeof node.name !== "string") return node;
    count += 1;
    return { ...node, name: `${String(count)}. ${node.name}` };
  });
}

/**
 * Open every folder and number each label. Inner separators of a folder
 * become the labels, so one collapsible group does not hide its pages.
 *
 * @param tree - Fumadocs page tree
 */
export function flattenSectionFolders(tree: PageTree.Root): PageTree.Root {
  return { ...tree, children: renumberSeparators(dropEmptySeparators(explodeFolders(tree.children))) };
}

/**
 * Whether a URL is the current page.
 *
 * @param url - Candidate URL
 * @param pathname - Current pathname
 */
function isUrlActive(url: string, pathname: string): boolean {
  return pathname === url;
}

/**
 * One page row.
 *
 * @param href - Page URL
 * @param active - Whether this is the current page
 * @param icon - Optional glyph from the page tree
 * @param onNavigate - Called after a click
 * @param children - Label
 */
function TreeLink({
  href,
  active,
  icon,
  onNavigate,
  children,
}: {
  href: string;
  active: boolean;
  icon?: ReactNode;
  onNavigate?: () => void;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      data-active={active || undefined}
      aria-current={active ? "page" : undefined}
      onClick={onNavigate}
      className={cn(
        "group relative flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] transition-colors duration-150",
        active
          ? "bg-fd-foreground/8 font-medium text-fd-foreground"
          : "text-fd-muted-foreground hover:bg-fd-foreground/4 hover:text-fd-foreground",
      )}
    >
      {icon ? (
        <span
          className={cn(
            "flex size-4 shrink-0 items-center justify-center [&>svg]:size-[14px]",
            active ? "text-fd-foreground opacity-100" : "text-fd-muted-foreground/70",
          )}
        >
          {icon}
        </span>
      ) : null}
      <span className="min-w-0 grow truncate">{children}</span>
    </Link>
  );
}

/**
 * Numbered section label with a hairline.
 *
 * @param name - Separator text, such as `01 Start`
 */
function TreeSeparator({ name }: { name?: ReactNode }) {
  if (!name) return <div className="mx-2 my-2.5 h-px bg-fd-foreground/5" />;
  return (
    <div className="mx-2 mt-4 mb-1.5 flex flex-row items-center gap-2 first:mt-1">
      <p className="font-mono text-[10px] font-medium tracking-[0.16em] text-fd-muted-foreground/75 uppercase select-none">
        {name}
      </p>
      <div className="h-px grow bg-fd-foreground/8" />
    </div>
  );
}

/**
 * Page-tree navigation shared by the sidebar and the mobile menu.
 *
 * @param tree - Fumadocs page tree root
 * @param onNavigate - Called after a link click
 */
export function DocsTreeNav({
  tree: rawTree,
  onNavigate,
}: {
  tree: PageTree.Root;
  onNavigate?: () => void;
}): ReactNode {
  const pathname = usePathname();
  const tree = useMemo(() => flattenSectionFolders(rawTree), [rawTree]);

  return (
    <div className="flex flex-col gap-0.5">
      {tree.children.map((node, index) => {
        if (node.type === "separator") {
          return <TreeSeparator key={`root-sep-${String(index)}`} name={node.name} />;
        }
        if (node.type !== "page" || node.url === "/docs") return null;
        return (
          <TreeLink
            key={node.url}
            href={node.url}
            active={isUrlActive(node.url, pathname)}
            icon={node.icon}
            onNavigate={onNavigate}
          >
            {node.name}
          </TreeLink>
        );
      })}
    </div>
  );
}

/**
 * Version row. The string is the root package version, inlined at build.
 * It stays so the sidebar can name the package version and open the changelog.
 */
function VersionRow() {
  const version = process.env.NEXT_PUBLIC_OKMODEL_VERSION ?? "";
  if (version.length === 0) return null;
  return (
    <Link
      href="/changelog"
      className="group/version flex w-full items-center gap-2 border-b border-fd-foreground/5 px-3.5 py-2 text-xs text-fd-muted-foreground transition-colors hover:bg-fd-foreground/3 hover:text-fd-foreground/80"
    >
      <BranchIcon className="size-3.5 shrink-0 opacity-55" />
      <span className="truncate font-mono text-xs">v{version}</span>
    </Link>
  );
}

/** Search row. The form works without JavaScript. The button opens the dialog. */
function SearchRow() {
  const { setOpenSearch } = useSearchContext();
  return (
    <form action="/search" method="get" className="flex items-center gap-2 border-b border-fd-foreground/5 px-3.5 py-2">
      <label htmlFor="docs-search" className="sr-only">
        Search
      </label>
      <SearchIcon className="size-3.5 shrink-0 text-fd-muted-foreground opacity-55" />
      <input
        id="docs-search"
        name="q"
        type="search"
        placeholder="Search"
        className="w-full bg-transparent text-xs text-fd-foreground outline-none placeholder:text-fd-muted-foreground"
      />
      <button type="submit" className="text-xs text-fd-muted-foreground hover:text-fd-foreground">
        Search
      </button>
      <button
        type="button"
        aria-label="Open search"
        onClick={() => setOpenSearch(true)}
        className="text-[10px] text-fd-muted-foreground"
      >
        <kbd className="rounded border border-fd-foreground/10 px-1.5 py-0.5 font-mono">&#8984;K</kbd>
      </button>
    </form>
  );
}

/**
 * Fixed docs sidebar: version, search, page tree, repository, theme.
 *
 * @param tree - Fumadocs page tree root
 */
export function DocsSidebar({ tree }: { tree: PageTree.Root }) {
  return (
    <aside className="docs-sidebar">
      <VersionRow />
      <SearchRow />
      <nav aria-label="Documentation" className="docs-sidebar-scroll flex-1 overflow-x-hidden overflow-y-auto px-2.5 py-2">
        <DocsTreeNav tree={tree} />
      </nav>
      <div className="flex items-center gap-1 border-t border-fd-foreground/5 p-2 text-fd-muted-foreground">
        <a
          href={`https://github.com/${gitConfig.user}/${gitConfig.repo}`}
          target="_blank"
          rel="noreferrer noopener"
          aria-label="GitHub repository"
          className="inline-flex size-8 items-center justify-center rounded-md transition-colors hover:bg-fd-foreground/5 hover:text-fd-foreground"
        >
          <GithubMark className="size-4" />
        </a>
        <ThemeButton className="ms-auto inline-flex size-8 items-center justify-center rounded-md text-fd-muted-foreground transition-colors hover:bg-fd-foreground/5 hover:text-fd-foreground" />
      </div>
    </aside>
  );
}
