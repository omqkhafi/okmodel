"use client";

import {
  BotIcon,
  ClockIcon,
  ContrastIcon,
  EnterIcon,
  FileIcon,
  GithubMark,
  HashIcon,
  SearchIcon,
} from "@/components/chrome/icons";
import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  groupBySection,
  highlightParts,
  isErrorCodeHit,
  markdownPath,
  matchesLabel,
  matchLinks,
  parseRecent,
  parseSearchResults,
  pushRecent,
  RECENT_KEY,
  relevantResults,
  repoSearchHref,
  searchPageHref,
  SITE_LINKS,
  START_LINKS,
  THEME_KEYWORDS,
  type PaletteLink,
  type PaletteTarget,
  type RecentPage,
} from "@/lib/search-palette";
import type { SearchResult } from "@/lib/search-docs";
import { useSearchContext } from "@fumadocs/base-ui/contexts/search";
import { useTheme } from "@fumadocs/base-ui/provider/base";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";

/**
 * Search dialog props passed by the Fumadocs provider.
 */
interface SearchDialogProps {
  /** Whether the dialog is open. */
  readonly open: boolean;
  /** Open or close the dialog. */
  readonly onOpenChange: (open: boolean) => void;
}

/** Milliseconds the palette waits after a keystroke before it asks the API. */
const DEBOUNCE_MS = 120;

/** What one row does and how it looks. */
interface Row {
  /** Unique `cmdk` value. */
  readonly value: string;
  readonly title: string;
  readonly hint: string;
  readonly icon: ReactNode;
  /** Small label after the title. */
  readonly tag?: string;
  /** The handbook hit behind the row, when there is one. */
  readonly hit?: SearchResult;
  readonly onSelect: () => void;
}

/** A labelled run of rows. */
interface Section {
  readonly heading: string;
  readonly rows: readonly Row[];
}

/** Where a query's results stand. */
interface SearchState {
  /** The term the results answer. Empty before the first answer. */
  readonly term: string;
  readonly results: readonly SearchResult[];
  readonly failed: boolean;
}

/**
 * Handbook search palette. Hits come from `/api/search`, so the dialog ships
 * no index and no markdown parser. The list is ranked on the server, which is
 * why `cmdk` does not filter again.
 *
 * @param props - Open state from the site provider
 */
export default function SearchDialog({ open, onOpenChange }: SearchDialogProps) {
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Search the handbook"
      description="Type to search pages, error codes, and tasks. Use the arrow keys to move and Enter to open."
    >
      <Palette close={() => onOpenChange(false)} />
    </CommandDialog>
  );
}

/**
 * The palette body. It mounts when the dialog opens and unmounts when it
 * closes, so the query and the selection reset on their own.
 *
 * @param close - Close the dialog
 */
