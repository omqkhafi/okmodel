/**
 * Fleet configuration and the pure scheduler (D366).
 *
 * One `fleet` key. Targets are a record, a function, or an env var. State
 * stays in each database. This module does not open a connection.
 */

import { OkmError } from "../../contracts/error.js";
import { closedKeys, readTag, refuseValue } from "../../contracts/option.js";
import { tagOutcome } from "../cli/outcome.js";
import { estimateMs } from "./weight-rate.js";
import type { StepWeight } from "./classify.js";

/**
 * Migration fields the scheduler reads.
 *
 * Structural on purpose. Importing the file loader would pull the planner,
 * and the site typecheck follows this module.
 */
type FleetFile = {
  readonly id: string;
  readonly steps: readonly {
    readonly class: string;
    readonly weight?: string;
  }[];
};

/** Default targets run together after the canary. */
export const FLEET_PARALLEL = 4;

/** Default concurrent targets that share a host and port. */
export const FLEET_PER_HOST = 2;

/** Default canary size: the smallest database that still needs work. */
export const FLEET_CANARY = 1;

/**
 * How many failures stop scheduling.
 *
 * `all` does not stop the schedule. A number stops at that many. A percent is of the targets that have started.
 */
export const MaxFailures = Object.freeze({
  /** Do not stop scheduling when a target fails. */
  all: Object.freeze({ "~failures": "all" as const }),
});

/** A count, {@link MaxFailures.all}, or a percent such as `50%`. */
export type MaxFailures = number | (typeof MaxFailures)["all"] | `${number}%`;

/** One database the fleet can migrate. */
export type FleetTarget = {
  /** Stable name. Printed. Never a URL. */
  readonly name: string;
  /** Direct Postgres URL. Not a pooler. Never printed. */
  readonly url: string;
  /** Labels for {@link FleetGroup.match}. */
  readonly tags?: Readonly<Record<string, string>>;
  /**
   * When true, a contract step on this database needs `--allow-protected`.
   * The same rule as a configured target.
   */
  readonly protected?: boolean;
};

/** One database in {@link FleetConfig.targets}. The name is the record key. */
export type FleetTargetInput = {
  /** Direct Postgres URL. Not a pooler. Never printed. */
  readonly url: string;
  /** Labels for {@link FleetGroup.match}. */
  readonly tags?: Readonly<Record<string, string>>;
  /**
   * When true, a contract step on this database needs `--allow-protected`.
   * The same rule as a configured target.
   */
  readonly protected?: boolean;
};

/**
 * Where `fleet.targets` loads its databases.
 *
 * A record is `{ acme: { url, tags, protected } }`, the same shape as `targets`
 * and `roles`. A function returns that record. `{ env }` names a variable whose
 * value is the same record as JSON, or one `name url` pair per line. An array
 * is OKM1120.
 */
export type FleetTargetSource =
  | Readonly<Record<string, FleetTargetInput>>
  | (() =>
      | Readonly<Record<string, FleetTargetInput>>
      | Promise<Readonly<Record<string, FleetTargetInput>>>)
  | { readonly env: string };

/** One ordered stage after the canary. The first match wins. */
export type FleetGroup = {
  readonly name: string;
  readonly match: (target: FleetTarget) => boolean;
  /** Overrides {@link FleetConfig.parallel} for this stage. */
  readonly parallel?: number;
};

/**
 * Database-per-tenant rollout.
 *
 * Omitted fields use the defaults: one canary (the smallest database that
 * is behind), then everyone else at parallel 4 and per host 2, stopping at
 * the first failure.
 */
export type FleetConfig = {
  readonly targets: FleetTargetSource;
  /** How many databases run first, or a predicate. Default {@link FLEET_CANARY}. */
  readonly canary?: number | ((target: FleetTarget) => boolean);
  /** Targets in flight. Default {@link FLEET_PARALLEL}. */
  readonly parallel?: number;
  /** Targets in flight on one host and port. Default {@link FLEET_PER_HOST}. */
  readonly perHost?: number;
  /** Stop scheduling after this many migration failures. Default `0`. */
  readonly maxFailures?: MaxFailures;
  /** Ordered stages for targets the canary did not take. */
  readonly groups?: readonly FleetGroup[];
  /** Called after each target finishes. The URL is not on the result. */
  readonly onResult?: (result: FleetTargetEvent) => void | Promise<void>;
};

