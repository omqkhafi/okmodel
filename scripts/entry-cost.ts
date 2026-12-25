/**
 * What an app pays for each public entry, measured from `dist/`.
 *
 * The startup-graph gates in `size.ts` bundle one app and stub lazy imports.
 * They do not see what an unbundled app loads, or what a bundler without
 * splitting inlines. These gates do:
 *
 * Two kinds of finding (`decision:baselines-report-and-only-absolute-and-purity-gates-block`):
 *
 * - Blocking. A purity rule or an absolute fact. The exit code is non-zero.
 *   1. A runtime entry reaches a forbidden module that `known-violations.txt` does not list
 *      (the DDL renderer, the plan order, the catalog document, `tooling`).
 *   2. A file in `dialect-free.txt` gains a static path to `src/dialects/`.
 * - Drift. A comparison against a stored baseline in `tests/fixtures/entry-cost/`. It is printed
 *   as a table and never changes the exit code. `update` refreshes the files at release prep.
 *   1. File set. The static closure of every `package.json` export against `entries.txt`:
 *      a gained or lost file, an entry the file does not know. Bytes are reported.
 *   2. A listed known violation that no longer occurs.
 *   3. Featureless load list. The files a PGlite CRUD app loads on Node and on Bun, against
 *      `featureless-node.txt` and `featureless-bun.txt`. A runtime that cannot trace is a note.
 *   4. A runtime file that became dialect-free and is not listed, and a listed file that is gone.
 *
 *   bun ./scripts/entry-cost.ts            run the gates, print the drift table
 *   bun ./scripts/entry-cost.ts summary    the same, plus the report, to GITHUB_STEP_SUMMARY; exits 0
 *   bun ./scripts/entry-cost.ts update     rewrite the baselines and load lists
 *   bun ./scripts/entry-cost.ts report     per-entry table, load lists, single-file bundle
 *   bun ./scripts/entry-cost.ts worklist   import edges that bring 40 KB or more
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  closure,
  type DistFile,
  type DistGraph,
  edgeWeights,
  type ExportEntry,
  exportEntries,
  importChain,
  readDist,
} from "./dist-graph.js";
import { dialectFreeFiles, runtimeDialectReach } from "./entry-source.js";
import { type Trace, type TraceRuntime, traceLoads } from "./entry-trace.js";
import { repoRoot } from "./root.js";
import { requirePinnedBun } from "./verify-fast.js";
import { measureSingleFileConnect } from "./size.js";

/** Directory of the committed baselines, relative to the repository root. */
export const ENTRY_COST_DIR = "tests/fixtures/entry-cost";

/** Files in {@link ENTRY_COST_DIR}. */
export const ENTRY_COST_FILES = {
  entries: "entries.txt",
  forbidden: "forbidden-modules.txt",
  known: "known-violations.txt",
  dialectFree: "dialect-free.txt",
  node: "featureless-node.txt",
  bun: "featureless-bun.txt",
} as const;

/** The command that rewrites the baselines. Every drift message names it. */
export const UPDATE_COMMAND = "bun ./scripts/entry-cost.ts update";

/** The weight above which the worklist lists an import edge. */
export const WORKLIST_MIN_BYTES = 40 * 1024;

/** One entry and what its static closure loads. */
export type EntryMeasure = {
  readonly name: string;
  readonly file: string;
  /** Stable ids of the files in the closure, sorted. */
  readonly ids: readonly string[];
  /** Bytes per id. */
  readonly bytes: ReadonlyMap<string, number>;
  readonly totalBytes: number;
  /** Source modules in the closure. */
  readonly modules: ReadonlySet<string>;
};

/** Gate results: lines that fail, lines that report drift from a stored baseline, and notes. */
export type Findings = {
  /** A purity rule or an absolute fact is broken. Fails the check. */
  readonly problems: readonly string[];
  /** A stored baseline differs from `dist/` or the source. Reported, never fails. */
  readonly drift: readonly string[];
  readonly notes: readonly string[];
};

/**
 * Measures every public entry.
 *
 * @param root - Repository root, with `package.json`
 * @param graph - The dist graph
 * @returns One measure per entry, sorted by name
 * @throws When an export names a file that is not in `dist/`
 */
export function measureEntries(root: string, graph: DistGraph): readonly EntryMeasure[] {
  return exportEntries(root).map((entry) => measureEntry(graph, entry));
}

