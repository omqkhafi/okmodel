import { postgresReachable } from "./postgres.js";
import { primaryUrl } from "./topology.js";

/** Whether Postgres tests should run, skip, or fail. */
export type DockerDecision =
  | { readonly run: true }
  | { readonly run: false; readonly fail: boolean; readonly message: string };

/**
 * Decides how a Postgres test treats a missing daemon or a closed port.
 *
 * `REQUIRE_DOCKER=1` fails the test. Otherwise the test skips with `message`.
 *
 * @param input - What the probe saw
 * @returns The decision
 */
export function decideDocker(input: {
  readonly daemon: boolean;
  readonly reachable: boolean;
  readonly required: boolean;
}): DockerDecision {
  if (input.reachable) return { run: true };
  if (!input.daemon) {
    const message = input.required
      ? "REQUIRE_DOCKER=1 but Docker is not running."
      : "Skipping Postgres tests: Docker is not running.";
    return { run: false, fail: input.required, message };
  }
  const message = input.required
    ? "REQUIRE_DOCKER=1 but Postgres is not accepting connections. Run `bun run db:up`."
    : "Skipping Postgres tests: Docker is running but Postgres is not up. Run `bun run db:up`.";
  return { run: false, fail: input.required, message };
}

/** How long a required run asks again before it says the primary is down. */
export const REQUIRED_PROBE_MS = 15_000;

/** The wait between two probes of a required run. */
const PROBE_PAUSE_MS = 500;

/**
 * Asks whether the primary answers.
 *
 * A run that requires Postgres asks again for {@link REQUIRED_PROBE_MS}, because one connection
 * can be slow on a busy runner. Any other run asks once, so a test with no database skips at once.
 *
 * @param input - The probe, whether the run requires Postgres, and a clock for tests
 * @returns True as soon as one probe answers
 */
export async function probePrimary(input: {
  readonly probe: () => Promise<boolean>;
  readonly required: boolean;
  readonly now?: () => number;
  readonly pause?: (milliseconds: number) => Promise<void>;
}): Promise<boolean> {
  const { probe, required, now = Date.now, pause = Bun.sleep } = input;
  const deadline = now() + REQUIRED_PROBE_MS;
  for (;;) {
    if (await probe()) return true;
    if (!required || now() >= deadline) return false;
    await pause(PROBE_PAUSE_MS);
  }
}

/**
 * Probes Docker and the primary, then applies {@link decideDocker}.
 *
 * `OKM_SKIP_POSTGRES=1` skips without probing. `pr:check` sets it for the runs CI makes with
 * no database, so a topology left up does not turn them into a Postgres run.
 *
 * @param url - Primary URL to probe. Defaults to the topology primary
 * @returns The decision for this process
 */
export async function postgresDecision(url: string = primaryUrl()): Promise<DockerDecision> {
  if (process.env.OKM_SKIP_POSTGRES === "1" && process.env.REQUIRE_DOCKER !== "1") {
    return { run: false, fail: false, message: "Skipping Postgres tests: OKM_SKIP_POSTGRES=1." };
  }
  const required = process.env.REQUIRE_DOCKER === "1";
  const reachable = await probePrimary({ probe: () => postgresReachable(url), required });
  const daemon = reachable ? true : await dockerDaemonRunning();
  return decideDocker({
    daemon,
    reachable,
    required,
  });
}

/**
 * Returns whether the Docker daemon answers `docker info`.
 *
 * @returns False when the command is missing, fails, or does not finish within 4 seconds
 */
export async function dockerDaemonRunning(): Promise<boolean> {
  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn(["docker", "info"], { stdout: "ignore", stderr: "ignore" });
  } catch {
    return false;
  }
  const exited = proc.exited.then((code) => code === 0);
  const timeout = new Promise<boolean>((resolve) => {
    setTimeout(() => {
      proc.kill();
      resolve(false);
    }, 4000);
  });
  return Promise.race([exited, timeout]);
}