/** Status words a fleet row can show. */
export type FleetState =
  | "current"
  | "behind"
  | "ahead"
  | "failed"
  | "unreachable"
  | "drifted"
  | "skipped";

/** One target the JSON stream and `onResult` see. */
export type FleetTargetEvent = {
  readonly event: "target";
  readonly name: string;
  readonly state: FleetState;
  readonly behind: number;
  readonly bytes: number;
  readonly migrationId: string;
  readonly catalogHash: string;
  readonly applied: readonly string[];
  readonly code?: string;
  readonly summary?: string;
  readonly fix?: string;
};

/** The last line of a fleet run. */
export type FleetSummaryEvent = {
  readonly event: "summary";
  readonly text: string;
  readonly targets: number;
  readonly failures: number;
  readonly unreachable: number;
  readonly exit: 0 | 1 | 4 | 5;
};

/** A line `applyFleet` yields. */
export type FleetEvent = FleetTargetEvent | FleetSummaryEvent;

/** What `ensureHead` returns. The URL is not included. */
export type EnsureHeadResult = {
  readonly applied: readonly string[];
  readonly text: string;
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/**
 * Refuses a `fleet` config that has a key or a value it does not take (OKM1120).
 *
 * `okm check` runs this on the config, and the fleet commands run it on the object they were
 * given. A list of targets is checked entry by entry. A function or an env var is checked when
 * {@link resolveFleetTargets} reads it.
 *
 * @param fleet - `defineConfig({ fleet })`, or the object passed to `applyFleet()`
 * @param where - The call named in the refusal, such as `defineConfig() fleet`
 */
export function checkFleet(fleet: unknown, where: string): void {
  if (typeof fleet !== "object" || fleet === null) return;
  const record = fleet as Record<string, unknown>;
  closedKeys(where, record, [
    "targets",
    "canary",
    "parallel",
    "perHost",
    "maxFailures",
    "groups",
    "onResult",
  ]);
  const { targets, canary, maxFailures, groups, onResult } = record;
  if (Array.isArray(targets)) {
    refuseValue(
      where,
      "the option `targets`",
      targets,
      'Pass targets as a record: { acme: { url: "postgres://…" } }.',
    );
  } else if (typeof targets === "function") {
    // Read when the fleet runs.
  } else if (isEnvSource(targets)) {
    closedKeys(`${where} targets`, targets, ["env"]);
  } else if (typeof targets === "object" && targets !== null) {
    checkTargetRecord(targets as Readonly<Record<string, unknown>>, where);
  } else if (targets !== undefined) {
    refuseValue(
      where,
      "the option `targets`",
      targets,
      'Pass a record { acme: { url } }, a function that returns one, or { env: "FLEET_TARGETS" }.',
    );
  }
  if (canary !== undefined && typeof canary !== "function") {
    if (typeof canary !== "number" || !Number.isInteger(canary) || canary < 0) {
      refuseValue(
        where,
        "the option `canary`",
        canary,
        "Pass canary: 1, a whole number from 0 up, or a function that takes a target.",
      );
    }
  }
  for (const key of ["parallel", "perHost"] as const) wholeFrom1(where, key, record[key]);
  if (maxFailures !== undefined) {
    if (
      maxFailures === "all" ||
      (typeof maxFailures === "string" && maxFailures.trim() === "all")
    ) {
      refuseValue(
        where,
        "the option `maxFailures`",
        maxFailures,
        'Pass MaxFailures.all. A count or a percent such as "10%" also works.',
      );
    }
    try {
      parseMaxFailures(maxFailures as number | string | undefined);
    } catch {
      refuseValue(
        where,
        "the option `maxFailures`",
        maxFailures,
        'Pass maxFailures: 0, a count, a percent such as "10%", or MaxFailures.all.',
      );
    }
  }
  if (groups !== undefined) {
    if (!Array.isArray(groups)) {
      refuseValue(
        where,
        "the option `groups`",
        groups,
        "Pass groups as a list of { name, match }.",
      );
    }
    for (const group of groups as readonly unknown[]) {
      closedKeys(`${where} groups`, group, ["name", "match", "parallel"]);
      const entry = (group ?? {}) as Record<string, unknown>;
      if (typeof entry.name !== "string" || entry.name.length === 0) {
        refuseValue(`${where} groups`, "the option `name`", entry.name, "Pass name as a string.");
      }
      if (typeof entry.match !== "function") {
        refuseValue(
          `${where} groups`,
          "the option `match`",
          entry.match,
          "Pass match as a function that takes a target and returns true or false.",
        );
      }
      wholeFrom1(`${where} groups`, "parallel", entry.parallel);
    }
  }
  if (onResult !== undefined && typeof onResult !== "function") {
    refuseValue(where, "the option `onResult`", onResult, "Pass onResult as a function.");
  }
}

/** A whole number of 1 or more, or absent. */
function wholeFrom1(where: string, key: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    refuseValue(
      where,
      `the option \`${key}\``,
      value,
      `Pass ${key}: ${key === "perHost" ? "2" : "4"}, a whole number from 1 up.`,
    );
  }
}

