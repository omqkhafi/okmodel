/**
 * Negative proofs for the per-entry cost gates.
 *
 * Each proof runs the gate on a temporary copy, plants one change, and expects
 * the gate to name it: as a problem when it breaks a purity rule (a forbidden module, a dialect
 * leak into a dialect-free file), as drift when it only differs from a stored baseline. A control pair shows that a dynamic `import()` is not an
 * edge and that the same statement written as a static import is. No tracked
 * file is edited.
 */

import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { readDist } from "../scripts/dist-graph.js";
import {
  dialectFreeFindings,
  ENTRY_COST_DIR,
  ENTRY_COST_FILES,
  fileSetFindings,
  forbiddenFindings,
  loadListFindings,
  measureEntries,
  parseForbidden,
  renderEntries,
  UPDATE_COMMAND,
  violations,
} from "../scripts/entry-cost.js";
import { dialectFreeFiles } from "../scripts/entry-source.js";
import { traceLoads, type TraceRuntime } from "../scripts/entry-trace.js";
import { repoRoot } from "../scripts/root.js";

const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RULES = [
  "forbid src/dialects/pg/ddl.ts\tDDL text is rendered by migrate and testing",
  "forbid src/tooling/\ttooling is not part of a running app",
  "exempt okmodel/migrate\ttooling entry",
  "",
].join("\n");

/** A small package: a root entry, `okmodel/pg`, and `okmodel/migrate`, with hashed shared chunks. */
const SMALL_DIST: Readonly<Record<string, string>> = {
  "dist/index.js":
    '// src/contracts/index.ts\nimport "./shared/aaaaaaaa.js";\nexport const root = 1;\n',
  "dist/dialects/pg/index.js":
    '// src/dialects/pg/index.ts\nimport "../../shared/aaaaaaaa.js";\nimport { quote } from "../../shared/bbbbbbbb.js";\nexport { quote };\n',
  "dist/tooling/migrate/index.js":
    '// src/tooling/migrate/index.ts\nimport "../../shared/bbbbbbbb.js";\nimport "../../shared/cccccccc.js";\nexport const migrate = 1;\n',
  "dist/shared/aaaaaaaa.js": "// src/contracts/error.ts\nexport const error = 1;\n",
  "dist/shared/bbbbbbbb.js": "// src/dialects/pg/quote.ts\nexport const quote = 1;\n",
  "dist/shared/cccccccc.js": "// src/dialects/pg/ddl.ts\nexport const ddl = 1;\n",
  "dist/shared/dddddddd.js": "// src/dialects/pg/extra.ts\nexport const extra = 1;\n",
  "package.json": JSON.stringify({
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./pg": { types: "./dist/dialects/pg/index.d.ts", import: "./dist/dialects/pg/index.js" },
      "./migrate": { import: "./dist/tooling/migrate/index.js" },
    },
  }),
  "src/runtime/free.ts": 'export { helper } from "./helper.js";\n',
  "src/runtime/helper.ts": "export const helper = 1;\n",
  "src/runtime/uses-dialect.ts":
    'import { quote } from "../dialects/pg/quote.js";\nexport const used = quote;\n',
  "src/dialects/pg/quote.ts": "export const quote = 1;\n",
};

