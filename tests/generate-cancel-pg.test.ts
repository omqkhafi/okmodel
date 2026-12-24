/**
 * Ctrl+D at a question `okm generate` asks is a cancellation, not a bug.
 *
 * A real pseudo-terminal types the answers that lead to each question and ends the input there:
 * the allow and reason questions, a rename, the value of a required column, which column to copy,
 * a constant, and an SQL expression. The run stops with `cancelled`, writes nothing, leaves the
 * rows alone, and does not print the line that marks an unexpected failure.
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
// `okmPty` starts real processes: a cancel is typed on a terminal and ends the run.
import { hasPty, okmPty, stripAnsi } from "./cli-output-harness.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const CTRL_D = "\u0004";

/** One table, `tasks`, whose columns are the given `name: builder` lines. */
function schemaText(columns: readonly string[]): string {
  return [
    `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
    'export const app = schema({ tables: [table("tasks", {',
    "  id: t.integer().primaryKey(),",
    ...columns.map((line) => `  ${line},`),
    "})] });",
    "",
  ].join("\n");
}

const NULLABLE = (name: string): string => `${name}: t.text().nullable()`;

function configText(database: string): string {
  return [
    `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
    "export default defineConfig({",
    '  schema: "./schema.ts",',
    `  database: ${JSON.stringify(database)},`,
    "});",
    "",
  ].join("\n");
}

/** What one run changes in `tasks`, the answers typed, and the question the run must reach. */
type Scenario = {
  readonly before: readonly string[];
  readonly after: readonly string[];
  readonly answers: readonly string[];
  /** The last question the run asks before the input ends. */
  readonly question: string;
};

async function cancelledAt(scenario: Scenario): Promise<void> {
  const database = await createIsolatedDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "okm-generate-cancel-"));
  const sql = openPostgres(database.url);
  try {
    writeFileSync(join(cwd, "okmodel.config.ts"), configText(database.url));
    writeFileSync(join(cwd, "schema.ts"), schemaText(scenario.before));
    expect((await okm(cwd, ["generate", "init"])).code).toBe(0);
    expect((await okm(cwd, ["migrate", "apply"])).code).toBe(0);
    await sql.unsafe("insert into tasks (id) select n from generate_series(1, 5) as n");
    writeFileSync(join(cwd, "schema.ts"), schemaText(scenario.after));
    const before = readdirSync(join(cwd, "migrations")).sort();
    const ran = await okmPty(cwd, ["generate", "next_change"], { answers: scenario.answers });
    const output = stripAnsi(ran.output);
    expect(output).toContain(scenario.question);
    expect(output).not.toContain("I did not expect this");
    expect(output).not.toContain("Aborted with Ctrl+D");
    expect(output).toContain("error cancelled: Cancelled at the prompt.");
    expect(ran.code).toBe(1);
    expect(readdirSync(join(cwd, "migrations")).sort()).toEqual(before);
    const kept = await sql`select count(*)::int as n from tasks`;
    expect(kept[0]?.n).toBe(5);
  } finally {
    await sql.end({ timeout: 5 });
    rmSync(cwd, { recursive: true, force: true });
    await database.close();
  }
}

/** Dropping `note` is a data loss `okm generate` asks the person to allow. */
const DROP: Pick<Scenario, "before" | "after"> = {
  before: [NULLABLE("note")],
  after: [],
};

/** A required column, `title`, with two text columns it can copy from. */
const REQUIRED: Pick<Scenario, "before" | "after"> = {
  before: [NULLABLE("first"), NULLABLE("second")],
  after: [NULLABLE("first"), NULLABLE("second"), "title: t.text()"],
};

const CASES: readonly { readonly name: string; readonly scenario: Scenario }[] = [
  {
    name: "the Allow it? question",
    scenario: { ...DROP, answers: [CTRL_D], question: "Allow it? [y/N]" },
  },
  {
    name: "the reason question",
    scenario: { ...DROP, answers: ["y", CTRL_D], question: "Reason (Enter for" },
  },
  {
    name: "the rename question",
    scenario: {
      before: [NULLABLE("note")],
      after: [NULLABLE("memo")],
      answers: [CTRL_D],
      question: "Choose [1/2]: ",
    },
  },
  {
    name: "the question for the value of a required column",
    scenario: { ...REQUIRED, answers: [CTRL_D], question: "Choose [1-4]: " },
  },
  {
    name: "the question for which column to copy",
    scenario: { ...REQUIRED, answers: ["1", CTRL_D], question: "Which column? [first/second]: " },
  },
  {
    name: "the question for a constant",
    scenario: { ...REQUIRED, answers: ["2", CTRL_D], question: "Type the constant: " },
  },
  {
    name: "the question for an SQL expression",
    scenario: { ...REQUIRED, answers: ["3", CTRL_D], question: "Type the SQL expression: " },
  },
];

for (const { name, scenario } of CASES) {
  postgresTest(
    gate,
    `Ctrl+D at ${name} is a cancellation and writes nothing`,
    async () => {
      if (!hasPty) return;
      await cancelledAt(scenario);
    },
    120_000,
  );
}