/**
 * `{ env: "NAME" }` is the env source.
 *
 * A target named `env` holds an object, so a string `env` is the variable and
 * any other key is OKM1120. An object value is a database, not the variable.
 */
function isEnvSource(value: unknown): value is { readonly env: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return typeof (value as Record<string, unknown>).env === "string";
}

/**
 * Closes every key of a fleet target record.
 *
 * The name is the key. The value is `{ url, tags, protected }`.
 */
function checkTargetRecord(record: Readonly<Record<string, unknown>>, where: string): void {
  for (const name of Object.keys(record)) checkTargetValue(name, record[name], where);
}

/**
 * Refuses a fleet target value that has a key or a value it does not take (OKM1120).
 *
 * A misspelled `protected` would leave the target unprotected, so the keys are closed.
 */
function checkTargetValue(name: string, entry: unknown, where: string): void {
  const at = `targets.${name}`;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    refuseValue(where, `the entry \`${at}\``, entry, "Pass { url } for each target.");
  }
  closedKeys(`${where}.${at}`, entry, ["url", "tags", "protected"]);
  const { tags, protected: flag } = entry as Record<string, unknown>;
  if (tags !== undefined && !isStringRecord(tags)) {
    refuseValue(
      `${where}.${at}`,
      "the option `tags`",
      tags,
      'Pass tags as an object of strings, such as { region: "eu" }.',
    );
  }
  if (flag !== undefined && typeof flag !== "boolean") {
    refuseValue(
      `${where}.${at}`,
      "the option `protected`",
      flag,
      "Pass true or false. A protected target refuses contract and push work.",
    );
  }
}

/** Builds fleet targets from a record. The key is the name. */
function targetsFromRecord(
  record: Readonly<Record<string, FleetTargetInput>>,
  where: string,
): readonly FleetTarget[] {
  checkTargetRecord(record as Readonly<Record<string, unknown>>, where);
  return Object.keys(record).map((name) => {
    const entry = record[name];
    return {
      name,
      url: entry?.url ?? "",
      ...(entry?.tags !== undefined ? { tags: entry.tags } : {}),
      ...(entry?.protected === true ? { protected: true } : {}),
    };
  });
}

/**
 * Parses `--max-failures` and `fleet.maxFailures`.
 *
 * @param value - `0`, a count, `2%`, or `all`. Absent is `0`
 * @returns The limit
 */
export function parseMaxFailures(
  value: number | string | (typeof MaxFailures)["all"] | undefined,
): MaxFailures {
  if (value === undefined) return 0;
  if (typeof value === "object") return MaxFailures.all;
  if (value === "all") {
    throw fleetUsage('maxFailures "all" is MaxFailures.all.');
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) {
      throw fleetUsage("maxFailures must be 0, a count, a percent, or all.");
    }
    return value;
  }
  const text = value.trim();
  if (text === "all") throw fleetUsage('maxFailures "all" is MaxFailures.all.');
  if (/^\d+$/.test(text)) return Number(text);
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(text);
  if (percent?.[1] !== undefined) return `${percent[1]}%` as `${number}%`;
  throw fleetUsage("maxFailures must be 0, a count, a percent, or all.");
}

