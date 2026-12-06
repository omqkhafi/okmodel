/**
 * One probe process of `first-call.ts`: a stub driver, a built `dist/`, one call.
 *
 * Nothing here talks to a database. The stub pool answers the version query a
 * connect sends and returns one row of `"1"` for any other statement, so a
 * call decodes and finishes. Every import comes from the unbundled `dist/`, so
 * a lazy module is a file the process loads on the first call that needs it.
 *
 * A scenario is `build(dist)`: it imports what the app imports, builds a schema,
 * connects, and returns the call under test. The probe times that call once
 * (cold: it loads the lazy module and runs it for the first time), then times
 * the same call again in the same process (warm).
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  DriverConnection,
  DriverPool,
  ExecuteResult,
  WireValue,
} from "../../../src/contracts/driver.js";

/** The built package directory. */
export const DIST = join(import.meta.dir, "..", "..", "..", "dist");

/** Loose view of a `dist/` module. The probe checks behaviour, not types. */
// oxlint-disable-next-line typescript/no-explicit-any
export type Loose = any;

/** Imports one file of `dist/` by its path without the extension, as an app would. */
export type Dist = (path: string) => Promise<Loose>;

/** What a scenario hands the probe. */
export type Rig = {
  /** The call under test. Called once cold, then again warm. */
  readonly call: () => Promise<unknown>;
  /** Runs before the cold call and is not timed: the app's own first read, for example. */
  readonly prime?: () => Promise<unknown>;
  /** The call is expected to reject. The timing is the time to the rejection. */
  readonly rejects?: true;
  /** Closes what the scenario opened. */
  readonly close?: () => Promise<unknown>;
};

/** Scenario names a probe can run. */
export type ProbeMode = "before" | "after" | "time";

/** A scenario builder. */
export type Build = (dist: Dist, stub: Stub) => Promise<Rig>;

/** The stub driver, with the knobs a scenario needs. */
export type Stub = {
  /** A pool. `respond` may answer a statement; return `undefined` for the default. */
  readonly pool: (respond?: Respond, extra?: Record<PropertyKey, unknown>) => DriverPool;
  /** The version row a connect reads. */
  readonly versionRow: (hash?: string | null) => readonly WireValue[];
};

/** Answer for one statement, or `undefined` for the default. */
export type Respond = (text: string, params?: readonly WireValue[]) => ExecuteResult | undefined;

/** Imports a `dist/` file by path, without the extension. */
export const importDist: Dist = (path) => import(pathToFileURL(join(DIST, `${path}.js`)).href);

/**
 * The number of columns a `select` or `returning` list names.
 *
 * @param text - Statement text
 * @returns Column count, at least one
 */
export function listWidth(text: string): number {
  const at = text.startsWith("select")
    ? 7
    : text.lastIndexOf(" returning ") >= 0
      ? text.lastIndexOf(" returning ") + 11
      : -1;
  if (at < 0) return 1;
  let depth = 0;
  let count = 1;
  for (let i = at; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (depth === 0 && ch === ",") count += 1;
    else if (depth === 0 && text.startsWith(" from ", i)) break;
  }
  return count;
}

const STUB: Stub = {
  versionRow: (hash = null) => ["170000", "PostgreSQL 17 (stub)", hash, "public"],
  pool(respond, extra = {}) {
    const answer = (text: string, params?: readonly WireValue[]): Promise<ExecuteResult> => {
      const given = respond?.(text, params);
      if (given !== undefined) return Promise.resolve(given);
      if (text.includes("server_version_num")) {
        return Promise.resolve({ rows: [STUB.versionRow()], count: 1, notices: [] });
      }
      const returns = text.startsWith("select") || text.includes(" returning ");
      return Promise.resolve({
        rows: returns ? [Array.from({ length: listWidth(text) }, () => "1")] : [],
        count: 1,
        notices: [],
      });
    };
    const connection: DriverConnection = {
      execute: answer,
      batch: (statements) => Promise.all(statements.map((s) => answer(s.text, s.params))),
      release: () => Promise.resolve(),
    };
    const pool: DriverPool = {
      capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
      execute: answer,
      batch: (statements) => Promise.all(statements.map((s) => answer(s.text, s.params))),
      reserve: () => Promise.resolve(connection),
      stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
      close: () => Promise.resolve(),
    };
    return Object.assign(pool, extra);
  },
};

/** The stub driver. */
export const stub: Stub = STUB;

/**
 * Median of numbers.
 *
 * @param values - Samples
 * @returns The middle sample, or the mean of the two middle ones
 */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Calls timed warm after the cold call. */
const WARM_CALLS = 200;
/** Warm calls dropped before the timed ones. */
const WARM_UP = 50;

/** One probe's timings, in milliseconds. */
export type Timing = {
  readonly cold: number;
  /** Median of {@link WARM_CALLS} calls after {@link WARM_UP} more. Null for a call that rejects. */
  readonly warm: number | null;
};

/**
 * Builds a scenario and runs it as far as the mode says.
 *
 * - `before`: build, prime, stop. What the process holds when the call starts.
 * - `after`: build, prime, run the call once. Used to list the files the call loads.
 * - `time`: build, prime, time the call cold, then warm. Prints one JSON line.
 *
 * @param build - The scenario
 * @param mode - How far to run
 * @param preload - Dist files to import before the cold call, to take module load out of it
 */
export async function runProbe(
  build: Build,
  mode: ProbeMode,
  preload: readonly string[] = [],
): Promise<void> {
  const rig = await build(importDist, stub);
  await rig.prime?.();
  for (const file of preload) await import(pathToFileURL(join(DIST, file)).href);
  if (mode === "before") return;
  const settle = async (): Promise<void> => {
    try {
      await rig.call();
    } catch (error) {
      if (rig.rejects === undefined) throw error;
    }
  };
  if (mode === "after") {
    await settle();
    await rig.close?.();
    return;
  }
  const started = performance.now();
  await settle();
  const cold = performance.now() - started;
  let warm: number | null = null;
  if (rig.rejects === undefined) {
    for (let i = 0; i < WARM_UP; i += 1) await rig.call();
    const samples: number[] = [];
    for (let i = 0; i < WARM_CALLS; i += 1) {
      const at = performance.now();
      await rig.call();
      samples.push(performance.now() - at);
    }
    warm = median(samples);
  }
  await rig.close?.();
  const timing: Timing = { cold, warm };
  console.log(JSON.stringify(timing));
}
