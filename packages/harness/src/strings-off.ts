/**
 * Whether a server still takes `standard_conforming_strings = off`.
 *
 * Postgres 19 refuses the setting. The tests that prove quoting under both
 * settings ask the server once and skip their `off` case when it says no. The
 * answer comes from a probe and not from a version number.
 */

import { test } from "bun:test";

import type { DockerDecision } from "./docker-gate.js";
import { withPostgres } from "./postgres.js";
import { postgresTest } from "./postgres-test.js";
import { primaryUrl } from "./topology.js";

/** What the server answered to `set standard_conforming_strings = off`. */
export type StringsOff = "supported" | "not supported";

/** SQLSTATE and message of the one refusal that means "not supported". */
const REFUSAL = {
  code: "0A000",
  message: "non-standard string literals are not supported",
} as const;

/**
 * Tries the setting once on one session and puts it back.
 *
 * Only the server's own refusal of the setting is "not supported". Any other
 * error is thrown, so a closed port or a permission error is a failure and
 * not a skip.
 *
 * @param run - Runs one statement on a session
 * @returns Whether the `off` cases can run on this server
 */
export async function probeStringsOff(run: (sql: string) => Promise<unknown>): Promise<StringsOff> {
  try {
    await run("set standard_conforming_strings = off");
  } catch (error) {
    if (isRefusal(error)) return "not supported";
    throw error;
  }
  await run("reset standard_conforming_strings");
  return "supported";
}

function isRefusal(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === REFUSAL.code && error.message.includes(REFUSAL.message);
}

const answers = new Map<string, Promise<StringsOff>>();

/**
 * Probes a server once per process and prints the skip reason once.
 *
 * Without a database the gate already skips or fails every test, so the
 * answer is not asked for.
 *
 * @param decision - Result of `loadPostgresGate`
 * @param url - Server to probe. Defaults to the topology primary
 * @returns The server's answer
 */
export function loadStringsOff(
  decision: DockerDecision,
  url: string = primaryUrl(),
): Promise<StringsOff> {
  if (!decision.run) return Promise.resolve("supported");
  let answer = answers.get(url);
  if (answer === undefined) {
    answer = withPostgres((sql) => probeStringsOff((text) => sql.unsafe(text)), url).then(
      (found) => {
        if (found === "not supported") {
          console.warn(
            "Skipping the standard_conforming_strings = off cases: this server refuses the setting (Postgres 19 and later). The on cases run.",
          );
        }
        return found;
      },
    );
    answers.set(url, answer);
  }
  return answer;
}

/**
 * Registers a Postgres test that runs under one `standard_conforming_strings` value.
 *
 * An `off` test on a server that refuses the setting is skipped. An `on` test
 * always follows the Docker rule of `postgresTest`.
 *
 * @param decision - Result of `loadPostgresGate`
 * @param off - Result of {@link loadStringsOff}
 * @param setting - The value the test sets
 * @param name - Test name
 * @param fn - Test body
 * @param timeoutMs - Test timeout
 */
export function stringsTest(
  decision: DockerDecision,
  off: StringsOff,
  setting: "on" | "off",
  name: string,
  fn: () => Promise<void>,
  timeoutMs?: number,
): void {
  if (decision.run && setting === "off" && off === "not supported") {
    test.skip(name, fn);
    return;
  }
  postgresTest(decision, name, fn, timeoutMs);
}
