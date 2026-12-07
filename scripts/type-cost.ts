/**
 * Measures type cost with TypeScript 7's own diagnostics and prints the table.
 *
 * The gated numbers compile fixtures against the built `.d.ts` files with
 * `skipLibCheck`, which is what a consumer project pays. The same fixtures
 * compiled against library source are reported and are not gated. Check time
 * is reported and is not a ceiling.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateFixture } from "../packages/harness/src/fixtures.js";
import { writeOperatorProject } from "../packages/spikes/src/safety/projects.js";
import {
  parseDiagnostics,
  runTsc as runProjectTsc,
} from "../packages/spikes/src/types/diagnostics.js";
import {
  writeColumnProject,
  writeProductionEmittedProject,
  writeProductionInferredProject,
  writeQueryProject,
  writeValidateProject,
  type LibraryTarget,
} from "./type-projects.js";
import { repoRoot } from "./root.js";

/** Counters parsed from `tsc --extendedDiagnostics`, plus which trace flags exist. */
export type TypeCostReport = {
  /** `tsc --version`, such as `7.0.2`. */
  readonly compiler: string;
  /** Project the diagnostics were collected from, relative to the repository root. */
  readonly project: string;
  /** `Instantiations` from the diagnostic block. */
  readonly instantiations: number;
  /** `Check time` in seconds. */
  readonly checkTimeSeconds: number;
  /** `Memory used`, in kilobytes. */
  readonly memoryUsedKb: number;
  /** `Types` from the diagnostic block. */
  readonly types: number;
  /** Every `Name: value` line the compiler printed, as a number. */
  readonly fields: Readonly<Record<string, number>>;
  /** Trace-related flags present in `tsc --help --all`. */
  readonly traceOptions: readonly string[];
};

const projectRelative = "tests/fixtures/type-cost";
const traceFlags = ["generateTrace", "traceResolution"] as const;

/**
 * Runs the TypeScript 7 compiler on the trivial type project and parses its diagnostics.
 */
export function measureTypeCost(): TypeCostReport {
  const root = repoRoot();
  const project = join(root, projectRelative);
  const diagnostics = runTsc([
    "--noEmit",
    "--pretty",
    "false",
    "--extendedDiagnostics",
    "-p",
    project,
  ]);
  const fields = parseDiagnosticFields(diagnostics);
  const version = runTsc(["--version"]).match(/(\d+\.\d+\.\d+)/);
  if (version?.[1] === undefined) {
    throw new Error(`tsc --version did not report a version\n${runTsc(["--version"])}`);
  }
  return {
    compiler: version[1],
    project: projectRelative,
    instantiations: requireField(fields, "Instantiations"),
    checkTimeSeconds: requireField(fields, "Check time"),
    memoryUsedKb: requireField(fields, "Memory used"),
    types: requireField(fields, "Types"),
    fields,
    traceOptions: traceOptionsPresent(runTsc(["--help", "--all"])),
  };
}

/** Column-type sample measured beside the table fixtures. */
const columnProject = "tests/fixtures/type-cost-columns";

/** Instantiations and types for the column-type sample. */
export type ColumnTypeCost = {
  readonly project: string;
  readonly instantiations: number;
  readonly types: number;
  readonly checkTimeSeconds: number;
};

/** One fixture measured for the ceilings. */
export type TypeBudgetRow = {
  readonly label: string;
  readonly tables: number;
  readonly instantiations: number;
  readonly types: number;
  readonly checkTimeSeconds: number;
};

/** Instantiations added when the fixture grows from one size to the next. */
export type PerTableCost = {
  readonly fromTables: number;
  readonly toTables: number;
  readonly instantiations: number;
};

/** Source-compiled fixtures. Reported, not gated. */
export type SourceTypeCost = {
  readonly rows: readonly TypeBudgetRow[];
  readonly perAddedTable: readonly PerTableCost[];
  readonly taggedOperatorSurcharge: number;
};

/** Fixture rows the report reads. */
export type TypeBudgetCore = {
  readonly rows: readonly TypeBudgetRow[];
  readonly perAddedTable: readonly PerTableCost[];
  readonly taggedOperatorSurcharge: number;
};