/**
 * How many failures are allowed once `started` targets have begun.
 *
 * A percent is of the targets that have started, rounded down. `0` allows
 * none. `"all"` does not stop the schedule.
 *
 * @param limit - Parsed maxFailures
 * @param started - Targets whose apply has started
 * @returns A count, or `"all"`
 */
export function allowedFailures(limit: MaxFailures, started: number): number | "all" {
  if (limit === MaxFailures.all || readTag(limit, "~failures", ["all"] as const) === "all") {
    return "all";
  }
  if (typeof limit === "number") return limit;
  if (typeof limit !== "string") return 0;
  const percent = Number(limit.slice(0, -1));
  return Math.floor((started * percent) / 100);
}

/**
 * Reports whether another failure must stop new work.
 *
 * @param limit - Parsed maxFailures
 * @param started - Targets that have started
 * @param failures - Migration failures so far. Unreachable is not one
 * @returns `true` when no further target should start
 */
export function failuresStop(limit: MaxFailures, started: number, failures: number): boolean {
  const allowed = allowedFailures(limit, started);
  if (allowed === "all") return false;
  return failures > allowed;
}

/**
 * Loads and checks fleet targets.
 *
 * An env value is a JSON record `{ acme: { url } }`, or one `name url` pair
 * per line. A JSON array is OKM1120. The URL is not repeated in the error.
 *
 * @param source - The `fleet.targets` value
 * @param env - Environment to read. Defaults to `process.env`
 * @returns Unique targets
 */
export async function resolveFleetTargets(
  source: FleetTargetSource,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<readonly FleetTarget[]> {
  const raw = await readSource(source, env);
  const seen = new Set<string>();
  const targets: FleetTarget[] = [];
  for (const target of raw) {
    if (typeof target.name !== "string" || !NAME.test(target.name)) {
      throw new OkmError("OKM1845", "A fleet target name is missing or not a plain name.", {
        kind: "invalid",
        fix: { summary: "Use a name of letters, digits, dots, underscores, or hyphens." },
      });
    }
    if (seen.has(target.name)) {
      throw new OkmError("OKM1845", `Fleet target ${target.name} is listed twice.`, {
        kind: "invalid",
        fix: { summary: "Keep one entry per name." },
      });
    }
    if (typeof target.url !== "string" || !/^postgres(ql)?:\/\//i.test(target.url)) {
      throw new OkmError("OKM1845", `Fleet target ${target.name} has no Postgres URL.`, {
        kind: "invalid",
        fix: { summary: "Set url to a direct postgres:// URL. Do not use a pooler." },
      });
    }
    seen.add(target.name);
    targets.push({
      name: target.name,
      url: target.url,
      ...(target.tags !== undefined ? { tags: target.tags } : {}),
      ...(target.protected === true ? { protected: true } : {}),
    });
  }
  if (targets.length === 0) {
    throw new OkmError("OKM1845", "No fleet target is configured.", {
      kind: "invalid",
      fix: { summary: 'Set at least one target, such as { acme: { url: "postgres://…" } }.' },
    });
  }
  return targets;
}

/**
 * Positive integer from config or a flag.
 *
 * @param value - The configured number
 * @param fallback - Used when `value` is omitted
 * @param label - Flag or field name in the error
 * @returns The integer
 */
export function positiveInt(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw fleetUsage(`${label} must be an integer of 1 or more.`);
  }
  return value;
}

/**
 * The first migration that contains a contract or unclassified step.
 *
 * @param migrations - Files in apply order
 * @returns That file and the file before it, or `undefined` when every step is expand
 */
export function contractBoundary(
  migrations: readonly FleetFile[],
): { readonly migrationId: string; readonly previousId: string | undefined } | undefined {
  for (let index = 0; index < migrations.length; index += 1) {
    const migration = migrations[index];
    if (migration === undefined) continue;
    const contract = migration.steps.some(
      (step) => step.class === "contract" || step.class === "unclassified",
    );
    if (!contract) continue;
    return { migrationId: migration.id, previousId: migrations[index - 1]?.id };
  }
  return undefined;
}

/** A status reading the contract gate can see. No URL. */
export type GateReading = {
  readonly name: string;
  readonly state: FleetState;
  readonly pending: readonly string[];
};

