/**
 * Decides whether `gate / check` passes.
 *
 * Format, lint, typecheck, build, changed tests, the title lint, and the
 * size report must be `success`. The Postgres 18 suite must be
 * `success` when the diff touches dialects, adapters, runtime, or migrate, or a path that
 * runs the driver floors (they are jobs of the suite workflow). The lifecycle
 * property must be `success` when the diff touches dialects, migrate, or
 * `tests/lifecycle`. The composition cases must be `success` when the diff
 * touches dialects, runtime, or `tests/composition`. The site tests must be
 * `success` when the diff touches `src/tooling` or `src/dialects`. The
 * examples job must be `success` when the diff touches `examples/`,
 * `src/runtime/`, `src/dialects/`, or Frameworks handbook pages. The pack
 * contract must be `success` when the diff touches a packed path, `src/`,
 * `scripts/`, or `package.json`. The three `docs loop / 18` jobs must be `success` when the
 * diff touches a handbook page or code the loop runs and the Postgres 18 suite, which holds
 * the loop, does not run. Otherwise a skipped suite, lifecycle, composition, site,
 * examples, pack, or docs loop job is a pass. A failure is not.
 *
 *   bun ./scripts/ci-gate.ts --postgres 0 --floors 0 --lifecycle 0 --composition 0 --site 0 --examples 0 --pack 0 --docsloop 0 lint=success suite=skipped lifecycle=skipped composition=skipped site=skipped examples=skipped pack=skipped docsloop=skipped
 */

/** One job result the gate reads from `needs.<job>.result`. */
export type GateSlice = {
  /** Job id in the workflow `needs` list. */
  readonly name: string;
  /** GitHub's result: `success`, `failure`, `cancelled`, or `skipped`. */
  readonly result: string;
};

/** Which optional jobs the path filter requested. */
export type GateRequest = {
  readonly postgres: boolean;
  readonly lifecycle: boolean;
  readonly site: boolean;
  /** Set when the path filter asked for the driver floor jobs, which the `suite` job holds. */
  readonly floors?: boolean;
  /** Set when the path filter asked for the composition job. */
  readonly composition?: boolean;
  /** Set when the path filter asked for the framework examples job. */
  readonly examples?: boolean;
  /** Set when the path filter asked for the pack contract. */
  readonly pack?: boolean;
  /** Set when the path filter asked for the docs loop job. */
  readonly docsLoop?: boolean;
};

/**
 * Slices whose result is not allowed.
 *
 * `suite` may be `skipped` when neither Postgres 18 nor the driver floors were requested. `lifecycle` may
 * be `skipped` when the lifecycle property was not requested. `composition`
 * may be `skipped` when those cases were not requested. `site` may be
 * `skipped` when the site tests were not requested. `examples` may be
 * `skipped` when the framework examples were not requested. `pack` may be
 * `skipped` when the pack contract was not requested. `docsloop` may be
 * `skipped` when the docs loop was not requested. `paths` may be `skipped`
 * on a fork, where the token cannot write labels. Any other skip, and every
 * failure or cancellation, fails the gate.
 *
 * @param slices - Every job the gate needs
 * @param request - Which optional jobs the path filter asked for
 * @returns The slices that fail the gate
 */
export function gateFailures(
  slices: readonly GateSlice[],
  request: boolean | GateRequest,
): readonly GateSlice[] {
  const wanted: GateRequest =
    typeof request === "boolean" ? { postgres: request, lifecycle: false, site: false } : request;
  const failed: GateSlice[] = [];
  for (const slice of slices) {
    if (slice.result === "success") continue;
    if (slice.result === "skipped" && skipAllowed(slice.name, wanted)) continue;
    failed.push(slice);
  }
  return failed;
}

function skipAllowed(name: string, request: GateRequest): boolean {
  if (name === "paths") return true;
  if (name === "suite") return !request.postgres && request.floors !== true;
  if (name === "lifecycle") return !request.lifecycle;
  if (name === "composition") return request.composition !== true;
  if (name === "site") return !request.site;
  if (name === "examples") return request.examples !== true;
  if (name === "pack") return request.pack !== true;
  if (name === "docsloop") return request.docsLoop !== true;
  return false;
}

const USAGE =
  "usage: bun ./scripts/ci-gate.ts --postgres <0|1> [--floors <0|1>] [--lifecycle <0|1>] [--composition <0|1>] [--site <0|1>] [--examples <0|1>] [--pack <0|1>] [--docsloop <0|1>] <name=result>...";

/**
 * Parses `name=result` arguments into slices.
 *
 * @param args - `name=result` arguments. Flags are ignored
 * @returns The slices, in argument order
 */
export function parseGateSlices(args: readonly string[]): readonly GateSlice[] {
  const slices: GateSlice[] = [];
  for (const arg of args) {
    if (!arg.includes("=")) continue;
    const eq = arg.indexOf("=");
    const name = arg.slice(0, eq);
    const result = arg.slice(eq + 1);
    if (name.length === 0 || result.length === 0) {
      throw new Error(USAGE);
    }
    slices.push({ name, result });
  }
  return slices;
}

function flagValue(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

/**
 * A `0` or `1` flag. An absent flag is `0`.
 *
 * @param name - Flag name without the dashes
 * @param required - Whether an absent flag is a usage error
 * @returns Whether the flag is `1`
 * @throws On any other value
 */
function switchFlag(name: string, required = false): boolean {
  const value = flagValue(name);
  if (value === "1") return true;
  if (value === "0" || (value === undefined && !required)) return false;
  throw new Error(USAGE);
}

if (import.meta.main) {
  let slices: readonly GateSlice[];
  let request: GateRequest;
  try {
    request = {
      postgres: switchFlag("postgres", true),
      floors: switchFlag("floors"),
      lifecycle: switchFlag("lifecycle"),
      composition: switchFlag("composition"),
      site: switchFlag("site"),
      examples: switchFlag("examples"),
      pack: switchFlag("pack"),
      docsLoop: switchFlag("docsloop"),
    };
    slices = parseGateSlices(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (slices.length === 0) {
    console.error("gate: no slices");
    process.exit(1);
  }
  for (const slice of slices) {
    console.log(`${slice.name} ${slice.result}`);
  }
  if (gateFailures(slices, request).length > 0) process.exit(1);
}