/** Ceiling inputs written next to the trivial measurement. */
export type TypeBudgetReport = TypeBudgetCore & {
  /** The same fixtures compiled against library source. Not gated. */
  readonly source: SourceTypeCost;
  /** Column sample compiled against declarations. Gated. */
  readonly columns: ColumnTypeCost;
  /** Read queries on 10, 50, and 200 tables. Gated by the D133 inferred-200 ceilings. */
  readonly queries: readonly TypeBudgetRow[];
  /** `validators(app)`, `Infer`, and `Input<typeof table>` on one table. Printed, not gated. */
  readonly validate: TypeBudgetRow;
  /** The 200-table query probe with a rule declared and `validators(app)` called. Gated apart (D176). */
  readonly queryValidate: TypeBudgetRow;
  /**
   * The 200-table query probe plus one call each of `page`, then `aggregate`, then a
   * `manyThrough` include and filter, added in that order. The last row is gated apart
   * (D176); the others show what each feature costs.
   */
  readonly queryFeatures: readonly TypeBudgetRow[];
  /** The 200-table query probe plus a chain of two presets with arguments and a `find`. Gated apart (D176). */
  readonly queryPresets: TypeBudgetRow;
  /** The 200-table query probe plus a `tx` callback with a locked `find`, an `update`, and `afterCommit`. Gated apart (D176). */
  readonly queryTx: TypeBudgetRow;
  /** The 200-table query probe plus a `batch` of an insert, an update and a delete. Printed, not gated. */
  readonly queryBatch: TypeBudgetRow;
  /** The 200-table query probe plus one function and one trigger. Printed, not gated. */
  readonly queryRoutines: TypeBudgetRow;
};

/**
 * Writes the trivial measurement and the ceiling report as JSON.
 */
function writeReport(report: {
  readonly trivial: TypeCostReport;
  readonly budgets: TypeBudgetReport;
  readonly columns: ColumnTypeCost;
  readonly columnsSource: ColumnTypeCost;
}): void {
  const results = join(repoRoot(), "packages", "bench", "results");
  mkdirSync(results, { recursive: true });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  writeFileSync(join(results, "type-cost.json"), json);
  process.stdout.write(json);
}

/**
 * Measures the fixture sizes the D127 ceilings name.
 *
 * Projects are written under a temporary directory and deleted afterwards.
 *
 * @returns Rows, the per-table rate, and the operator surcharge
 */
