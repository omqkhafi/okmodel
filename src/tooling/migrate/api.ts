/**
 * Programmatic `plan`, `apply`, and `status` (D298), and `baseline` (D299).
 *
 * Same behaviour as `okm migrate plan`, `apply`, `status`, and `baseline`.
 * Nothing here exits the process, prompts, or reads stdin. Modules that open
 * a connection load on call, so a config that imports `defineConfig` does
 * not need the `postgres` package.
 */

import { closedKeys, refuseValue, requireDuration, type Duration } from "../../contracts/option.js";
import type { MigrationClass } from "./plan.js";
import type { Finding } from "./lint.js";
import { projectContext, type ProjectContext } from "./paths.js";
import { planProject } from "./project.js";
import type { CompatState } from "../../runtime/compat-words.js";
import type { InvokeFlags } from "./policy.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let applyModule: Promise<typeof import("./apply.js")> | undefined;
let recycleNamedModule: Promise<typeof import("./recycle-named.js")> | undefined;
let statusModule: Promise<typeof import("./status.js")> | undefined;
let baselineModule: Promise<typeof import("./baseline.js")> | undefined;

/** `project` was the directory key on `baseline`. The key is `cwd`. */
const PROJECT_IS_CWD = { project: "cwd" };

/** Keys of {@link BaselineOptions}. */
const BASELINE = ["cwd", "config", "target", "allowProtected", "allowPooler", "dryRun"];

/** Keys of {@link MigrateOptions}. */
const SHARED = [
  "cwd",
  "config",
  "target",
  "allowProtected",
  "allowPooler",
  "allowBlocking",
  "lockTimeout",
  "statementTimeout",
  "lockWaitMs",
];

/**
 * Options shared by {@link plan}, {@link apply}, and {@link status}.
 *
 * `cwd` is the process working directory when omitted. `config` is a path
 * relative to `cwd` or absolute, the same as `--config`.
 */
export type MigrateOptions = {
  /** Project directory. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Config file. Defaults to `okmodel.config.ts` in `cwd`. */
  readonly config?: string;
  /** Target name. Required when several targets are configured. */
  readonly target?: string;
  /** Same as `--allow-protected`. */
  readonly allowProtected?: boolean;
  /** Same as `--allow-pooler`. */
  readonly allowPooler?: boolean;
  /** Same as `--allow-blocking`. Only `apply` and `push` read it. */
  readonly allowBlocking?: boolean;
  /** Same as `--lock-timeout`. A duration. */
  readonly lockTimeout?: Duration;
  /** Same as `--statement-timeout`. A duration. */
  readonly statementTimeout?: Duration;
  /** Same as `--lock-wait`. Only `apply` reads it. */
  readonly lockWaitMs?: number;
};

/** Options for {@link plan}. */
export type PlanOptions = MigrateOptions & {
  /** Same as repeated `--replace` values. */
  readonly replace?: readonly string[];
};

/** Options for {@link apply}. */
export type ApplyOptions = MigrateOptions & {
  /**
   * Receives each backfill progress line, including the trailing newline.
   * Absent in CI and deploy callers that only need the summary.
   */
  readonly onProgress?: (text: string) => void;
};

/** One planned step. `id` is stable (`${name}:${index}`). */
export type PlanStepResult = {
  readonly id: string;
  readonly class: MigrationClass;
  readonly sql: string;
  readonly lint: readonly Finding[];
};

/** What {@link plan} returns. */
export type PlanResult = {
  readonly name: string;
  readonly class: MigrationClass;
  readonly steps: readonly PlanStepResult[];
  readonly lint: readonly Finding[];
  /** The same text `okm migrate plan` prints, before findings. */
  readonly text: string;
  /** Plan document. `okm migrate plan --json` prints it as envelope `data`. */
  readonly json: string;
};

/** What {@link apply} returns. */
export type ApplyResult = {
  readonly target: string;
  readonly applied: readonly string[];
  /** The same text `okm migrate apply` prints. */
  readonly text: string;
};

/** What {@link status} returns for one target. */
export type StatusResult = {
  readonly target: string;
  /** {@link Compat}. */
  readonly state: CompatState;
  readonly kind?: "expand" | "contract";
  readonly resume?: { readonly step: number; readonly recorded: number };
  /** Stable pending step ids (`${migrationId}:${stepIndex}`). */
  readonly pending: readonly string[];
  /**
   * The code and message `apply` refuses with on this target, when it would.
   *
   * Status stays read-only on a protected target. It does not throw this.
   */
  readonly applyRefusal?: { readonly code: string; readonly message: string };
  /** The same text `okm migrate status` prints for the selected targets. */
  readonly text: string;
};

/**
 * Plans the current schema against the latest snapshot.
 *
 * @param name - Plan name, the same positional `okm migrate plan` takes
 * @param options - Config path, target, replace values, and protection flags
 * @returns Serialisable steps plus the CLI text
 */
export async function plan(name: string, options: PlanOptions = {}): Promise<PlanResult> {
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) {
    refuseValue(
      "migrate plan()",
      "the plan name",
      name,
      'Pass a name of letters, digits, _, or - first, such as plan("add_users", { target: "default" }).',
    );
  }
  closedKeys("migrate plan()", options, [...SHARED, "replace"]);
  const planned = await planProject(
    contextOf(options),
    name,
    options.replace ?? [],
    invokeOf(options, "migrate plan()"),
  );
  return {
    name: planned.plan.name,
    class: planned.plan.class,
    steps: planned.plan.steps.map((step, index) => ({
      id: `${planned.plan.name}:${String(index)}`,
      class: step.class,
      sql: step.sql,
      lint: findingsAt(planned.findings, index + 1),
    })),
    lint: planned.findings,
    text: planned.text,
    json: planned.json,
  };
}