/**
 * Refuses a contract migration until every target has the previous expand.
 *
 * An unreachable target counts as behind. `--allow-contract-gap` skips the gate.
 * Per-target protection still applies when the gate is open.
 * `decision:allow-protected-lifts-one-target`
 *
 * @param migrations - Files in apply order
 * @param readings - One per target, after the status pass
 * @param allowContractGap - The invocation passed `--allow-contract-gap`
 */
export function assertContractGate(
  migrations: readonly FleetFile[],
  readings: readonly GateReading[],
  allowContractGap: boolean,
): void {
  if (allowContractGap) return;
  const boundary = contractBoundary(migrations);
  if (boundary?.previousId === undefined) return;
  const missing = readings.filter((row) => !hasMigration(row, boundary.previousId ?? ""));
  if (missing.length === 0) return;
  const names = missing.map((row) => row.name).join(", ");
  throw new OkmError(
    "OKM2211",
    `The contract migration ${boundary.migrationId} needs ${boundary.previousId} on every target. Missing on ${names}.`,
    {
      kind: "forbidden",
      fix: {
        summary:
          "Apply the expand migration to every target first, including ones this run could not reach.",
      },
    },
  );
}

/**
 * Refuses a frozen-plan target whose head is not the recorded head.
 *
 * @param name - Target name
 * @param planned - Head written by `plan --fleet --out`
 * @param live - Head read now
 */
export function assertFleetHead(
  name: string,
  planned: { readonly migrationId: string; readonly catalogHash: string },
  live: { readonly migrationId: string; readonly catalogHash: string },
): void {
  if (planned.migrationId === live.migrationId && planned.catalogHash === live.catalogHash) return;
  throw new OkmError(
    "OKM1933",
    `Target ${name} moved since the fleet plan. The plan recorded ${planned.migrationId} and the database is at ${live.migrationId}.`,
    {
      kind: "conflict",
      fix: { summary: "Run okm migrate plan --fleet --out again, then apply that file." },
    },
  );
}

/**
 * Whether any pending step is `blocking` or `rewrite`.
 *
 * Those steps cap `perHost` at 1 for the run.
 *
 * @param migrations - Files in apply order
 * @param pending - `${migrationId}:${stepIndex}` still to run, across targets
 * @returns `true` when the cap applies
 */
export function heavyPending(
  migrations: readonly FleetFile[],
  pending: readonly string[],
): boolean {
  if (pending.length === 0) return false;
  const want = new Set(pending);
  for (const migration of migrations) {
    for (let index = 0; index < migration.steps.length; index += 1) {
      const step = migration.steps[index];
      if (step === undefined || !want.has(`${migration.id}:${String(index)}`)) continue;
      if (step.weight === "blocking" || step.weight === "rewrite") return true;
    }
  }
  return false;
}

/** One target's weighted work, for the plan estimate. */
export type WeightedWork = {
  readonly name: string;
  readonly steps: readonly { readonly weight: StepWeight; readonly rows: number }[];
};

/**
 * Longest target and the total at the chosen parallel.
 *
 * The total is the sum of the target estimates divided by the parallel
 * limit, and it is never shorter than the longest target.
 *
 * @param work - Pending weighted steps per target
 * @param parallel - Targets in flight
 * @returns Milliseconds and the target that dominates
 */
export function estimateFleet(
  work: readonly WeightedWork[],
  parallel: number,
): { readonly longestName: string; readonly longestMs: number; readonly totalMs: number } {
  let longestName = work[0]?.name ?? "-";
  let longestMs = 0;
  let sum = 0;
  for (const target of work) {
    let ms = 0;
    for (const step of target.steps) ms += estimateMs(step.weight, step.rows);
    sum += ms;
    if (ms >= longestMs) {
      longestMs = ms;
      longestName = target.name;
    }
  }
  const lanes = Math.max(1, parallel);
  const totalMs = Math.max(longestMs, Math.round(sum / lanes));
  return { longestName, longestMs, totalMs };
}

/** One stage the runner executes, in order. */
export type FleetStage = {
  readonly name: string;
  readonly targets: readonly FleetTarget[];
  readonly parallel: number;
};

/** A target plus the bytes the status pass read. */
export type SizedTarget = FleetTarget & { readonly bytes: number; readonly actionable: boolean };

