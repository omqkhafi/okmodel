/**
 * Decides whether `gate / check` passes.
 *
 * It reads two JSON documents: `NEEDS`, the workflow's `toJSON(needs)`, and `PLAN`,
 * `toJSON(needs.changes.outputs)`, which `scripts/ci-paths.ts` wrote. A job the plan asked for
 * must be `success`. A job it did not ask for may be `skipped`. Anything else fails: a failure,
 * a cancellation, a job this file does not know, and a known job `needs` does not list.
 *
 *   NEEDS='{"static":{"result":"success"}}' PLAN='{"site":"false"}' bun ./scripts/ci-gate.ts
 */

/** The plan outputs, as GitHub passes them: every value is a string. */
export type GatePlan = Readonly<Record<string, unknown>>;

/** `needs`: one entry per job id, with its result. */
export type GateNeeds = Readonly<Record<string, { readonly result?: unknown }>>;

const always = (): boolean => true;

/** A flag is asked when `true`. A list, JSON or comma-separated, is asked when it has an item. */
const asked = (value: unknown): boolean =>
  typeof value === "string" && value !== "" && value !== "false" && value !== "[]";

const asks =
  (...keys: readonly string[]) =>
  (plan: GatePlan): boolean =>
    keys.some((key) => asked(plan[key]));

/**
 * Every job `gate / check` needs, and whether a plan asks for it. A new job in that `needs`
 * list is added here. `pull` runs on a fork too: only its label steps are skipped there.
 */
export const GATE_JOBS: Readonly<Record<string, (plan: GatePlan) => boolean>> = {
  changes: always,
  static: always,
  test: asks("testjobs"),
  pull: always,
  suite: asks("full", "floors", "examples", "pooler"),
  postgres: asks("pgjobs"),
  lifecycle: asks("lifecycle"),
  site: asks("site"),
  docscode: asks("docscode"),
  pack: asks("pack"),
  docsloop: asks("docsloop"),
};

/**
 * The jobs that fail the gate.
 *
 * @param needs - `toJSON(needs)`
 * @param plan - The outputs of `changes / filter`. Empty when that job did not succeed
 * @returns One line per job that fails the gate. Empty when it passes
 */
export function gateFailures(needs: GateNeeds, plan: GatePlan): readonly string[] {
  const names = new Set([...Object.keys(GATE_JOBS), ...Object.keys(needs)]);
  const failed: string[] = [];
  for (const name of names) {
    const wanted = Object.hasOwn(GATE_JOBS, name) ? GATE_JOBS[name] : undefined;
    const result = Object.hasOwn(needs, name) ? needs[name]?.result : undefined;
    if (wanted === undefined) failed.push(`${name}: the gate does not know this job`);
    else if (result === "success" || (result === "skipped" && !wanted(plan))) continue;
    else failed.push(`${name}: ${typeof result === "string" ? result : "missing from needs"}`);
  }
  return failed;
}

/**
 * One JSON object from the environment.
 *
 * @param name - Variable name, for the message
 * @param text - Its value
 * @returns The object
 * @throws When the variable is unset or is not a JSON object
 */
export function parseGateJson(name: string, text: string | undefined): Record<string, never> {
  const value: unknown = text === undefined || text === "" ? undefined : JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`gate: ${name} is not a JSON object`);
  }
  return value as Record<string, never>;
}

if (import.meta.main) {
  try {
    const needs: GateNeeds = parseGateJson("NEEDS", process.env.NEEDS);
    const plan: GatePlan = parseGateJson("PLAN", process.env.PLAN);
    for (const [name, job] of Object.entries(needs)) console.log(`${name} ${String(job.result)}`);
    const failed = gateFailures(needs, plan);
    for (const line of failed) console.error(`gate: ${line}`);
    if (failed.length > 0) process.exit(1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