export function measureTypeBudgets(): TypeBudgetReport {
  const root = join(tmpdir(), `okm-type-budgets-${String(Date.now())}`);
  mkdirSync(root, { recursive: true });
  try {
    const declarations = emitLibraryDeclarations();
    const operators = emitOperatorDeclarations(join(root, "operators"));
    const columnDir = join(root, "columns");
    writeColumnProject(columnDir, declarations);
    const columns = measureProjectFile(columnDir, "columns-declarations");
    const rows = measureFixtureRows(join(root, "consumer"), { declarations }, operators);
    const queries = ([10, 50, 200] as const).map((tables) =>
      measureProject(join(root, "consumer"), `query-${String(tables)}`, tables, (dir) => {
        writeQueryProject(dir, generateFixture({ seed: 1, tables }), { declarations });
      }),
    );
    queries.push(
      measureProject(join(root, "consumer"), "query-200+extensions", 200, (dir) => {
        writeQueryProject(
          dir,
          generateFixture({ seed: 1, tables: 200 }),
          { declarations },
          {
            extensions: 12,
          },
        );
      }),
    );
    const sourceRows = measureFixtureRows(join(root, "source"));
    const source = budgetReport(sourceRows);
    const validate = measureProject(join(root, "consumer"), "validate-input", 1, (dir) => {
      writeValidateProject(dir, { declarations });
    });
    const queryValidate = measureProject(
      join(root, "consumer"),
      "query-200-validate",
      200,
      (dir) => {
        writeQueryProject(
          dir,
          generateFixture({ seed: 1, tables: 200 }),
          { declarations },
          {
            validate: true,
          },
        );
      },
    );
    const queryFeatures = (
      [["page"], ["page", "aggregate"], ["page", "aggregate", "through"]] as const
    ).map((features) =>
      measureProject(join(root, "consumer"), `query-200+${features.join("+")}`, 200, (dir) => {
        writeQueryProject(
          dir,
          generateFixture({ seed: 1, tables: 200 }),
          { declarations },
          { features },
        );
      }),
    );
    const [queryPresets, queryTx, queryBatch] = (["presets", "tx", "batch"] as const).map(
      (feature) =>
        measureProject(join(root, "consumer"), `query-200+${feature}`, 200, (dir) => {
          writeQueryProject(
            dir,
            generateFixture({ seed: 1, tables: 200 }),
            { declarations },
            { features: [feature] },
          );
        }),
    );
    if (queryPresets === undefined || queryTx === undefined || queryBatch === undefined)
      throw new Error("probe rows missing");
    const queryRoutines = measureProject(
      join(root, "consumer"),
      "query-200+routines",
      200,
      (dir) => {
        writeQueryProject(
          dir,
          generateFixture({ seed: 1, tables: 200 }),
          { declarations },
          { routines: true },
        );
      },
    );
    return {
      ...budgetReport(rows),
      source: {
        rows: source.rows,
        perAddedTable: source.perAddedTable,
        taggedOperatorSurcharge: source.taggedOperatorSurcharge,
      },
      columns,
      queries,
      validate,
      queryValidate,
      queryFeatures,
      queryPresets,
      queryTx,
      queryBatch,
      queryRoutines,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function measureFixtureRows(
  root: string,
  target?: LibraryTarget,
  operators?: string,
): TypeBudgetRow[] {
  const rows: TypeBudgetRow[] = [];
  for (const tables of [50, 200, 500] as const) {
    const fixture = generateFixture({ seed: 1, tables });
    rows.push(
      measureProject(root, `inferred-${String(tables)}`, tables, (dir) => {
        writeProductionInferredProject(dir, fixture, target);
      }),
    );
  }
  // R4: the 250-table probe. Table generation is prefix-stable (each table
  // only references earlier tables), so the first 250 tables of the seed-1
  // 500-table fixture are exactly what a 250-table fixture would be.
  const twoFifty = generateFixture({ seed: 1, tables: 500 });
  rows.push(
    measureProject(root, "inferred-250", 250, (dir) => {
      writeProductionInferredProject(
        dir,
        { ...twoFifty, tableCount: 250, tables: twoFifty.tables.slice(0, 250) },
        target,
      );
    }),
  );
  const twoHundred = generateFixture({ seed: 1, tables: 200 });
  rows.push(
    measureProject(root, "emitted-200", 200, (dir) => {
      writeProductionEmittedProject(dir, twoHundred);
    }),
  );
  rows.push(
    measureProject(root, "equality-200", 200, (dir) => {
      writeOperatorProject(dir, twoHundred, "equality", operators);
    }),
  );
  rows.push(
    measureProject(root, "tagged-200", 200, (dir) => {
      writeOperatorProject(dir, twoHundred, "tagged", operators);
    }),
  );
  return rows;
}

/**
 * Builds the ceiling report from measured rows.
 *
 * @param rows - Inferred, emitted, and operator projects
 * @returns Rows, the per-table rate, and the tagged-operator surcharge
 */
export function budgetReport(rows: readonly TypeBudgetRow[]): TypeBudgetCore {
  const tagged = rowNamed(rows, "tagged-200");
  const equality = rowNamed(rows, "equality-200");
  return {
    rows,
    perAddedTable: [
      perTable(rowNamed(rows, "inferred-50"), rowNamed(rows, "inferred-200")),
      perTable(rowNamed(rows, "inferred-200"), rowNamed(rows, "inferred-500")),
    ],
    taggedOperatorSurcharge: tagged.instantiations - equality.instantiations,
  };
}

function measureProject(
  root: string,
  label: string,
  tables: number,
  write: (dir: string) => void,
): TypeBudgetRow {
  const dir = join(root, label);
  write(dir);
  const ran = runProjectTsc(
    ["--noEmit", "--pretty", "false", "--extendedDiagnostics", "-p", dir],
    repoRoot(),
  );
  if (ran.exitCode !== 0) {
    throw new Error(`${label} failed to typecheck\n${ran.output}`);
  }
  const diagnostics = parseDiagnostics(ran.output, ran.exitCode);
  return {
    label,
    tables,
    instantiations: diagnostics.instantiations,
    types: diagnostics.types,
    checkTimeSeconds: diagnostics.checkTimeSeconds,
  };
}

function perTable(earlier: TypeBudgetRow, later: TypeBudgetRow): PerTableCost {
  const added = later.tables - earlier.tables;
  if (added <= 0) {
    throw new Error(`type-cost: ${later.label} does not add tables after ${earlier.label}`);
  }
  return {
    fromTables: earlier.tables,
    toTables: later.tables,
    instantiations: (later.instantiations - earlier.instantiations) / added,
  };
}

function rowNamed(rows: readonly TypeBudgetRow[], label: string): TypeBudgetRow {
  const row = rows.find((entry) => entry.label === label);
  if (row === undefined) {
    throw new Error(`type-cost: missing ${label}`);
  }
  return row;
}

function runTsc(args: readonly string[]): string {
  const proc = Bun.spawnSync(["bunx", "tsc", ...args], {
    cwd: repoRoot(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = `${proc.stdout.toString()}${proc.stderr.toString()}`;
  if (proc.exitCode !== 0 && !args.includes("--help")) {
    throw new Error(`tsc ${args.join(" ")} exited ${String(proc.exitCode)}\n${output}`);
  }
  return output;
}

function parseDiagnosticFields(output: string): Record<string, number> {
  const fields: Record<string, number> = {};
  for (const line of output.split("\n")) {
    const match = /^([A-Za-z][^:]*):\s+(\S+)\s*$/.exec(line.trim());
    if (match?.[1] === undefined || match[2] === undefined) {
      continue;
    }
    fields[match[1]] = parseDiagnosticValue(match[2]);
  }
  if (Object.keys(fields).length === 0) {
    throw new Error(`tsc --extendedDiagnostics printed no counters\n${output}`);
  }
  return fields;
}

function parseDiagnosticValue(raw: string): number {
  const trimmed = raw.endsWith("K") || raw.endsWith("s") ? raw.slice(0, -1) : raw;
  const value = Number(trimmed);
  if (Number.isNaN(value)) {
    throw new Error(`tsc diagnostic value is not a number: ${raw}`);
  }
  return value;
}

function requireField(fields: Readonly<Record<string, number>>, name: string): number {
  const value = fields[name];
  if (value === undefined) {
    throw new Error(`tsc --extendedDiagnostics did not report ${name}`);
  }
  return value;
}

function traceOptionsPresent(help: string): readonly string[] {
  return traceFlags.filter((flag) => help.includes(`--${flag}`));
}

/**
 * Measures the column-type sample.
 *
 * @returns Instantiations, types, and check time
 */
export function measureColumnTypes(): ColumnTypeCost {
  const output = runTsc([
    "--noEmit",
    "--pretty",
    "false",
    "--extendedDiagnostics",
    "-p",
    join(repoRoot(), columnProject),
  ]);
  const fields = parseDiagnosticFields(output);
  return {
    project: columnProject,
    instantiations: requireField(fields, "Instantiations"),
    types: requireField(fields, "Types"),
    checkTimeSeconds: requireField(fields, "Check time"),
  };
}

/**
 * Emits library declarations the consumer fixtures import.
 *
 * Uses the package build config so the `.d.ts` layout matches `okmodel` and
 * `okmodel/pg`. `bun run build` replaces `dist/` afterwards.
 *
 * @returns The `dist/` declaration root
 */
function emitLibraryDeclarations(): string {
  const ran = runProjectTsc(["-p", join(repoRoot(), "tsconfig.build.json")], repoRoot());
  if (ran.exitCode !== 0) {
    throw new Error(`declaration emit failed\n${ran.output}`);
  }
  return join(repoRoot(), "dist");
}

/**
 * Emits the spike operator types as declarations.
 *
 * Tagged operators are not in the package yet. The consumer probe still reads
 * declarations, not the spike function bodies.
 *
 * @param dir - Output directory
 * @returns Directory of the emitted `.d.ts` files
 */
function emitOperatorDeclarations(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const outDir = join(dir, "out");
  const safety = join(repoRoot(), "packages/spikes/src/safety");
  const config = join(dir, "tsconfig.json");
  writeFileSync(
    config,
    `${JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          declaration: true,
          emitDeclarationOnly: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "es2023",
          skipLibCheck: true,
          rootDir: safety,
          outDir,
        },
        files: [
          join(safety, "errors.ts"),
          join(safety, "eq-where.ts"),
          join(safety, "operators.ts"),
        ],
      },
      null,
      2,
    )}\n`,
  );
  const ran = runProjectTsc(["-p", config], repoRoot());
  if (ran.exitCode !== 0) {
    throw new Error(`operator declaration emit failed\n${ran.output}`);
  }
  return outDir;
}

/** One row of the type-cost table. */
export type TypeCostLine = {
  /** Probe name, such as `inferred-200`. */
  readonly probe: string;
  /** Instantiations TypeScript reported. */
  readonly instantiations: number;
  /** Types TypeScript reported. Zero when the row is a rate. */
  readonly types: number;
};

/**
 * Rows the pull-request summary prints.
 *
 * @param report - Measured budgets
 * @returns One line per probe, in a stable order
 */
export function typeCostLines(report: TypeBudgetReport): readonly TypeCostLine[] {
  const lines: TypeCostLine[] = report.rows.map((row) => ({
    probe: row.label,
    instantiations: row.instantiations,
    types: row.types,
  }));
  for (const step of report.perAddedTable) {
    lines.push({
      probe: `${String(step.fromTables)} to ${String(step.toTables)} per table`,
      instantiations: step.instantiations,
      types: 0,
    });
  }
  lines.push({
    probe: "tagged operator surcharge",
    instantiations: report.taggedOperatorSurcharge,
    types: 0,
  });
  lines.push({
    probe: report.columns.project,
    instantiations: report.columns.instantiations,
    types: report.columns.types,
  });
  for (const row of report.queries) lines.push(lineFromRow(row));
  lines.push(lineFromRow(report.validate));
  lines.push(lineFromRow(report.queryValidate));
  for (const row of report.queryFeatures) lines.push(lineFromRow(row));
  lines.push(lineFromRow(report.queryPresets));
  lines.push(lineFromRow(report.queryTx));
  lines.push(lineFromRow(report.queryBatch));
  lines.push(lineFromRow(report.queryRoutines));
  return lines;
}

/**
 * Markdown table for {@link typeCostLines}.
 *
 * @param lines - Probe rows
 * @returns A table ending in a newline
 */
export function typeCostMarkdown(lines: readonly TypeCostLine[]): string {
  const body = lines.map(
    (line) =>
      `| ${line.probe} | ${formatCount(line.instantiations)} | ${formatCount(line.types)} |`,
  );
  return `| Probe | Instantiations | Types |\n| --- | ---: | ---: |\n${body.join("\n")}\n`;
}

function lineFromRow(row: TypeBudgetRow): TypeCostLine {
  return { probe: row.label, instantiations: row.instantiations, types: row.types };
}

function formatCount(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1);
}

if (import.meta.main) {
  try {
    const budgets = measureTypeBudgets();
    const columnsSource = measureColumnTypes();
    writeReport({
      trivial: measureTypeCost(),
      budgets,
      columns: budgets.columns,
      columnsSource,
    });
    process.stdout.write(`\n${typeCostMarkdown(typeCostLines(budgets))}\n`);
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

function measureProjectFile(dir: string, project: string): ColumnTypeCost {
  const ran = runProjectTsc(
    ["--noEmit", "--pretty", "false", "--extendedDiagnostics", "-p", dir],
    repoRoot(),
  );
  if (ran.exitCode !== 0) {
    throw new Error(`${project} failed to typecheck\n${ran.output}`);
  }
  const diagnostics = parseDiagnostics(ran.output, ran.exitCode);
  return {
    project,
    instantiations: diagnostics.instantiations,
    types: diagnostics.types,
    checkTimeSeconds: diagnostics.checkTimeSeconds,
  };
}
