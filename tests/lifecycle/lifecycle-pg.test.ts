/**
 * Property: the migrate / push CLI contract holds over random schemas.
 *
 * The case count is `OKM_LIFECYCLE_CASES` (default 20). CI sets that to 20 and
 * `OKM_LIFECYCLE_TIER=pr`, which fails the run above 240 seconds. A random draw
 * (`OKM_LIFECYCLE_RANDOM=1`) has 600 seconds instead.
 *
 * Each case also draws a role, a start state, a namespace, and a project place.
 * It still ends at check ok, migrate verify ok, generate with no changes, and
 * no scratch objects left behind.
 *
 * Only runs when `OKM_LIFECYCLE=1` so the ordinary Postgres suite stays fast.
 * Known open bugs are skipped by id; anything else fails with a copyable schema.
 */

import fc from "fast-check";
import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../../packages/harness/src/postgres-test.js";
import { OkmError } from "../../src/contracts/error.js";
import { schema, table, t } from "../../src/dialects/pg/index.js";
import { repoRoot } from "../../scripts/root.js";
import { lifecycleCaseArb } from "./grammar.js";
import {
  formatLifecycleReport,
  formatSlowestCases,
  knownSkipExceedsBudget,
  type LifecycleCaseTime,
  type LifecycleReport,
} from "./report.js";
import { runLifecycleCase } from "./run.js";
import {
  tagsFor,
  type ClashKind,
  type ColumnModel,
  type Evolution,
  type HostileRole,
  type HostileStart,
  type IndexModel,
  type LifecycleCase,
  type LifecycleCasing,
  type ProjectPlace,
  type SchemaModel,
} from "./model.js";

const gate = await loadPostgresGate();
const root = repoRoot();

const ENABLED = process.env.OKM_LIFECYCLE === "1";
const CASES = Math.max(1, Number(process.env.OKM_LIFECYCLE_CASES ?? "20"));
const SLOW_CASE_MS = 30_000;
const RANDOM = process.env.OKM_LIFECYCLE_RANDOM === "1";
// Case time follows the draw. A `generated` column with `role-creator` takes about
// 100 s (three CLI calls of about 13.5 s), so a random draw runs from 43 s to over
// 300 s on CI while the fixed seed runs 43 to 57 s. The random draw gets 720 s for
// the test and 600 s for the time check. Both are hang guards, not a performance
// gate (size is a report, D354). The fixed seeds keep their own numbers.
const FIXED_TEST_MS = Math.max(180_000, CASES * 15_000);
const RANDOM_TEST_MS = 720_000;
const FIXED_BUDGET_MS = 240_000;
const RANDOM_BUDGET_MS = 600_000;
const SEED = Number(
  process.env.OKM_LIFECYCLE_SEED ??
    (RANDOM ? String((Math.random() * 0x100000000) >>> 0) : "20261024"),
);

postgresTest(
  gate,
  "random migration lifecycle keeps generate/check/apply/push invariants",
  async () => {
    if (!ENABLED) {
      console.warn("[lifecycle] skipped (set OKM_LIFECYCLE=1 to run)");
      return;
    }
    await runLifecycleSample(SEED, CASES, RANDOM ? RANDOM_BUDGET_MS : FIXED_BUDGET_MS);
  },
  RANDOM ? RANDOM_TEST_MS : FIXED_TEST_MS,
);

postgresTest(
  gate,
  "seed 369021065 keeps known skips inside the sampling bound",
  async () => {
    if (!ENABLED) return;
    await runLifecycleSample(369021065, 20, FIXED_BUDGET_MS);
  },
  Math.max(180_000, 20 * 15_000),
);

