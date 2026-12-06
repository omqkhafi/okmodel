/**
 * What the first call of each lazy module costs, from the unbundled `dist/` on Bun.
 *
 * For every scenario in `first-call-scenarios.ts` the script runs fresh
 * processes, each with a stub driver and no database:
 *
 * - `cold`: the first call that loads the module, in a new process. It is
 *   module load plus first execution. The app's own first read ran before it.
 * - `loaded`: the same call, but the files it loads were imported first. It is
 *   first execution alone, so `cold - loaded` is the load.
 * - `warm`: the same call again in the same process, median of 200.
 * - `bytes` and `files`: what the call adds beyond what the process already
 *   held, from a load trace (the S0 tracer) and the dist import graph.
 *
 * It also times the hot path of the typed calls with the wire stubbed, and
 * prints the audit of every `import()` in the runtime, the adapters, and the
 * dialects. Nothing fails on a number. Timings are one machine and indicative.
 *
 *   bun ./packages/bench/src/first-call.ts [run] [--runs 20] [--only a,b] [--no-hot] [--json path]
 *   bun ./packages/bench/src/first-call.ts audit
 *   bun ./packages/bench/src/first-call.ts hot [--runs 5]
 *
 * Run `bun run build` first. The JSON lands in `results/first-call.json`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { closure, type DistFile, type DistGraph, readDist } from "../../../scripts/dist-graph.js";
import { traceLoads } from "../../../scripts/entry-trace.js";
import { groupTargets, importSites, unmeasured } from "./first-call-audit.js";
import { DIST, median, runProbe, type ProbeMode } from "./first-call-probe.js";
import { SCENARIOS, type Scenario } from "./first-call-scenarios.js";
import { HOT_CALLS, hotChild, type HotCall } from "./first-call-hot.js";

const DEFINITIONS = `Times are milliseconds, median (min-max) over fresh processes, one machine.
- cold: the first call that loads the module, after the app's own first read (and, for a write feature, a first write). Module load plus first execution.
- loaded: the same call with the files it loads imported first. First execution alone. cold - loaded is the load.
- warm: the same call again in the same process, median of 200.
- files, KB: dist files and bytes the call loads beyond what the process held, by load trace.
- class: ordinary = every typed read or write loads it; declared = only an app that declares the option or feature, or makes that call, loads it; error = only a failing or refused call loads it.
`;

const SELF = import.meta.path;
const SRC = join(import.meta.dir, "..", "..", "..");
/** Environment for a probe: no `BUN_OPTIONS` that would change the load. */
const ENV = { ...process.env, BUN_OPTIONS: "" };

/** Min, median, and max of a sample set, in the unit the samples use. */
type Spread = {
  readonly min: number;
  readonly median: number;
  readonly max: number;
  readonly n: number;
};

/** What one scenario produced. */
type Row = {
  readonly id: string;
  readonly call: string;
  readonly class: Scenario["class"];
  readonly modules: readonly string[];
  readonly evidence: string;
  /** Set when the scenario did not run. The numbers are then absent. */
  readonly failed?: string;
  readonly files?: number;
  readonly bytes?: number;
  /** Source modules in the files the call added. */
  readonly loaded?: readonly string[];
  /** The added files are a closed set: nothing they import is missing from the process. */
  readonly closed?: boolean;
  readonly cold?: Spread;
  readonly coldLoaded?: Spread;
  readonly warm?: Spread;
};

function spread(values: readonly number[]): Spread {
  return {
    min: Math.min(...values),
    median: median(values),
    max: Math.max(...values),
    n: values.length,
  };
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}