function measureEntry(graph: DistGraph, entry: ExportEntry): EntryMeasure {
  if (!graph.files.has(entry.file)) {
    throw new Error(`${entry.name}: dist/${entry.file} does not exist; run bun run build`);
  }
  const bytes = new Map<string, number>();
  const modules = new Set<string>();
  for (const path of closure(graph, entry.file)) {
    const file = fileAt(graph, path);
    bytes.set(file.id, file.bytes);
    for (const module of file.modules) modules.add(module);
  }
  const ids = [...bytes.keys()].sort();
  let totalBytes = 0;
  for (const size of bytes.values()) totalBytes += size;
  return { name: entry.name, file: entry.file, ids, bytes, totalBytes, modules };
}

/**
 * Entry baseline text. Sorted, no absolute paths, the same for the same `dist/`.
 *
 * @param measures - Output of {@link measureEntries}
 * @returns File text
 */
export function renderEntries(measures: readonly EntryMeasure[]): string {
  const lines = [
    "# Static closure of every public entry, from dist. Bytes are the size of the files in dist.",
    "# A gained or lost file is reported as drift, and so are bytes. Nothing here fails a check.",
    `# Rewrite with: ${UPDATE_COMMAND}`,
  ];
  for (const measure of measures) {
    lines.push(
      `entry ${measure.name}\t${String(measure.ids.length)}\t${String(measure.totalBytes)}`,
    );
    for (const id of measure.ids) lines.push(`  ${id}\t${String(measure.bytes.get(id) ?? 0)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** An entry as the baseline records it. */
export type BaselineEntry = {
  readonly name: string;
  readonly totalBytes: number;
  readonly bytes: ReadonlyMap<string, number>;
};

/**
 * Parses {@link renderEntries} output.
 *
 * @param text - File text
 * @returns Entries by name
 */
export function parseEntries(text: string): ReadonlyMap<string, BaselineEntry> {
  const entries = new Map<string, BaselineEntry>();
  let current: { name: string; totalBytes: number; bytes: Map<string, number> } | undefined;
  for (const line of dataLines(text)) {
    if (line.startsWith("entry ")) {
      const [head = "", , total = "0"] = line.split("\t");
      current = { name: head.slice("entry ".length), totalBytes: Number(total), bytes: new Map() };
      entries.set(current.name, current);
    } else if (current !== undefined) {
      const [id = "", size = "0"] = line.trim().split("\t");
      current.bytes.set(id, Number(size));
    }
  }
  return entries;
}

/**
 * Drift 1. An entry whose file set gains or loses a file, an entry the baseline does not know,
 * and a baseline entry the package no longer exports. All of it is drift: `entries.txt` is a
 * stored baseline, refreshed at release prep.
 *
 * @param measures - The measured entries
 * @param baseline - Text of `entries.txt`
 * @returns Drift lines
 */
export function fileSetFindings(measures: readonly EntryMeasure[], baseline: string): Findings {
  const known = parseEntries(baseline);
  const drift: string[] = [];
  const refresh = `review it, then run: ${UPDATE_COMMAND}`;
  for (const measure of measures) {
    const before = known.get(measure.name);
    if (before === undefined) {
      drift.push(`${measure.name} is a public entry the baseline does not know; ${refresh}`);
      continue;
    }
    const gained = measure.ids.filter((id) => !before.bytes.has(id));
    const lost = [...before.bytes.keys()].filter((id) => !measure.bytes.has(id));
    if (gained.length > 0) {
      drift.push(
        `${measure.name} gains ${String(gained.length)} file${gained.length === 1 ? "" : "s"}: ${gained.join(", ")}; ${refresh}`,
      );
    }
    if (lost.length > 0) {
      drift.push(
        `${measure.name} loses ${String(lost.length)} file${lost.length === 1 ? "" : "s"}: ${lost.join(", ")}; baseline is stale, run ${UPDATE_COMMAND}`,
      );
    }
  }
  const names = new Set(measures.map((measure) => measure.name));
  for (const name of known.keys()) {
    if (!names.has(name))
      drift.push(`the baseline lists ${name}, which package.json no longer exports; ${refresh}`);
  }
  return { problems: [], drift, notes: [] };
}

/** One forbidden-module rule. */
export type ForbiddenRule = {
  /** A source module path, or a directory prefix that ends with `/`. */
  readonly pattern: string;
  readonly reason: string;
};

/** The parsed `forbidden-modules.txt`. */
export type ForbiddenRules = {
  readonly rules: readonly ForbiddenRule[];
  /** Entries that may reach every forbidden module, with the reason. */
  readonly exempt: ReadonlyMap<string, string>;
};

/**
 * Parses `forbidden-modules.txt`: `forbid <pattern>\t<reason>` and `exempt <entry>\t<reason>`.
 *
 * @param text - File text
 * @returns Rules and exempt entries
 */
export function parseForbidden(text: string): ForbiddenRules {
  const rules: ForbiddenRule[] = [];
  const exempt = new Map<string, string>();
  for (const line of dataLines(text)) {
    const [head = "", reason = ""] = line.split("\t");
    if (head.startsWith("forbid ")) rules.push({ pattern: head.slice("forbid ".length), reason });
    else if (head.startsWith("exempt ")) exempt.set(head.slice("exempt ".length), reason);
    else throw new Error(`forbidden-modules: cannot read "${line}"`);
  }
  return { rules, exempt };
}

/** A forbidden module an entry reaches. */
export type Violation = {
  readonly entry: string;
  readonly pattern: string;
  readonly reason: string;
  /** Stable ids from the entry file to the first file that holds a matching module. */
  readonly chain: readonly string[];
};

/**
 * Every forbidden module each non-exempt entry reaches, one violation per entry and rule.
 *
 * @param graph - The dist graph
 * @param measures - The measured entries
 * @param rules - Parsed rules
 * @returns Violations sorted by entry, then pattern
 */
export function violations(
  graph: DistGraph,
  measures: readonly EntryMeasure[],
  rules: ForbiddenRules,
): readonly Violation[] {
  const found: Violation[] = [];
  for (const measure of measures) {
    if (rules.exempt.has(measure.name)) continue;
    for (const rule of rules.rules) {
      if (![...measure.modules].some((module) => matches(rule.pattern, module))) continue;
      const chain =
        importChain(graph, measure.file, (file) =>
          file.modules.some((m) => matches(rule.pattern, m)),
        ) ?? [];
      found.push({
        entry: measure.name,
        pattern: rule.pattern,
        reason: rule.reason,
        chain: chain.map((path) => fileAt(graph, path).id),
      });
    }
  }
  return found.sort((a, b) => a.entry.localeCompare(b.entry) || a.pattern.localeCompare(b.pattern));
}

/**
 * Gate 2, blocking. A forbidden module that `known-violations.txt` does not list fails: a runtime
 * entry must not reach it. A listed violation that no longer occurs is drift.
 *
 * @param found - Output of {@link violations}
 * @param knownText - Text of `known-violations.txt`: `<entry>\t<pattern>\t<reason>`
 * @returns Problems, drift, and notes
 */
export function forbiddenFindings(found: readonly Violation[], knownText: string): Findings {
  const listed = new Map<string, string>();
  for (const line of dataLines(knownText)) {
    const [entry = "", pattern = "", reason = ""] = line.split("\t");
    listed.set(`${entry}\t${pattern}`, reason);
  }
  const problems: string[] = [];
  const drift: string[] = [];
  const seen = new Set<string>();
  for (const item of found) {
    const key = `${item.entry}\t${item.pattern}`;
    seen.add(key);
    if (listed.has(key)) continue;
    problems.push(
      `${item.entry} reaches ${item.pattern} (${item.reason}) through ${item.chain.join(" -> ")}`,
    );
  }
  for (const [key, reason] of listed) {
    if (seen.has(key)) continue;
    const [entry = "", pattern = ""] = key.split("\t");
    drift.push(
      `known violation is gone: ${entry} no longer reaches ${pattern} (${reason}); delete the line from ${ENTRY_COST_FILES.known}`,
    );
  }
  return {
    problems,
    drift,
    notes: [`${String(found.length)} known violations (${String(listed.size)} listed)`],
  };
}

/**
 * Drift 3. A traced file that is not in the committed list, and a listed file that the app no
 * longer loads. A runtime that cannot trace is a note: nothing was compared.
 *
 * @param graph - The dist graph
 * @param trace - Output of {@link traceLoads}
 * @param listText - Text of the committed list for that runtime
 * @returns Drift lines and notes
 */
export function loadListFindings(graph: DistGraph, trace: Trace, listText: string): Findings {
  if ("skipped" in trace) {
    return {
      problems: [],
      drift: [],
      notes: [`featureless load on ${trace.runtime}: not traced, ${trace.skipped}`],
    };
  }
  const listed = new Set(dataLines(listText));
  const loaded = new Set(trace.files.map((path) => graph.files.get(path)?.id ?? path));
  const drift = [...loaded]
    .filter((id) => !listed.has(id))
    .sort()
    .map(
      (id) =>
        `a featureless app on ${trace.runtime} now loads ${id}, which is not in ${ENTRY_COST_FILES[trace.runtime]}: a decision is needed (keep it lazy, or record why it loads)`,
    );
  const gone = [...listed].filter((id) => !loaded.has(id)).sort();
  if (gone.length > 0) {
    drift.push(
      `a featureless app on ${trace.runtime} no longer loads ${gone.join(", ")}; baseline is stale, run ${UPDATE_COMMAND}`,
    );
  }
  return { problems: [], drift, notes: [] };
}

/**
 * Gate 4, blocking. A listed runtime file that now reaches a dialect fails: a dialect leak into a
 * dialect-free file. A runtime file that became dialect-free and is not listed, and a listed file
 * that is gone, are drift.
 *
 * @param root - Repository root
 * @param listText - Text of `dialect-free.txt`
 * @returns Problems, drift, and notes
 */
export function dialectFreeFindings(root: string, listText: string): Findings {
  const listed = new Set(dataLines(listText));
  const problems: string[] = [];
  const drift: string[] = [];
  const reach = new Map(runtimeDialectReach(root).map((item) => [item.file, item]));
  for (const file of [...listed].sort()) {
    const item = reach.get(file);
    if (item === undefined) {
      drift.push(
        `${file} is listed in ${ENTRY_COST_FILES.dialectFree} and no longer exists; baseline is stale, run ${UPDATE_COMMAND}`,
      );
    } else if (item.dialect !== undefined) {
      problems.push(
        `${file} was dialect-free and now reaches ${item.dialect} through ${item.chain.join(" -> ")}`,
      );
    }
  }
  const added = [...reach.values()].filter(
    (item) => item.dialect === undefined && !listed.has(item.file),
  );
  if (added.length > 0) {
    drift.push(
      `${String(added.length)} runtime file(s) are dialect-free and not listed: ${added.map((i) => i.file).join(", ")}; baseline is stale, run ${UPDATE_COMMAND}`,
    );
  }
  return { problems, drift, notes: [] };
}

/** Options of {@link checkEntryCost}. */
export type CheckOptions = {
  /** Runtimes to trace. Default: node and bun. */
  readonly runtimes?: readonly TraceRuntime[];
};

/**
 * Runs the gates against `root`.
 *
 * @param root - A directory with `package.json`, `dist/`, `src/`, and {@link ENTRY_COST_DIR}
 * @param options - Runtimes to trace
 * @returns Problems fail the check. Drift and notes are printed
 */
export function checkEntryCost(root: string, options: CheckOptions = {}): Findings {
  const graph = readDistOf(root);
  const measures = measureEntries(root, graph);
  const rules = parseForbidden(readData(root, "forbidden"));
  const parts: Findings[] = [
    fileSetFindings(measures, readData(root, "entries")),
    forbiddenFindings(violations(graph, measures, rules), readData(root, "known")),
    dialectFreeFindings(root, readData(root, "dialectFree")),
  ];
  for (const runtime of options.runtimes ?? (["node", "bun"] as const)) {
    parts.push(loadListFindings(graph, traceLoads(graph.dir, runtime), readData(root, runtime)));
  }
  return {
    problems: parts.flatMap((part) => part.problems),
    drift: parts.flatMap((part) => part.drift),
    notes: parts.flatMap((part) => part.notes),
  };
}

/**
 * The drift lines as a markdown table, for the terminal and the job summary.
 *
 * @param drift - `Findings.drift`
 * @returns Report lines
 */
export function driftTable(drift: readonly string[]): readonly string[] {
  if (drift.length === 0) return ["No drift: every stored baseline matches `dist/`.", ""];
  return [
    `${String(drift.length)} stored baseline(s) differ from \`dist/\`. Report only: nothing here fails a check. Refresh at release prep with \`${UPDATE_COMMAND}\`.`,
    "",
    "| # | drift |",
    "| ---: | --- |",
    ...drift.map((line, index) => `| ${String(index + 1)} | ${line.replaceAll("|", "\\|")} |`),
    "",
  ];
}

/**
 * The job-summary text the CI `static` job writes: blocking findings, the drift table, and the report.
 * It never throws: a failure to measure is a line in the summary, because the summary only reports.
 *
 * @param root - Repository root
 * @returns Markdown lines
 */
export function entryCostSummary(root: string): readonly string[] {
  const lines = ["## Entry cost (report only)", ""];
  try {
    const found = checkEntryCost(root);
    if (found.problems.length > 0) {
      lines.push(
        "Blocking findings. `test / selected` fails on these (`tests/package.entry-cost.test.ts`):",
        "",
        ...found.problems.map((problem) => `- ${problem}`),
        "",
      );
    }
    lines.push(...driftTable(found.drift));
    for (const note of found.notes) lines.push(`- note: ${note}`);
    lines.push("", ...entryCostReport(root, false));
  } catch (error: unknown) {
    lines.push(`Not measured: ${error instanceof Error ? error.message : String(error)}`);
  }
  return lines;
}

/**
 * Rewrites the entry baseline, the dialect-free list, and the load lists.
 *
 * `forbidden-modules.txt` and `known-violations.txt` are never written: a person decides them.
 *
 * @param root - Repository root
 * @returns One line per file written or skipped
 */
export function updateEntryCost(root: string): readonly string[] {
  const graph = readDistOf(root);
  const lines: string[] = [];
  const write = (name: keyof typeof ENTRY_COST_FILES, text: string): void => {
    const path = join(root, ENTRY_COST_DIR, ENTRY_COST_FILES[name]);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    lines.push(`wrote ${ENTRY_COST_DIR}/${ENTRY_COST_FILES[name]}`);
  };
  write("entries", renderEntries(measureEntries(root, graph)));
  write("dialectFree", renderList(DIALECT_FREE_HEADER, dialectFreeFiles(root)));
  for (const runtime of ["node", "bun"] as const) {
    const trace = traceLoads(graph.dir, runtime);
    if ("skipped" in trace) {
      lines.push(`kept ${ENTRY_COST_FILES[runtime]}: ${trace.skipped}`);
      continue;
    }
    write(
      runtime,
      renderList(
        loadHeader(runtime),
        trace.files.map((path) => fileAt(graph, path).id),
      ),
    );
  }
  return lines;
}

const DIALECT_FREE_HEADER = [
  "# Files under src/runtime with no static value-import path to src/dialects.",
  `# A listed file that gains one fails the check. The rest is drift. Rewrite with: ${UPDATE_COMMAND}`,
];

function loadHeader(runtime: TraceRuntime): readonly string[] {
  return [
    `# dist files a featureless app loads on ${runtime}: PGlite in memory, connect, insert, one, update, delete.`,
    `# A file that joins or leaves this list is reported as drift. Rewrite with: ${UPDATE_COMMAND}`,
  ];
}

function renderList(header: readonly string[], items: readonly string[]): string {
  return `${[...header, ...[...new Set(items)].sort()].join("\n")}\n`;
}

/**
 * The report: per-entry cost against the baseline, violations, load lists, the single-file bundle.
 *
 * @param root - Repository root
 * @param singleFile - Whether to bundle and list the single-file connect bundle (`size-report.ts` has it too)
 * @returns Report lines
 */
export function entryCostReport(root: string, singleFile = true): readonly string[] {
  const graph = readDistOf(root);
  const measures = measureEntries(root, graph);
  const base = parseEntries(readData(root, "entries"));
  const lines: string[] = ["## Entries (static closure in dist, files and KiB)", ""];
  lines.push(
    "| entry | files | KiB | files vs baseline | KiB vs baseline |",
    "| --- | ---: | ---: | ---: | ---: |",
  );
  let files = 0;
  let bytes = 0;
  for (const measure of measures) {
    const before = base.get(measure.name);
    files += measure.ids.length;
    bytes += measure.totalBytes;
    lines.push(
      `| ${measure.name} | ${String(measure.ids.length)} | ${kib(measure.totalBytes)} | ${before === undefined ? "new" : signed(measure.ids.length - before.bytes.size)} | ${before === undefined ? "new" : signedKib(measure.totalBytes - before.totalBytes)} |`,
    );
  }
  lines.push(
    `| total (${String(measures.length)} entries, files counted once per entry) | ${String(files)} | ${kib(bytes)} | | |`,
    "",
  );

  const rules = parseForbidden(readData(root, "forbidden"));
  const found = violations(graph, measures, rules);
  lines.push(`## Forbidden modules: ${String(found.length)} violations`, "");
  for (const rule of rules.rules) lines.push(`- ${rule.pattern}: ${rule.reason}`);
  for (const [entry, reason] of rules.exempt) lines.push(`- ${entry} is exempt: ${reason}`);
  lines.push("");
  for (const item of found)
    lines.push(`- ${item.entry} -> ${item.pattern} via ${item.chain.join(" -> ")}`);

  const reach = runtimeDialectReach(root);
  lines.push(
    "",
    `## Dialect-free runtime files: ${String(reach.filter((i) => i.dialect === undefined).length)} of ${String(reach.length)}`,
  );

  lines.push("", "## Featureless app load lists (dist files)");
  const exercised = new Set<string>();
  for (const runtime of ["node", "bun"] as const) {
    const trace = traceLoads(graph.dir, runtime);
    if ("skipped" in trace) {
      lines.push(`- ${runtime}: not traced, ${trace.skipped}`);
      continue;
    }
    let size = 0;
    for (const path of trace.files) {
      size += fileAt(graph, path).bytes;
      for (const module of fileAt(graph, path).modules) exercised.add(module);
    }
    lines.push(
      `- ${runtime} ${trace.version}: ${String(trace.files.length)} files, ${kib(size)} KiB (${String(size)} bytes)`,
    );
  }

  for (const measure of measures) {
    if (SINGLE_FILE_ENTRIES.includes(measure.name))
      for (const module of measure.modules) exercised.add(module);
  }
  if (singleFile) lines.push("", ...singleFileReport(root, exercised));
  return lines;
}

/**
 * Prints the worklist: import edges whose target brings `minBytes` or more that only this edge brings.
 *
 * @param root - Repository root
 * @param top - How many edges to list
 * @param minBytes - Weight floor
 * @param all - Include edges that only the CLI reaches
 * @returns Report lines
 */
export function worklistReport(
  root: string,
  top: number,
  minBytes: number = WORKLIST_MIN_BYTES,
  all = false,
): readonly string[] {
  const graph = readDistOf(root);
  const everything = edgeWeights(graph, minBytes);
  const published = new Set<string>();
  for (const entry of exportEntries(root))
    for (const path of closure(graph, entry.file)) published.add(path);
  const weights = all ? everything : everything.filter((edge) => published.has(edge.from));
  const lines = [
    `${String(weights.length)} import edges ${all ? "in dist" : "reachable from a public entry"} bring ${kib(minBytes)} KiB or more that the importer reaches through no other path (${String(everything.length)} in all of dist, the CLI included). Top ${String(Math.min(top, weights.length))}:`,
    "",
  ];
  for (const [index, edge] of weights.slice(0, top).entries()) {
    const symbols = edge.symbols.length === 0 ? "(side effect)" : symbolText(edge.symbols);
    lines.push(
      `${String(index + 1).padStart(3)}. ${kib(edge.bytes).padStart(7)} KiB ${String(edge.files).padStart(3)} files  ${fileAt(graph, edge.from).id}  ->  ${fileAt(graph, edge.to).id}  { ${symbols} }`,
    );
  }
  return lines;
}

/** The entries `scripts/app-connect-bundle.ts` imports. */
const SINGLE_FILE_ENTRIES: readonly string[] = ["okmodel/pg", "okmodel/pg/bun"];

function singleFileReport(root: string, needed: ReadonlySet<string>): readonly string[] {
  const size = measureSingleFileConnect(root);
  const lines = [
    "## Single-file bundle (report only)",
    "",
    `scripts/app-connect-bundle.ts, bun build --target=bun --minify: ${String(size.minBytes)} min bytes, ${String(size.gzipBytes)} gzip bytes, ${String(size.inputCount)} inputs.`,
  ];
  const groups = new Map<string, { files: string[]; bytes: number }>();
  for (const input of size.inputs) {
    if (!input.path.startsWith("src/") || needed.has(input.path)) continue;
    const feature = featureOf(input.path);
    const group = groups.get(feature) ?? { files: [], bytes: 0 };
    group.files.push(input.path);
    group.bytes += input.bytes;
    groups.set(feature, group);
  }
  let rare = 0;
  for (const group of groups.values()) rare += group.files.length;
  lines.push(
    "",
    `Inlined modules that neither a static import from ${SINGLE_FILE_ENTRIES.join(" or ")} nor a featureless CRUD run loads: ${String(rare)} files in ${String(groups.size)} features. A splitting build loads them on demand.`,
    "",
  );
  for (const [feature, group] of [...groups].sort(
    (a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]),
  )) {
    lines.push(
      `- ${feature}: ${String(group.files.length)} files, ${String(group.bytes)} min bytes`,
    );
    for (const file of group.files) lines.push(`  - ${file}`);
  }
  return lines;
}