postgresTest(
  gate,
  "a snake schema and a camel schema apply, and a collision or a long name is refused",
  async () => {
    const snake = await runLifecycleCase(
      root,
      plainCase("snake", "publishedNotes", "publishedAt"),
      1,
    );
    const camel = await runLifecycleCase(
      root,
      plainCase("camel", "published_notes", "published_at"),
      2,
    );
    // Throw the error text first: `expect(ok).toBe(true)` would print only a boolean.
    if (!snake.ok) throw new Error(`snake apply failed: ${snake.error}`);
    if (!camel.ok) throw new Error(`camel apply failed: ${camel.error}`);

    const collision = refused(() =>
      schema({
        casing: "snake",
        tables: [table("notes", { userID: t.text(), user_id: t.text() })],
      }),
    );
    expect(collision.code).toBe("OKM1023");
    const longKey = `n${"x".repeat(63)}`;
    const long = refused(() =>
      schema({
        casing: "camel",
        tables: [table("notes", { [longKey]: t.text() })],
      }),
    );
    expect(long.code).toBe("OKM1122");
    expect(Buffer.byteLength(longKey)).toBeGreaterThan(63);
  },
  180_000,
);

postgresTest(
  gate,
  "seed 794248870 refuses a foreign okm_steps before the index step",
  async () => {
    await expectLifecycle(seed794248870(), 794248870);
  },
  180_000,
);

postgresTest(
  gate,
  "seed 3095607538 refuses a foreign okm_steps before the index step",
  async () => {
    await expectLifecycle(seed3095607538(), 3095607538);
  },
  180_000,
);

postgresTest(
  gate,
  "seed 2954186523 pushes a populated column drop with --allow-data-loss",
  async () => {
    await expectLifecycle(seed2954186523(), 2954186523);
  },
  180_000,
);

postgresTest(
  gate,
  "seed 3054527222 refuses a foreign okm_steps before the index step",
  async () => {
    await expectLifecycle(seed3054527222(), 3054527222);
  },
  180_000,
);

postgresTest(
  gate,
  "an empty column drop still pushes with no data-loss flag",
  async () => {
    await expectLifecycle(emptyDrop(), 17);
  },
  180_000,
);

async function runLifecycleSample(seed: number, cases: number, budgetMs: number): Promise<void> {
  console.log(
    `[lifecycle] seed=${String(seed)} cases=${String(cases)} (set OKM_LIFECYCLE_SEED to replay)`,
  );
  const started = Date.now();
  const report: { ran: number; passed: number; known: number; unknown: number } = {
    ran: 0,
    passed: 0,
    known: 0,
    unknown: 0,
  };
  const times: LifecycleCaseTime[] = [];
  let lastUnknown: string | undefined;
  const finish = (): LifecycleReport => report;
  const summary = (elapsedMs: number): string =>
    `${formatLifecycleReport(finish())} elapsedMs=${String(elapsedMs)} ${formatSlowestCases(times)}`;
  try {
    await fc.assert(
      fc.asyncProperty(lifecycleCaseArb, async (item) => {
        report.ran += 1;
        const caseStarted = Date.now();
        const outcome = await runLifecycleCase(root, item, seed);
        const time = { ms: Date.now() - caseStarted, tags: item.tags };
        times.push(time);
        // The run line below is unreachable when the test timeout ends the run, so a slow case names itself.
        if (time.ms > SLOW_CASE_MS) {
          console.warn(`[lifecycle] slow case ${formatSlowestCases([time], 1)}`);
        }
        if (outcome.ok) {
          report.passed += 1;
          return true;
        }
        if (outcome.known !== undefined) {
          report.known += 1;
          console.warn(`[lifecycle] skipped known ${outcome.known}`);
          return true;
        }
        report.unknown += 1;
        lastUnknown = outcome.error;
        // Throw so fast-check shrinks against the real message and the report
        // includes the copyable schema.
        throw new Error(outcome.error);
      }),
      {
        seed,
        numRuns: cases,
        verbose: fc.VerbosityLevel.None,
        // Allow shrinks; stop early once a minimal unknown failure is in hand.
        endOnFailure: true,
        // Prefer structured shrink of the case over a long error string.
        includeErrorInReport: true,
      },
    );
  } catch (error) {
    const elapsedMs = Date.now() - started;
    console.log(summary(elapsedMs));
    if (lastUnknown !== undefined) {
      const lines = lastUnknown.split("\n").length;
      if (lines > 15) {
        throw new Error(
          `Lifecycle failure repro is ${String(lines)} lines (>15). Stop and ask.\n\n${lastUnknown}`,
        );
      }
    }
    throw error;
  }
  const elapsedMs = Date.now() - started;
  console.log(summary(elapsedMs));
  // A flat quarter fails a 20-case draw at 6 known skips. This grammar skips
  // near a fifth of cases, so that is ordinary noise and it blocks a release.
  // Fail when the count sits above the 25% mean plus three binomial standard
  // deviations: known > N*0.25 + 3*sqrt(N*0.25*0.75). That is 11 or more of
  // 20, and 98 or more of 300. An unknown failure still throws above.
  if (knownSkipExceedsBudget(finish())) {
    throw new Error(
      `${formatLifecycleReport(finish())} seed=${String(seed)}: known skips exceed N*0.25 + 3*sqrt(N*0.25*0.75)`,
    );
  }
  if (process.env.OKM_LIFECYCLE_TIER === "pr" && elapsedMs > budgetMs) {
    throw new Error(
      `PR-tier lifecycle run${budgetMs === RANDOM_BUDGET_MS ? " (random draw)" : ""} exceeded ${String(budgetMs / 60_000)} minutes (${String(elapsedMs)} ms). Stop and ask.`,
    );
  }
}