/** Writes `files` under a new temporary directory. */
function makeRoot(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-entry-cost-"));
  temporary.push(dir);
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  return dir;
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function appendTo(dir: string, path: string, text: string): void {
  write(dir, path, readFileSync(join(dir, path), "utf8") + text);
}

/** The gates' inputs for `dir`, read from what is on disk now. */
function gates(dir: string) {
  const graph = readDist(join(dir, "dist"));
  const measures = measureEntries(dir, graph);
  return { graph, measures };
}

/** The baseline the fixture would commit: its own state before a plant. */
function baselineOf(dir: string): string {
  const { measures } = gates(dir);
  return renderEntries(measures);
}

test("control: the unplanted fixture passes every gate", () => {
  const dir = makeRoot(SMALL_DIST);
  const { graph, measures } = gates(dir);
  expect(fileSetFindings(measures, baselineOf(dir))).toMatchObject({ problems: [], drift: [] });
  const found = violations(graph, measures, parseForbidden(RULES));
  expect(found).toEqual([]);
  expect(dialectFreeFindings(dir, dialectList(dir))).toMatchObject({ problems: [], drift: [] });
});

test("a static import from a runtime entry to the DDL renderer turns the forbidden-module gate red", () => {
  const dir = makeRoot(SMALL_DIST);
  appendTo(dir, "dist/dialects/pg/index.js", 'import "../../shared/cccccccc.js";\n');
  const { graph, measures } = gates(dir);
  const found = forbiddenFindings(violations(graph, measures, parseForbidden(RULES)), "");
  expect(found.problems).toHaveLength(1);
  expect(found.problems[0]).toContain("okmodel/pg reaches src/dialects/pg/ddl.ts");
  expect(found.problems[0]).toContain("shared/dialects/pg/ddl");
});

test("the real runtime entry that plants a DDL import turns the gate red", () => {
  const real = repoRoot();
  if (!existsSync(join(real, "dist"))) {
    expect(process.env.CI === "true" || process.env.CI === "1").toBe(false);
    return;
  }
  const dir = makeRoot({ "package.json": readFileSync(join(real, "package.json"), "utf8") });
  cpSync(join(real, "dist"), join(dir, "dist"), { recursive: true });
  cpSync(join(real, ENTRY_COST_DIR), join(dir, ENTRY_COST_DIR), { recursive: true });
  const graph = readDist(join(dir, "dist"));
  const rules = parseForbidden(
    readFileSync(join(dir, ENTRY_COST_DIR, ENTRY_COST_FILES.forbidden), "utf8"),
  );
  const known = readFileSync(join(dir, ENTRY_COST_DIR, ENTRY_COST_FILES.known), "utf8");
  const before = measureEntries(dir, graph);
  expect(forbiddenFindings(violations(graph, before, rules), known).problems).toEqual([]);

  const ddl = [...graph.files.values()].find((file) =>
    file.modules.includes("src/dialects/pg/ddl.ts"),
  );
  expect(ddl).toBeDefined();
  // `okmodel/pg/pglite` reaches no DDL today. A static import from its entry file changes that.
  appendTo(dir, "dist/runtime/pg/pglite.js", `import "../../${ddl?.path ?? ""}";\n`);
  const after = gates(dir);
  const found = forbiddenFindings(violations(after.graph, after.measures, rules), known);
  expect(
    found.problems.some((line) =>
      line.startsWith("okmodel/pg/pglite reaches src/dialects/pg/ddl.ts"),
    ),
  ).toBe(true);
  const sets = fileSetFindings(
    after.measures,
    readFileSync(join(dir, ENTRY_COST_DIR, ENTRY_COST_FILES.entries), "utf8"),
  );
  expect(sets.problems).toEqual([]);
  expect(sets.drift.some((line) => line.startsWith("okmodel/pg/pglite gains"))).toBe(true);
});

test("an unlisted violation fails, and a listed violation that no longer occurs is drift", () => {
  const dir = makeRoot(SMALL_DIST);
  const { graph, measures } = gates(dir);
  const none = violations(graph, measures, parseForbidden(RULES));
  const stale = forbiddenFindings(none, "okmodel/pg\tsrc/dialects/pg/ddl.ts\tremoved by S1\n");
  expect(stale.problems).toEqual([]);
  expect(stale.drift).toHaveLength(1);
  expect(stale.drift[0]).toContain(
    "known violation is gone: okmodel/pg no longer reaches src/dialects/pg/ddl.ts",
  );

  appendTo(dir, "dist/index.js", 'import "./shared/cccccccc.js";\n');
  const planted = gates(dir);
  const listed = "okmodel\tsrc/dialects/pg/ddl.ts\tremoved by S1\n";
  expect(
    forbiddenFindings(violations(planted.graph, planted.measures, parseForbidden(RULES)), listed)
      .problems,
  ).toEqual([]);
  expect(
    forbiddenFindings(violations(planted.graph, planted.measures, parseForbidden(RULES)), "")
      .problems,
  ).toHaveLength(1);
});

test("a new file in an entry's closure is drift, and bytes alone are not", () => {
  const dir = makeRoot(SMALL_DIST);
  const baseline = baselineOf(dir);

  appendTo(dir, "dist/shared/bbbbbbbb.js", "export const heavier = 'x'.repeat(100);\n");
  const bigger = fileSetFindings(gates(dir).measures, baseline);
  expect(bigger).toMatchObject({ problems: [], drift: [] });

  appendTo(dir, "dist/index.js", 'import "./shared/dddddddd.js";\n');
  const gained = fileSetFindings(gates(dir).measures, baseline);
  expect(gained.problems).toEqual([]);
  expect(gained.drift).toHaveLength(1);
  expect(gained.drift[0]).toContain("okmodel gains 1 file: shared/dialects/pg/extra");
});

test("a file that leaves an entry's closure is drift, with the stale-baseline message", () => {
  const dir = makeRoot(SMALL_DIST);
  const baseline = baselineOf(dir);

  // The entry stops importing a shared chunk. The baseline still lists it.
  write(
    dir,
    "dist/dialects/pg/index.js",
    '// src/dialects/pg/index.ts\nimport "../../shared/aaaaaaaa.js";\nexport const quote = 1;\n',
  );
  const lost = fileSetFindings(gates(dir).measures, baseline);
  expect(lost.problems).toEqual([]);
  expect(lost.drift).toEqual([
    `okmodel/pg loses 1 file: shared/dialects/pg/quote; baseline is stale, run ${UPDATE_COMMAND}`,
  ]);

  // The same fixture, with a baseline that lists one file more than the closure holds.
  const extra = baseline.replace(
    /^(entry okmodel\t\d+\t\d+\n)/m,
    "$1  shared/dialects/pg/extra\t45\n",
  );
  expect(extra).not.toBe(baseline);
  const stale = fileSetFindings(gates(makeRoot(SMALL_DIST)).measures, extra);
  expect(stale.drift).toEqual([
    `okmodel loses 1 file: shared/dialects/pg/extra; baseline is stale, run ${UPDATE_COMMAND}`,
  ]);

  // Refreshing the baseline from what is on disk clears it.
  expect(fileSetFindings(gates(dir).measures, baselineOf(dir)).drift).toEqual([]);
});

test("a public entry the baseline does not know is drift", () => {
  const dir = makeRoot(SMALL_DIST);
  const baseline = baselineOf(dir);
  write(dir, "dist/extra.js", "// src/contracts/extra.ts\nexport const more = 1;\n");
  write(
    dir,
    "package.json",
    JSON.stringify({
      exports: {
        ".": { import: "./dist/index.js" },
        "./pg": { import: "./dist/dialects/pg/index.js" },
        "./migrate": { import: "./dist/tooling/migrate/index.js" },
        "./extra": { import: "./dist/extra.js" },
      },
    }),
  );
  const found = fileSetFindings(gates(dir).measures, baseline);
  expect(found.problems).toEqual([]);
  expect(found.drift).toHaveLength(1);
  expect(found.drift[0]).toContain("okmodel/extra is a public entry the baseline does not know");
});

test("a dynamic import() is not an edge, and the same statement as a static import is", () => {
  const dir = makeRoot(SMALL_DIST);
  const baseline = baselineOf(dir);

  appendTo(
    dir,
    "dist/dialects/pg/index.js",
    'export const lazy = () => import("../../shared/dddddddd.js");\n',
  );
  const lazy = gates(dir);
  expect(fileSetFindings(lazy.measures, baseline).drift).toEqual([]);
  const entry = lazy.measures.find((measure) => measure.name === "okmodel/pg");
  expect(entry?.ids).not.toContain("shared/dialects/pg/extra");

  // The other direction: a static import turned into a dynamic one leaves the closure.
  write(
    dir,
    "dist/dialects/pg/index.js",
    '// src/dialects/pg/index.ts\nimport "../../shared/aaaaaaaa.js";\nexport const quote = () => import("../../shared/bbbbbbbb.js");\n',
  );
  expect(fileSetFindings(gates(dir).measures, baseline).drift).toEqual([
    `okmodel/pg loses 1 file: shared/dialects/pg/quote; baseline is stale, run ${UPDATE_COMMAND}`,
  ]);

  write(
    dir,
    "dist/dialects/pg/index.js",
    `${SMALL_DIST["dist/dialects/pg/index.js"] ?? ""}import "../../shared/dddddddd.js";\n`,
  );
  const eager = gates(dir);
  expect(fileSetFindings(eager.measures, baseline).drift).toHaveLength(1);
  expect(eager.measures.find((measure) => measure.name === "okmodel/pg")?.ids).toContain(
    "shared/dialects/pg/extra",
  );
});

test("a dialect-free runtime file that gains a dialect import turns that gate red", () => {
  const dir = makeRoot(SMALL_DIST);
  const listed = dialectList(dir);
  expect(listed).toContain("src/runtime/free.ts");
  expect(listed).toContain("src/runtime/helper.ts");
  expect(listed).not.toContain("src/runtime/uses-dialect.ts");

  // Controls: a type-only import and a dynamic import are not edges.
  appendTo(dir, "src/runtime/free.ts", 'import type { quote } from "../dialects/pg/quote.js";\n');
  appendTo(
    dir,
    "src/runtime/helper.ts",
    'export const later = () => import("../dialects/pg/quote.js");\n',
  );
  expect(dialectFreeFindings(dir, listed).problems).toEqual([]);

  // The file in the list is two imports away from the dialect: a transitive path counts.
  appendTo(dir, "src/runtime/helper.ts", 'import "../dialects/pg/quote.js";\n');
  const found = dialectFreeFindings(dir, listed);
  expect([...found.problems].sort()).toEqual([
    "src/runtime/free.ts was dialect-free and now reaches src/dialects/pg/quote.ts through src/runtime/free.ts -> src/runtime/helper.ts -> src/dialects/pg/quote.ts",
    "src/runtime/helper.ts was dialect-free and now reaches src/dialects/pg/quote.ts through src/runtime/helper.ts -> src/dialects/pg/quote.ts",
  ]);
});

test("a runtime file that becomes dialect-free and is not listed is drift, and so is a gone one", () => {
  const dir = makeRoot(SMALL_DIST);
  const listed = dialectList(dir);
  writeFileSync(join(dir, "src/runtime/newcomer.ts"), "export const newcomer = 1;\n");
  const added = dialectFreeFindings(dir, listed);
  expect(added.problems).toEqual([]);
  expect(added.drift).toHaveLength(1);
  expect(added.drift[0]).toContain("src/runtime/newcomer.ts");
  expect(added.drift[0]).toContain("baseline is stale, run bun ./scripts/entry-cost.ts update");
  const gone = dialectFreeFindings(dir, `${listed}\nsrc/runtime/gone.ts\n`);
  expect(gone.problems).toEqual([]);
  expect(gone.drift.some((line) => line.startsWith("src/runtime/gone.ts"))).toBe(true);
  expect(gone.drift.join("\n")).toContain("baseline is stale, run");
});

const RUNTIMES: readonly TraceRuntime[] = ["node", "bun"];

for (const runtime of RUNTIMES) {
  test(`a new file in the featureless load list is ${runtime} drift`, () => {
    const dir = makeRoot(SMALL_DIST);
    const dist = join(dir, "dist");
    const graph = readDist(dist);
    const url = (path: string): string => JSON.stringify(pathToFileURL(join(dist, path)).href);
    const app = `import ${url("index.js")};\nimport ${url("dialects/pg/index.js")};\nprocess.exit(0);\n`;

    const first = traceLoads(dist, runtime, app);
    if ("skipped" in first) {
      // A runtime that is not installed skips here, and fails in CI where it must be.
      expect(process.env.CI === "true" || process.env.CI === "1").toBe(false);
      return;
    }
    expect(first.files).toEqual([
      "dialects/pg/index.js",
      "index.js",
      "shared/aaaaaaaa.js",
      "shared/bbbbbbbb.js",
    ]);
    const listText = first.files.map((path) => graph.files.get(path)?.id ?? path).join("\n");
    expect(loadListFindings(graph, first, listText)).toMatchObject({ problems: [], drift: [] });

    // A static import added to what the app already loads.
    const staticPlant = traceLoads(
      dist,
      runtime,
      `${app.replace("process.exit(0);", "")}import ${url("shared/dddddddd.js")};\nprocess.exit(0);\n`,
    );
    if ("skipped" in staticPlant) throw new Error(staticPlant.skipped);
    const staticFound = loadListFindings(graph, staticPlant, listText);
    expect(staticFound.problems).toEqual([]);
    expect(staticFound.drift).toHaveLength(1);
    expect(staticFound.drift[0]).toContain(
      `now loads shared/dialects/pg/extra, which is not in featureless-${runtime}.txt: a decision is needed`,
    );

    // A dynamic import() is not a static edge, but the app runs it, so the trace sees the file.
    const lazyPlant = traceLoads(
      dist,
      runtime,
      `${app.replace("process.exit(0);", "")}await import(${url("shared/dddddddd.js")});\nprocess.exit(0);\n`,
    );
    if ("skipped" in lazyPlant) throw new Error(lazyPlant.skipped);
    expect(loadListFindings(graph, lazyPlant, listText).drift).toHaveLength(1);

    // A file that stops loading leaves a stale list: drift too, and it names the update command.
    const fewer = traceLoads(dist, runtime, `import ${url("index.js")};\nprocess.exit(0);\n`);
    if ("skipped" in fewer) throw new Error(fewer.skipped);
    const gone = loadListFindings(graph, fewer, listText);
    expect(gone.problems).toEqual([]);
    expect(gone.drift).toEqual([
      `a featureless app on ${runtime} no longer loads dialects/pg/index.js, shared/dialects/pg/quote; baseline is stale, run ${UPDATE_COMMAND}`,
    ]);
    // Each trace spawns the runtime. The default 5 s kills it on a slow runner.
  }, 60_000);
}

test("a runtime that cannot trace is a note, never a problem", () => {
  const dir = makeRoot(SMALL_DIST);
  const graph = readDist(join(dir, "dist"));
  const trace = { runtime: "node", skipped: "node is not on PATH" } as const;
  expect(loadListFindings(graph, trace, "")).toEqual({
    problems: [],
    drift: [],
    notes: ["featureless load on node: not traced, node is not on PATH"],
  });
});

/** The dialect-free list a fixture would commit. */
function dialectList(dir: string): string {
  return dialectFreeFiles(dir).join("\n");
}