/**
 * Applies pending migrations on the selected target.
 *
 * A failed step throws the same `OkmError` the CLI prints. A later call
 * resumes from the history checkpoints. The named clients of this process are
 * closed afterwards, so a result type the migration changed cannot meet a plan
 * the server cached; the next named call opens a new client.
 *
 * @param options - Config path, target, protection, pooler, timeouts, and progress
 * @returns Applied migration ids and the CLI text
 */
export async function apply(options: ApplyOptions = {}): Promise<ApplyResult> {
  closedKeys("migrate apply()", options, [...SHARED, "onProgress"]);
  const { applyProjectResult } = await (applyModule ??= import("./apply.js"));
  try {
    const { report, text } = await applyProjectResult(
      contextOf(options),
      invokeOf(options, "migrate apply()"),
      options.onProgress,
    );
    return { target: report.target, applied: report.applied, text };
  } finally {
    await (await (recycleNamedModule ??= import("./recycle-named.js"))).recycleNamed();
  }
}

/**
 * Reads compatibility for the selected target, or every target when none is named.
 *
 * @param options - Config path and optional target
 * @returns One result per target. `text` is the full CLI table
 */
export async function status(options: MigrateOptions = {}): Promise<readonly StatusResult[]> {
  closedKeys("migrate status()", options, SHARED);
  const { formatStatus, statusProjectRows } = await (statusModule ??= import("./status.js"));
  const rows = await statusProjectRows(contextOf(options), invokeOf(options, "migrate status()"));
  const text = formatStatus(rows);
  return rows.map((row) => ({
    target: row.target,
    state: row.state,
    ...(row.kind !== undefined ? { kind: row.kind } : {}),
    ...(row.resume !== undefined ? { resume: row.resume } : {}),
    pending: row.pending,
    ...(row.applyRefusal !== undefined ? { applyRefusal: row.applyRefusal } : {}),
    text,
  }));
}

/**
 * Options for {@link baseline}.
 *
 * `cwd` and `config` are the same keys as {@link MigrateOptions}.
 */
export type BaselineOptions = Pick<
  MigrateOptions,
  "cwd" | "config" | "target" | "allowProtected" | "allowPooler"
> & {
  /** Same as `--dry-run`. */
  readonly dryRun?: boolean;
};

/**
 * Records the head snapshot as applied on one configured target.
 *
 * Same rules as `okm migrate baseline`. `default` is the `database` target.
 * A string in the old position is OKM1120.
 *
 * @param options - Target, working directory, config path, and protection
 * @returns The same text the CLI prints for a successful write
 */
export async function baseline(options: BaselineOptions = {}): Promise<string> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    refuseValue(
      "baseline()",
      "the arguments",
      options,
      'Pass baseline({ target: "prod", cwd, allowProtected: true }).',
    );
  }
  closedKeys("baseline()", options, BASELINE, undefined, PROJECT_IS_CWD);
  const allowProtected = flag(options, "allowProtected", "baseline()");
  const allowPooler = flag(options, "allowPooler", "baseline()");
  const dryRun = options.dryRun;
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    refuseValue("baseline()", "the option `dryRun`", dryRun, "Pass true or false.");
  }
  const { formatBaseline, runBaseline } = await (baselineModule ??= import("./baseline.js"));
  return formatBaseline(
    await runBaseline(contextOf(options), {
      ...(options.target !== undefined ? { target: options.target } : {}),
      allowProtected,
      allowPooler,
      ...(dryRun === true ? { dryRun: true } : {}),
    }),
  );
}

function contextOf(options: MigrateOptions): ProjectContext {
  return projectContext(options.cwd ?? process.cwd(), options.config);
}

function invokeOf(options: MigrateOptions, where: string): InvokeFlags {
  const allowProtected = flag(options, "allowProtected", where);
  const allowPooler = flag(options, "allowPooler", where);
  const allowBlocking = flag(options, "allowBlocking", where);
  const lockWaitMs = millis(options, "lockWaitMs", where);
  return {
    ...(options.target !== undefined ? { target: options.target } : {}),
    allowProtected,
    allowPooler,
    ...(allowBlocking ? { allowBlocking: true } : {}),
    ...(options.lockTimeout !== undefined
      ? { lockTimeoutMs: requireDuration(options.lockTimeout, where, "lockTimeout") }
      : {}),
    ...(options.statementTimeout !== undefined
      ? {
          statementTimeoutMs: requireDuration(options.statementTimeout, where, "statementTimeout"),
        }
      : {}),
    ...(lockWaitMs !== undefined ? { lockWaitMs } : {}),
  };
}

/** A boolean flag, or OKM1120 when the value is neither true nor false. */
function flag(
  options: {
    readonly allowProtected?: unknown;
    readonly allowPooler?: unknown;
    readonly allowBlocking?: unknown;
  },
  key: "allowProtected" | "allowPooler" | "allowBlocking",
  where: string,
): boolean {
  const value = options[key];
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    refuseValue(where, `the option \`${key}\``, value, "Pass true or false.");
  }
  return value;
}

/** A wait in milliseconds, or OKM1120 when the value is not one. */
function millis(options: MigrateOptions, key: "lockWaitMs", where: string): number | undefined {
  const value = options[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    refuseValue(
      where,
      `the option \`${key}\``,
      value,
      "Pass lockWaitMs: 5000, a number of milliseconds, 0 or more.",
    );
  }
  return value;
}

function findingsAt(findings: readonly Finding[], step: number): readonly Finding[] {
  const prefix = `step ${String(step)}`;
  return findings.filter(
    (finding) => finding.place === prefix || finding.place.startsWith(`${prefix} `),
  );
}