async function expectLifecycle(item: LifecycleCase, seed: number): Promise<void> {
  const outcome = await runLifecycleCase(root, item, seed);
  if (!outcome.ok) throw new Error(outcome.error);
}

function seed794248870(): LifecycleCase {
  return tracked({
    casing: "camel",
    namespace: "appns",
    tenancy: false,
    name: "o'neil",
    columns: [identity(), text("title"), domainWeight()],
    evolutions: [addIndex("title")],
    withRows: true,
    role: "owner",
    start: "clash",
    clash: "steps",
    place: "spaces",
  });
}

function seed3095607538(): LifecycleCase {
  return tracked({
    casing: "omit",
    namespace: "appns",
    tenancy: true,
    name: "notes",
    columns: [identity(), text("title"), integerN(), varcharExtra()],
    evolutions: [addIndex("title")],
    withRows: true,
    role: "owner",
    start: "clash",
    clash: "steps",
    place: "spaces",
  });
}

function seed2954186523(): LifecycleCase {
  return tracked({
    casing: "camel",
    namespace: "appns",
    tenancy: true,
    name: 'say "hi"',
    columns: [identity(), text("title"), colorStatus()],
    evolutions: [dropColumn("status"), addIndex("title")],
    withRows: false,
    role: "superuser",
    start: "rows",
    clash: "scratch",
    place: "symlink",
  });
}

function seed3054527222(): LifecycleCase {
  return tracked({
    casing: "omit",
    namespace: "appns",
    tenancy: true,
    name: "o'neil",
    columns: [identity(), text("title"), domainWeight()],
    evolutions: [dropColumn("weight"), addIndex("title")],
    withRows: false,
    role: "owner",
    start: "clash",
    clash: "steps",
    place: "spaces",
  });
}

function emptyDrop(): LifecycleCase {
  return tracked({
    casing: "omit",
    tenancy: false,
    name: "notes",
    columns: [identity(), text("title"), text("status")],
    evolutions: [dropColumn("status")],
    withRows: false,
    role: "owner",
    start: "empty",
    clash: "index",
    place: "plain",
  });
}