function Palette({ close }: { readonly close: () => void }) {
  const router = useRouter();
  const { setTheme } = useTheme();
  const { hotKey } = useSearchContext();
  const [query, setQuery] = useState("");
  const [recent, setRecent] = useState<readonly RecentPage[]>(readRecent);
  const [pick, setPick] = useState<{ readonly list: string; readonly value: string } | null>(null);
  const term = query.trim();
  const { state, pending } = useHandbookSearch(term);

  const go = (target: PaletteTarget, href: string): void => {
    close();
    if (target === "blank") window.open(href, "_blank", "noopener,noreferrer");
    else if (target === "hard") window.location.assign(href);
    else router.push(href);
  };
  const openPage = (title: string, url: string): void => {
    const next = pushRecent(recent, { title, url });
    setRecent(next);
    writeRecent(next);
    go("route", url);
  };
  const toggleTheme = (): void => {
    close();
    setTheme(document.documentElement.classList.contains("dark") ? "light" : "dark");
  };

  const linkRow = (link: PaletteLink, prefix: string): Row => ({
    value: `${prefix}:${link.id}`,
    title: link.title,
    hint: link.hint,
    icon: linkIcon(link),
    onSelect: () => go(link.target, link.href),
  });
  const themeRow: Row = {
    value: "action:theme",
    title: "Toggle theme",
    hint: "Switch between light and dark",
    icon: <ContrastIcon className="size-4" />,
    onSelect: toggleTheme,
  };
  const hitRow = (hit: SearchResult): Row => ({
    value: `page:${hit.url}`,
    title: hit.title,
    hint: hit.summary,
    icon: isErrorCodeHit(hit) ? <HashIcon className="size-4" /> : <FileIcon className="size-4" />,
    tag: isErrorCodeHit(hit) ? "Error" : hit.chip,
    hit,
    onSelect: () => openPage(hit.title, hit.url),
  });

  const sections: Section[] = [];
  if (term.length === 0) {
    if (recent.length > 0) {
      sections.push({
        heading: "Recent",
        rows: recent.map((page) => ({
          value: `recent:${page.url}`,
          title: page.title,
          hint: page.url,
          icon: <ClockIcon className="size-4" />,
          onSelect: () => openPage(page.title, page.url),
        })),
      });
    }
    sections.push({ heading: "Start here", rows: START_LINKS.map((link) => linkRow(link, "start")) });
    sections.push({ heading: "Actions", rows: [themeRow, ...SITE_LINKS.map((link) => linkRow(link, "site"))] });
  } else {
    for (const group of groupBySection(relevantResults(state.results))) {
      sections.push({ heading: group.section, rows: group.results.map(hitRow) });
    }
    const actions = [
      ...(matchesLabel(term, themeRow.title, THEME_KEYWORDS) ? [themeRow] : []),
      ...matchLinks(term, SITE_LINKS).map((link) => linkRow(link, "site")),
    ];
    if (actions.length > 0) sections.push({ heading: "Actions", rows: actions });
    if (!pending && state.results.length === 0) {
      sections.push({
        heading: state.failed ? "Search is unavailable" : "Not finding it?",
        rows: [
          {
            value: "fallback:page",
            title: "Open the full results page",
            hint: "Works without JavaScript",
            icon: <SearchIcon className="size-4" />,
            onSelect: () => go("hard", searchPageHref(term)),
          },
          {
            value: "fallback:repo",
            title: `Search the repository for “${term}”`,
            hint: "GitHub code search",
            icon: <GithubMark className="size-4" />,
            onSelect: () => go("blank", repoSearchHref(term)),
          },
        ],
      });
    }
  }

  const rows = sections.flatMap((section) => section.rows);
  const listId = rows.map((row) => row.value).join("|");
  const selected = pick !== null && pick.list === listId ? pick.value : (rows[0]?.value ?? "");
  const selectedHit = rows.find((row) => row.value === selected)?.hit;
  const message = statusMessage(term, state, pending);

  return (
    <Command
      shouldFilter={false}
      loop
      vimBindings={false}
      label="Search the handbook"
      value={selected}
      onValueChange={(value) => setPick({ list: listId, value })}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || selectedHit === undefined) return;
        const href = markdownPath(selectedHit);
        if (href.length === 0) return;
        event.preventDefault();
        go("blank", href);
      }}
    >
      <CommandInput
        value={query}
        onValueChange={setQuery}
        placeholder="Search docs, tasks, or an error code like OKM1101"
        aria-label="Search"
      />
      <CommandList aria-busy={pending} className={pending && state.results.length > 0 ? "opacity-60 transition-opacity" : "transition-opacity"}>
        {message === null ? null : (
          <p role="status" className="px-3 py-6 text-center text-sm text-fd-muted-foreground">
            {message}
          </p>
        )}
        {sections.map((section) => (
          <CommandGroup key={section.heading} heading={section.heading}>
            {section.rows.map((row) => (
              <PaletteRow key={row.value} row={row} term={term} />
            ))}
          </CommandGroup>
        ))}
      </CommandList>
      <div className="hidden items-center gap-4 border-t border-fd-border px-4 py-2 text-[11px] text-fd-muted-foreground sm:flex">
        <Hint keys={[<EnterIcon key="enter" className="size-3" />]} label="Open" />
        {selectedHit !== undefined && markdownPath(selectedHit).length > 0 ? (
          <Hint
            keys={[hotKey[0]?.display ?? "⌘", <EnterIcon key="enter" className="size-3" />]}
            label="Markdown"
          />
        ) : null}
        <Hint keys={["↑", "↓"]} label="Navigate" />
        <span className="ms-auto">
          <Hint keys={["esc"]} label="Close" />
        </span>
      </div>
    </Command>
  );
}

/**
 * One palette row. Hits mark the words the query matched.
 *
 * @param row - Row model
 * @param term - Trimmed query
 */
