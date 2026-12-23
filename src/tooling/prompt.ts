/**
 * One line of input from the terminal.
 *
 * The question goes to stderr so `--json` output on stdout stays clean.
 * Callers ask only when stdin is a terminal and neither `--yes` nor
 * `--json` was passed.
 */

import { OkmError } from "../contracts/error.js";

/**
 * Asks one question and returns the trimmed answer.
 *
 * Ctrl+D ends the input, and readline reports that as an abort: a person leaving,
 * not a bug. It is `cancelled` for every question, so no caller has to catch it.
 *
 * @param label - The prompt text
 * @returns The answer, possibly empty
 * @throws OkmError `cancelled` when the person ended the input
 */
export async function ask(label: string): Promise<string> {
  // import-once: allow CLI prompt, a person answers between calls
  const { createInterface } = await import("node:readline/promises");
  const prompts = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await prompts.question(label)).trim();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      (error.name !== "AbortError" && !/Ctrl\+D/.test(error.message))
    ) {
      throw error;
    }
    throw new OkmError("cancelled", "Cancelled at the prompt.", {
      kind: "cancelled",
      cause: error,
      fix: { summary: "Run the command again and answer the question." },
    });
  } finally {
    prompts.close();
  }
}