/**
 * The feature a source module belongs to, for grouping a report.
 *
 * @param path - `src/...` path
 * @returns A short label
 */
export function featureOf(path: string): string {
  const parts = path
    .replace(/^src\//, "")
    .replace(/\.tsx?$/, "")
    .split("/");
  const [layer = "", second = "", third] = parts;
  if (layer === "tooling") return `tooling/${second}`;
  if (third !== undefined) return `${layer}/${second}${layer === "dialects" ? `/${third}` : ""}`;
  return `${layer}/${second.split("-")[0] ?? second}`;
}

function symbolText(symbols: readonly string[]): string {
  const shown = symbols.slice(0, 6).map((name) => name.replace(/\d+$/, ""));
  return `${shown.join(", ")}${symbols.length > 6 ? `, +${String(symbols.length - 6)}` : ""}`;
}

function readDistOf(root: string): DistGraph {
  const dist = join(root, "dist");
  if (!existsSync(dist)) throw new Error(`${dist} does not exist; run bun run build`);
  return readDist(dist);
}

function readData(root: string, name: keyof typeof ENTRY_COST_FILES): string {
  const path = join(root, ENTRY_COST_DIR, ENTRY_COST_FILES[name]);
  if (!existsSync(path)) {
    throw new Error(
      `${ENTRY_COST_DIR}/${ENTRY_COST_FILES[name]} is missing; run: ${UPDATE_COMMAND}`,
    );
  }
  return readFileSync(path, "utf8");
}

function dataLines(text: string): readonly string[] {
  return text.split("\n").filter((line) => line.trim().length > 0 && !line.startsWith("#"));
}

function matches(pattern: string, module: string): boolean {
  return pattern.endsWith("/") ? module.startsWith(pattern) : module === pattern;
}

function fileAt(graph: DistGraph, path: string): DistFile {
  const file = graph.files.get(path);
  if (file === undefined) throw new Error(`dist/${path} is not in the graph`);
  return file;
}

function kib(bytes: number): string {
  return (bytes / 1024).toFixed(1);
}

function signed(value: number): string {
  return value > 0 ? `+${String(value)}` : String(value);
}

function signedKib(bytes: number): string {
  const text = kib(bytes);
  return bytes > 0 ? `+${text}` : text;
}

if (import.meta.main) {
  const root = repoRoot();
  const command = process.argv[2] ?? "check";
  const started = performance.now();
  if (command === "update") {
    requirePinnedBun(root, "entry-cost update");
    for (const line of updateEntryCost(root)) console.log(line);
  } else if (command === "report") {
    for (const line of entryCostReport(root)) console.log(line);
  } else if (command === "worklist") {
    const top = Number(flag("--top") ?? 30);
    const min = Number(flag("--min-kb") ?? 40) * 1024;
    for (const line of worklistReport(root, top, min, process.argv.includes("--all")))
      console.log(line);
  } else if (command === "check") {
    const found = checkEntryCost(root);
    for (const note of found.notes) console.log(`note: ${note}`);
    for (const line of driftTable(found.drift)) console.log(line);
    for (const problem of found.problems) console.error(`entry-cost: ${problem}`);
    console.log(
      `entry-cost: ${found.problems.length === 0 ? "ok" : `${String(found.problems.length)} problem(s)`}, ${String(found.drift.length)} drift, in ${String(Math.round(performance.now() - started))} ms`,
    );
    if (found.problems.length > 0) process.exit(1);
  } else if (command === "summary") {
    const lines = entryCostSummary(root);
    for (const line of lines) console.log(line);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary !== undefined && summary.length > 0)
      appendFileSync(summary, `${lines.join("\n")}\n`);
  } else {
    console.error(
      "usage: bun ./scripts/entry-cost.ts [check|summary|update|report|worklist [--top N] [--min-kb N]]",
    );
    process.exit(2);
  }
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}