function tracked(input: {
  readonly casing: LifecycleCasing;
  readonly namespace?: string;
  readonly tenancy: boolean;
  readonly name: string;
  readonly columns: readonly ColumnModel[];
  readonly evolutions: readonly Evolution[];
  readonly withRows: boolean;
  readonly role: HostileRole;
  readonly start: HostileStart;
  readonly clash: ClashKind;
  readonly place: ProjectPlace;
}): LifecycleCase {
  const initial: SchemaModel = {
    casing: input.casing,
    ...(input.namespace === undefined ? {} : { namespace: input.namespace }),
    tenancy: input.tenancy,
    trgm: false,
    tables: [
      {
        key: "tasks",
        name: input.name,
        columns: input.columns,
        indexes: [],
        checks: [],
        archive: false,
        versioned: false,
      },
    ],
    triggers: [],
    views: [],
  };
  const env = {
    role: input.role,
    start: input.start,
    clash: input.clash,
    place: input.place,
  };
  return {
    initial,
    evolutions: input.evolutions,
    withRows: input.withRows,
    ...env,
    tags: tagsFor(initial, input.evolutions, input.withRows, env),
  };
}

function identity(): ColumnModel {
  return {
    key: "id",
    name: "id",
    type: "identity",
    nullable: false,
    primaryKey: true,
    unique: false,
    defaultKind: "none",
  };
}

function text(key: string): ColumnModel {
  return {
    key,
    name: key,
    type: "text",
    nullable: false,
    primaryKey: false,
    unique: false,
    defaultKind: "none",
  };
}

function integerN(): ColumnModel {
  return {
    key: "n",
    name: "n",
    type: "integer",
    nullable: true,
    primaryKey: false,
    unique: false,
    defaultKind: "constant",
    defaultValue: "0",
  };
}

function varcharExtra(): ColumnModel {
  return {
    key: "extra",
    name: "extra",
    type: "varchar",
    nullable: true,
    primaryKey: false,
    unique: false,
    defaultKind: "none",
  };
}

function domainWeight(): ColumnModel {
  return {
    key: "weight",
    name: "weight",
    type: "domain",
    nullable: false,
    primaryKey: false,
    unique: false,
    defaultKind: "none",
    domainName: "pos",
    domainCheck: "VALUE > 0",
  };
}

function colorStatus(): ColumnModel {
  return {
    key: "status",
    name: "status",
    type: "enum",
    nullable: false,
    primaryKey: false,
    unique: false,
    defaultKind: "constant",
    defaultValue: "red",
    enumName: "color",
    enumLabels: ["red", "blue"],
  };
}

function addIndex(column: string): Evolution {
  const index: IndexModel = { columns: [column], unique: false, usingTrgm: false };
  return { kind: "addIndex", tableKey: "tasks", index };
}

function dropColumn(columnKey: string): Evolution {
  return { kind: "dropColumn", tableKey: "tasks", columnKey };
}

function plainCase(casing: LifecycleCasing, tableName: string, columnName: string): LifecycleCase {
  const column = (key: string, type: ColumnModel["type"], primaryKey: boolean): ColumnModel => ({
    key,
    name: key,
    type,
    nullable: false,
    primaryKey,
    unique: false,
    defaultKind: "none",
  });
  const initial = {
    casing,
    tenancy: false,
    trgm: false,
    tables: [
      {
        key: "notes",
        name: tableName,
        columns: [column("id", "identity", true), column(columnName, "text", false)],
        indexes: [],
        checks: [],
        archive: false,
        versioned: false,
      },
    ],
    triggers: [],
    views: [],
  };
  const env = {
    role: "owner" as const,
    start: "empty" as const,
    clash: "index" as const,
    place: "plain" as const,
  };
  return {
    initial,
    evolutions: [],
    withRows: false,
    ...env,
    tags: tagsFor(initial, [], false, env),
  };
}

function refused(body: () => unknown): OkmError {
  try {
    body();
  } catch (error) {
    return OkmError.from(error);
  }
  throw new Error("expected a rejection");
}