/**
 * Canary first, then groups in order, then `rest`.
 *
 * A numeric canary is the smallest actionable databases. A predicate selects
 * its own set. Canary members are not in a later stage.
 *
 * @param targets - Resolved targets with sizes
 * @param canary - Config value. Default 1
 * @param groups - Ordered matchers
 * @param parallel - Default parallel for a stage that does not set its own
 * @returns Stages that have at least one target
 */
export function planStages(
  targets: readonly SizedTarget[],
  canary: number | ((target: FleetTarget) => boolean),
  groups: readonly FleetGroup[],
  parallel: number,
): readonly FleetStage[] {
  const canaryTargets = chooseCanary(targets, canary);
  const canaryNames = new Set(canaryTargets.map((target) => target.name));
  const rest = targets.filter((target) => !canaryNames.has(target.name));
  const stages: FleetStage[] = [];
  if (canaryTargets.length > 0) {
    stages.push({ name: "canary", targets: canaryTargets, parallel });
  }
  const claimed = new Set<string>();
  for (const group of groups) {
    if (group.name === "canary" || group.name === "rest") {
      throw fleetUsage(`The group name ${group.name} is reserved.`);
    }
    const matched = rest.filter(
      (target) => !claimed.has(target.name) && group.match(target) === true,
    );
    for (const target of matched) claimed.add(target.name);
    if (matched.length === 0) continue;
    stages.push({
      name: group.name,
      targets: matched,
      parallel: positiveInt(group.parallel, parallel, `groups.${group.name}.parallel`),
    });
  }
  const leftovers = rest.filter((target) => !claimed.has(target.name));
  if (leftovers.length > 0) stages.push({ name: "rest", targets: leftovers, parallel });
  return stages;
}

/**
 * Runs `worker` with a parallel cap and a per-host cap.
 *
 * When `stop` becomes true, work already running finishes and nothing new starts.
 *
 * @param items - Work items
 * @param limits - Caps. `perHost` is keyed by {@link hostOf}
 * @param hostOf - Host key, usually `host:port`
 * @param stop - Polled before each start
 * @param worker - One item
 */
export async function scheduleTargets<T>(
  items: readonly T[],
  limits: { readonly parallel: number; readonly perHost: number },
  hostOf: (item: T) => string,
  stop: () => boolean,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const left = new Set(items.map((_, index) => index));
  const onHost = new Map<string, number>();
  let active = 0;
  let signaled = false;
  let wake: (() => void) | undefined;
  const notify = (): void => {
    signaled = true;
    const current = wake;
    wake = undefined;
    current?.();
  };
  const park = (): Promise<void> => {
    if (signaled) {
      signaled = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      wake = () => {
        signaled = false;
        resolve();
      };
    });
  };
  const launch = (): void => {
    if (stop()) return;
    for (const index of left) {
      if (active >= limits.parallel) return;
      const item = items[index];
      if (item === undefined) {
        left.delete(index);
        continue;
      }
      const host = hostOf(item);
      if ((onHost.get(host) ?? 0) >= limits.perHost) continue;
      left.delete(index);
      active += 1;
      onHost.set(host, (onHost.get(host) ?? 0) + 1);
      void worker(item).finally(() => {
        active -= 1;
        onHost.set(host, (onHost.get(host) ?? 1) - 1);
        notify();
      });
    }
  };
  for (;;) {
    launch();
    if (active === 0) return;
    await park();
  }
}

/**
 * Removes URLs, userinfo, and long passwords from text that might be shown.
 *
 * A password shorter than 8 characters is left alone so a local user name
 * is not stripped out of ordinary words. Full URLs are always removed.
 *
 * @param text - A line, an error, or a JSON document
 * @param urls - URLs that must not appear
 * @returns Text safe to print
 */
export function redactSecrets(text: string, urls: readonly string[]): string {
  let out = text.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]");
  for (const url of urls) {
    if (url.length > 0) out = out.split(url).join("[redacted]");
    try {
      const parsed = new URL(url);
      const password = decodeURIComponent(parsed.password);
      if (password.length >= 8) out = out.split(password).join("[redacted]");
      if (parsed.hostname.length > 0) out = out.split(parsed.hostname).join("[host]");
    } catch {
      // The URL regex already covered a value that is not a URL.
    }
  }
  return out;
}

