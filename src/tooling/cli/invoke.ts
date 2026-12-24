/**
 * One `okm` command, from argv to text and an exit code.
 *
 * The bin and the in-process test runner both call {@link invoke}, so a failure
 * prints the same words and leaves the same code in either place. What belongs
 * to a process (the pipes, stdin, the Node version) stays in `cli.ts`.
 */

import { formatFailure, run } from "../migrate/commands.js";
import { CommandFinished, exitCodeFor } from "./outcome.js";
import { outputMode, writeErr } from "./output.js";

/**
 * Runs one command. A failure writes its text to stderr and sets
 * `process.exitCode`; it does not throw.
 *
 * @param argv - Arguments after `okm`
 */
export async function invoke(argv: readonly string[]): Promise<void> {
  try {
    await run(argv);
  } catch (error) {
    if (error instanceof CommandFinished) {
      if (error.stderr.length > 0) writeErr(error.stderr);
      process.exitCode = error.exitCode;
      return;
    }
    const verbose = wantsVerbose(argv) || process.env.OKM_DEBUG === "1";
    const mode = outputMode();
    writeErr(formatFailure(error, verbose, mode.columns, mode.pretty));
    process.exitCode = exitCodeFor(error);
  }
}

function wantsVerbose(argv: readonly string[]): boolean {
  return argv.some(
    (arg) => arg === "--verbose" || arg === "-v" || (/^-[hVvn]+$/.test(arg) && arg.includes("v")),
  );
}