function PaletteRow({ row, term }: { readonly row: Row; readonly term: string }) {
  const marked = row.hit !== undefined;
  return (
    <CommandItem value={row.value} onSelect={row.onSelect}>
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-fd-border bg-fd-foreground/3 text-fd-muted-foreground group-data-[selected=true]/item:text-fd-foreground">
        {row.icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate font-medium">{marked ? <Marked text={row.title} term={term} /> : row.title}</span>
          {row.tag !== undefined && row.tag.length > 0 ? (
            <span className="shrink-0 rounded border border-fd-border px-1.5 py-px font-mono text-[10px] text-fd-muted-foreground">
              {row.tag}
            </span>
          ) : null}
        </span>
        {row.hint.length > 0 ? (
          <span className="block truncate text-xs text-fd-muted-foreground">
            {marked ? <Marked text={row.hint} term={term} /> : row.hint}
          </span>
        ) : null}
      </span>
      <EnterIcon className="hidden size-3.5 shrink-0 text-fd-muted-foreground group-data-[selected=true]/item:block" />
    </CommandItem>
  );
}

/**
 * Text with the query words marked.
 *
 * @param text - Text to show
 * @param term - Trimmed query
 */
function Marked({ text, term }: { readonly text: string; readonly term: string }) {
  return highlightParts(text, term).map((part, index) =>
    part.mark ? (
      <mark key={index} className="rounded-[3px] bg-fd-foreground/12 px-px text-inherit">
        {part.text}
      </mark>
    ) : (
      <Fragment key={index}>{part.text}</Fragment>
    ),
  );
}

/**
 * Footer hint: key caps and what they do.
 *
 * @param keys - Key caps
 * @param label - Action
 */
function Hint({ keys, label }: { readonly keys: readonly ReactNode[]; readonly label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="flex items-center gap-1">
        {keys.map((key, index) => (
          <kbd
            key={index}
            className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-fd-border bg-fd-foreground/3 px-1 font-mono text-[10px]"
          >
            {key}
          </kbd>
        ))}
      </span>
      {label}
    </span>
  );
}

/**
 * Icon for a fixed link.
 *
 * @param link - Palette link
 */
function linkIcon(link: PaletteLink): ReactNode {
  if (link.id === "github") return <GithubMark className="size-4" />;
  if (link.id === "llms") return <BotIcon className="size-4" />;
  return <FileIcon className="size-4" />;
}

/**
 * One line under the input when the list alone does not say enough.
 *
 * @param term - Trimmed query
 * @param state - Latest answer
 * @param pending - Whether the answer is behind the query
 */
function statusMessage(term: string, state: SearchState, pending: boolean): string | null {
  if (term.length === 0) return null;
  if (pending) return state.results.length === 0 ? "Searching…" : null;
  if (state.failed) return "Search could not be reached. The full results page still works.";
  if (state.results.length === 0) return `No results for “${term}”.`;
  return null;
}

/**
 * Ask `/api/search` as the reader types. Keystrokes are debounced, an older
 * request is aborted, and an answer is kept for the life of the palette.
 *
 * @param term - Trimmed query
 */
function useHandbookSearch(term: string): { readonly state: SearchState; readonly pending: boolean } {
  const [state, setState] = useState<SearchState>({ term: "", results: [], failed: false });
  const cache = useRef(new Map<string, readonly SearchResult[]>());

  useEffect(() => {
    if (term.length === 0) return;
    const cached = cache.current.get(term);
    if (cached !== undefined) {
      setState({ term, results: cached, failed: false });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/search?query=${encodeURIComponent(term)}`, { signal: controller.signal })
        .then((response) => {
          if (!response.ok) throw new Error(`search ${String(response.status)}`);
          return response.json() as Promise<unknown>;
        })
        .then((data) => {
          const results = parseSearchResults(data);
          cache.current.set(term, results);
          setState({ term, results, failed: false });
        })
        .catch(() => {
          if (!controller.signal.aborted) setState({ term, results: [], failed: true });
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [term]);

  return { state, pending: term.length > 0 && state.term !== term };
}

/** Recent pages from localStorage. Storage can be off, which is an empty list. */
function readRecent(): readonly RecentPage[] {
  try {
    return parseRecent(window.localStorage.getItem(RECENT_KEY));
  } catch {
    return [];
  }
}

/**
 * Save recent pages. A full or disabled store loses the list, nothing else.
 *
 * @param list - Pages to keep
 */
function writeRecent(list: readonly RecentPage[]): void {
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // The list is a convenience.
  }
}