/**
 * Exit code for a finished fleet.
 *
 * A contract refusal is 4. Any migration failure is 1. Only unreachable
 * targets are 5. Otherwise 0.
 *
 * @param input - Counts and whether the contract gate refused the run
 * @returns The process exit
 */
export function fleetExit(input: {
  readonly guarded: boolean;
  readonly failures: number;
  readonly unreachable: number;
}): 0 | 1 | 4 | 5 {
  if (input.guarded) return 4;
  if (input.failures > 0) return 1;
  if (input.unreachable > 0) return 5;
  return 0;
}

function hasMigration(row: GateReading, migrationId: string): boolean {
  if (row.state === "unreachable") return false;
  const prefix = `${migrationId}:`;
  return !row.pending.some((id) => id.startsWith(prefix));
}

function chooseCanary(
  targets: readonly SizedTarget[],
  canary: number | ((target: FleetTarget) => boolean),
): readonly SizedTarget[] {
  if (typeof canary === "function") return targets.filter((target) => canary(target) === true);
  const count = canary;
  if (!Number.isInteger(count) || count < 0) {
    throw fleetUsage("canary must be 0, a count, or a function.");
  }
  const actionable = targets.filter((target) => target.actionable);
  const ranked = [...actionable].sort((left, right) => {
    if (left.bytes !== right.bytes) return left.bytes - right.bytes;
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  });
  return ranked.slice(0, count);
}

async function readSource(
  source: FleetTargetSource,
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly FleetTarget[]> {
  if (typeof source === "function") {
    const listed = await source();
    if (Array.isArray(listed)) {
      refuseValue(
        "fleet",
        "the option `targets`",
        listed,
        'Return a record: { acme: { url: "postgres://…" } }.',
      );
    }
    return targetsFromRecord(listed, "fleet");
  }
  if (Array.isArray(source)) {
    refuseValue(
      "fleet",
      "the option `targets`",
      source,
      'Pass targets as a record: { acme: { url: "postgres://…" } }.',
    );
  }
  if (isEnvSource(source)) {
    closedKeys("fleet targets", source, ["env"]);
    const name = source.env;
    if (typeof name !== "string" || name.length === 0) {
      throw fleetUsage("fleet.targets.env needs the variable name.");
    }
    const value = env[name];
    if (value === undefined || value.trim().length === 0) {
      throw new OkmError("OKM1845", `Fleet targets env ${name} is empty.`, {
        kind: "invalid",
        fix: {
          summary:
            "Set that variable to a JSON record { acme: { url } } or one name and URL per line.",
        },
      });
    }
    return parseEnvList(value, name);
  }
  return targetsFromRecord(source, "fleet");
}

function parseEnvList(value: string, name: string): readonly FleetTarget[] {
  const trimmed = value.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new OkmError("OKM1845", `Fleet targets env ${name} is not JSON.`, {
        kind: "invalid",
        fix: { summary: "Use a JSON record { acme: { url } } or one name and URL per line." },
      });
    }
    if (Array.isArray(parsed) || typeof parsed !== "object" || parsed === null) {
      refuseValue(
        "fleet",
        "the option `targets`",
        parsed,
        "Pass a JSON record { acme: { url } }. An array of { name, url } is not a fleet target list.",
      );
    }
    return [...targetsFromRecord(parsed as Readonly<Record<string, FleetTargetInput>>, "fleet")];
  }
  const targets: FleetTarget[] = [];
  for (const line of trimmed.split("\n")) {
    const text = line.trim();
    if (text.length === 0 || text.startsWith("#")) continue;
    const split = text.indexOf(" ");
    const pair = split === -1 ? text.split("=") : [text.slice(0, split), text.slice(split + 1)];
    const targetName = pair[0]?.trim() ?? "";
    const url = pair[1]?.trim() ?? "";
    targets.push({ name: targetName, url });
  }
  return targets;
}

function isStringRecord(value: unknown): value is Readonly<Record<string, string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((item) => typeof item === "string");
}

function fleetUsage(summary: string): OkmError {
  return tagOutcome(
    new OkmError("OKM1895", summary, {
      kind: "invalid",
      fix: { summary: "See okm migrate apply --help." },
    }),
    "usage",
  );
}