function spawnProbe(id: string, mode: ProbeMode, preload: readonly string[]): string {
  const ran = Bun.spawnSync([process.execPath, SELF, "child", id, mode, JSON.stringify(preload)], {
    env: ENV,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (ran.exitCode !== 0) {
    throw new Error(
      `${id} ${mode}: exit ${String(ran.exitCode)}\n${ran.stderr.toString().slice(0, 600)}`,
    );
  }
  return ran.stdout.toString().trim().split("\n").pop() ?? "";
}

/** The app text `traceLoads` runs: the probe up to or through the call. */
function traceApp(id: string, mode: "before" | "after"): string {
  const url = (file: string): string =>
    JSON.stringify(pathToFileURL(join(import.meta.dir, file)).href);
  return `import { runProbe } from ${url("first-call-probe.ts")};
import { SCENARIOS } from ${url("first-call-scenarios.ts")};
const scenario = SCENARIOS.find((item) => item.id === ${JSON.stringify(id)});
await runProbe(scenario.build, ${JSON.stringify(mode)});
process.exit(0);
`;
}

function sum(graph: DistGraph, paths: readonly string[]): { files: number; bytes: number } {
  let bytes = 0;
  for (const path of paths) bytes += graph.files.get(path)?.bytes ?? 0;
  return { files: paths.length, bytes };
}

/** Files the call loads beyond what the process held before it, by trace. */
function added(graph: DistGraph, id: string): { paths: readonly string[]; closed: boolean } {
  const before = traceLoads(DIST, "bun", traceApp(id, "before"));
  const after = traceLoads(DIST, "bun", traceApp(id, "after"));
  if (!("files" in before) || !("files" in after)) throw new Error(`${id}: bun could not trace`);
  const had = new Set(before.files);
  const paths = after.files.filter((file) => !had.has(file));
  // The S0 walker: every static import of an added file is held before or added.
  const known = new Set([...had, ...paths]);
  const closed = paths.every((path) => closure(graph, path).every((file) => known.has(file)));
  return { paths, closed };
}

function modulesOf(graph: DistGraph, paths: readonly string[]): readonly string[] {
  const modules = new Set<string>();
  for (const path of paths) {
    const file: DistFile | undefined = graph.files.get(path);
    for (const module of file?.modules ?? []) modules.add(module.replace(/\.tsx?$/, ""));
  }
  return [...modules].sort();
}

function measure(scenario: Scenario, graph: DistGraph, runs: number): Row {
  const head = {
    id: scenario.id,
    call: scenario.call,
    class: scenario.class,
    modules: scenario.modules,
    evidence: scenario.evidence,
  };
  try {
    const found = added(graph, scenario.id);
    const size = sum(graph, found.paths);
    // The first process warms the disk cache and is not recorded.
    spawnProbe(scenario.id, "time", []);
    const cold: number[] = [];
    const warm: number[] = [];
    const loaded: number[] = [];
    for (let run = 0; run < runs; run += 1) {
      const timing = JSON.parse(spawnProbe(scenario.id, "time", [])) as {
        cold: number;
        warm: number | null;
      };
      cold.push(timing.cold);
      if (timing.warm !== null) warm.push(timing.warm);
      const held = JSON.parse(spawnProbe(scenario.id, "time", found.paths)) as { cold: number };
      loaded.push(held.cold);
    }
    return {
      ...head,
      ...size,
      loaded: modulesOf(graph, found.paths),
      closed: found.closed,
      cold: spread(cold),
      coldLoaded: spread(loaded),
      ...(warm.length > 0 ? { warm: spread(warm) } : {}),
    };
  } catch (error) {
    return {
      ...head,
      failed: error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error),
    };
  }
}

const ms = (value: number): string =>
  value >= 10 ? value.toFixed(1) : value >= 1 ? value.toFixed(2) : value.toFixed(3);
const range = (value: Spread | undefined): string =>
  value === undefined ? "-" : `${ms(value.median)} (${ms(value.min)}-${ms(value.max)})`;
const kb = (bytes: number): string => (bytes / 1024).toFixed(1);

function printRows(rows: readonly Row[]): void {
  console.log("| row | trigger | class | files | KB | cold ms | loaded ms | warm ms | n |");
  console.log("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const row of rows) {
    if (row.failed !== undefined) {
      console.log(
        `| ${row.id} | ${row.call} | ${row.class} | - | - | not measured: ${row.failed} | | | |`,
      );
      continue;
    }
    console.log(
      `| ${row.id} | \`${row.call}\` | ${row.class} | ${String(row.files)} | ${kb(row.bytes ?? 0)} | ${range(row.cold)} | ${range(row.coldLoaded)} | ${range(row.warm)} | ${String(row.cold?.n)} |`,
    );
  }
}

type HotRow = { readonly call: string; readonly us: Spread; readonly cpuUs: Spread };

function runHot(runs: number): readonly HotRow[] {
  const out: HotRow[] = [];
  for (const call of HOT_CALLS) {
    const us: number[] = [];
    const cpu: number[] = [];
    for (let run = 0; run < runs; run += 1) {
      const ran = Bun.spawnSync([process.execPath, SELF, "hot-child", call], {
        env: ENV,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (ran.exitCode !== 0)
        throw new Error(`hot ${call}: ${ran.stderr.toString().slice(0, 400)}`);
      const sample = JSON.parse(ran.stdout.toString().trim().split("\n").pop() ?? "") as {
        us: number;
        cpuUs: number;
      };
      us.push(sample.us);
      cpu.push(sample.cpuUs);
    }
    out.push({ call, us: spread(us), cpuUs: spread(cpu) });
  }
  return out;
}

function printHot(rows: readonly HotRow[]): void {
  console.log("| call | wall us/call | cpu us/call | processes |");
  console.log("| --- | ---: | ---: | ---: |");
  for (const row of rows) {
    console.log(
      `| ${row.call} | ${row.us.median.toFixed(2)} (${row.us.min.toFixed(2)}-${row.us.max.toFixed(2)}) | ${row.cpuUs.median.toFixed(2)} (${row.cpuUs.min.toFixed(2)}-${row.cpuUs.max.toFixed(2)}) | ${String(row.us.n)} |`,
    );
  }
}

function printClasses(rows: readonly Row[]): void {
  console.log("| row | class | modules the call loaded | evidence (the condition in code) |");
  console.log("| --- | --- | --- | --- |");
  for (const row of rows) {
    const loaded = (row.loaded ?? []).map((module) => module.replace(/^src\//, "")).join(", ");
    console.log(`| ${row.id} | ${row.class} | ${loaded === "" ? "-" : loaded} | ${row.evidence} |`);
  }
}

function printAudit(rows: readonly Row[] = []): void {
  const sites = importSites(SRC);
  const covered = new Map<string, string[]>();
  for (const scenario of SCENARIOS) {
    for (const module of scenario.modules)
      covered.set(module, [...(covered.get(module) ?? []), scenario.id]);
  }
  // A module a traced call loaded counts as measured, whichever row names it.
  for (const row of rows) {
    for (const module of row.loaded ?? []) {
      const named = covered.get(module) ?? [];
      if (!named.includes(row.id)) covered.set(module, [...named, row.id]);
    }
  }
  console.log(
    `${String(sites.length)} value import() sites, ${String(groupTargets(sites).length)} modules\n`,
  );
  console.log("| module | sites (file:line, function) | measured by | not measured because |");
  console.log("| --- | --- | --- | --- |");
  for (const group of groupTargets(sites)) {
    const where = group.sites
      .map((site) => `${site.file.replace(/^src\//, "")}:${String(site.line)} ${site.within}`)
      .join("; ");
    const by = covered.get(group.target);
    console.log(
      `| ${group.target} | ${where} | ${by?.join(", ") ?? "-"} | ${by === undefined ? (unmeasured(group.target) ?? "NO SCENARIO") : ""} |`,
    );
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "run";
  if (command === "child") {
    const scenario = SCENARIOS.find((item) => item.id === process.argv[3]);
    if (scenario === undefined) throw new Error(`no scenario ${String(process.argv[3])}`);
    await runProbe(
      scenario.build,
      process.argv[4] as ProbeMode,
      JSON.parse(process.argv[5] ?? "[]"),
    );
    process.exit(0);
  }
  if (command === "hot-child") {
    await hotChild(process.argv[3] as HotCall);
    process.exit(0);
  }
  if (command === "audit") return printAudit();
  const started = performance.now();
  const hotRuns = Number(flag("runs") ?? 5);
  if (command === "hot") {
    printHot(runHot(hotRuns));
    return;
  }
  const runs = Number(flag("runs") ?? 20);
  const only = flag("only")?.split(",");
  const graph = readDist(DIST);
  const rows: Row[] = [];
  for (const scenario of SCENARIOS) {
    if (only !== undefined && !only.includes(scenario.id)) continue;
    process.stderr.write(`${scenario.id}\n`);
    rows.push(measure(scenario, graph, runs));
  }
  const hot = process.argv.includes("--no-hot") ? [] : runHot(hotRuns);
  const seconds = (performance.now() - started) / 1000;
  const output = {
    bun: Bun.version,
    platform: `${process.platform} ${process.arch}`,
    runs,
    unit: "ms; median (min-max) over fresh processes",
    seconds: Math.round(seconds),
    rows,
    hot,
  };
  console.log(
    `bun ${Bun.version}, ${output.platform}, ${String(runs)} fresh processes per row and column\n`,
  );
  console.log(DEFINITIONS);
  printRows(rows);
  console.log("");
  if (hot.length > 0) printHot(hot);
  console.log("\n## Class and evidence\n");
  printClasses(rows);
  console.log("\n## Audit\n");
  printAudit(rows);
  console.log(`\nrun time ${String(output.seconds)} s`);
  const path = flag("json") ?? join(import.meta.dir, "..", "results", "first-call.json");
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(output, null, 2)}\n`);
}

await main();
