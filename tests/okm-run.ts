/**
 * `okm` inside the test process. A command takes 100 to 150 ms this way and
 * about 500 ms as a new `bun`.
 *
 * It goes through `invoke`, as the bin does, so text and exit codes are the
 * bin's. A test keeps a real process only when the process is what it proves,
 * and says so where it spawns one.
 */

import { inProject, type ProcessEnv } from "../packages/harness/src/in-process.js";
import { invoke } from "../src/tooling/cli/invoke.js";
import { cleanEnv } from "./cli-output-harness.js";

/** One run: the exit code, and stderr then stdout as one trimmed text. */
export type Ran = { readonly status: number; readonly out: string };

/** One run with its two streams apart. `code` is `status`, the name some tests use. */
export type RanStreams = {
  readonly status: number;
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

/**
 * Runs `okm` in a project. Commands queue: one runs at a time in a process.
 *
 * @param dir - Project directory
 * @param argv - Arguments after `okm`
 * @param env - Every variable the command sees
 */
export async function runOkmStreams(
  dir: string,
  argv: readonly string[],
  env: ProcessEnv = process.env,
): Promise<RanStreams> {
  const ran = await inProject(dir, env, () => invoke(argv));
  const { exitCode: status, stdout, stderr } = ran;
  return { status, code: status, stdout, stderr };
}

/** {@link runOkmStreams} with the two streams as one text. */
export async function runOkm(
  dir: string,
  argv: readonly string[],
  env: ProcessEnv = process.env,
): Promise<Ran> {
  const { status, stdout, stderr } = await runOkmStreams(dir, argv, env);
  return { status, out: `${stderr}\n${stdout}`.trim() };
}

/**
 * {@link runOkmStreams} with the environment of the piped runner of
 * `cli-output-harness.ts`: the variables that pick an output mode are removed
 * unless `env` sets them.
 *
 * @param cwd - Project directory
 * @param args - Arguments after `okm`
 * @param env - Variables to set
 */
export function okm(
  cwd: string,
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<RanStreams> {
  return runOkmStreams(cwd, args, cleanEnv(env));
}
