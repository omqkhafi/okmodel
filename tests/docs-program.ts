/**
 * One handbook program through the closed loop. `docs-examples-pg.test.ts` deals
 * the programs to `docs-examples.worker.ts` processes, and both use this.
 */

import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import type { DocsProgram } from "../scripts/docs-shard.js";
import { capturedOutputs, shownOutput } from "../site/lib/handbook-fences.js";
import { closedLoop } from "./closed-loop.js";

/** What one program did. */
export type ProgramResult = {
  readonly problems: readonly string[];
  readonly kind: "passed" | "refused" | "extension" | "failed";
  /** The documented refusal code, of a `refused` program. */
  readonly code?: string;
  /** The missing extension, of an `extension` program. */
  readonly extension?: string;
  /** 1 when the exported function ran, and 1 when its output was compared. */
  readonly ran: number;
  readonly compared: number;
  /** How many `plan` and `check` output fences were compared. */
  readonly shown: number;
};

/** The id the cache and the workers name a program by. */
export function programId(sample: DocsProgram): string {
  return `${sample.rel}#${sample.title}`;
}

/**
 * Runs one program on a new database and compares what the page shows.
 *
 * @param sample - The program
 * @param server - Server to make the database on. Default: the topology primary
 */
export async function runProgram(sample: DocsProgram, server?: string): Promise<ProgramResult> {
  const problems: string[] = [];
  const runner = exportedRunner(sample.body);
  const owned = capturedOutputs(sample.text, sample.title);
  const expected = outputFence(sample.text, sample.title);
  let ran = 0;
  let compared = 0;
  let shown = 0;
  const database = await createIsolatedDatabase(server);
  try {
    if (expected !== undefined && (runner === undefined || !sample.body.includes("console.log("))) {
      problems.push(
        `${sample.rel} ${sample.title} has an .out fence and nothing in the program prints it`,
      );
    }
    const outcome = await closedLoop(sample.body, database.url, {
      documented: (code) => sample.text.includes(code),
      capture: owned.map((output) => output.argv),
      ...(sample.roles ? { roles: true } : {}),
      ...(runner === undefined ? {} : { script: runner }),
    });
    if (outcome.kind === "passed" || outcome.kind === "refused") {
      for (const output of owned) {
        shown += 1;
        const printed = shownOutput(
          outcome.outputs[`capture ${output.argv.join(" ")}`] ?? "",
          sample.title,
        );
        if (printed !== output.expected.trim()) {
          problems.push(
            `${sample.rel} ${output.title} printed ${JSON.stringify(printed)}, the page shows ${JSON.stringify(output.expected.trim())}`,
          );
        }
      }
    }
    if (outcome.kind === "passed") {
      if (runner !== undefined) ran += 1;
      if (runner !== undefined && expected !== undefined && sample.body.includes("console.log(")) {
        compared += 1;
        // The loop writes the program as schema.ts, and a source location names that file.
        const printed = outcome.outputs["script"]?.replaceAll("schema.ts:", `${sample.title}:`);
        if (printed?.trim() !== expected.trim()) {
          problems.push(
            `${sample.rel} ${sample.title} printed ${JSON.stringify(printed)}, the page shows ${JSON.stringify(expected)}`,
          );
        }
      }
    } else if (outcome.kind === "failed") {
      problems.push(`${sample.rel} ${sample.title} at ${outcome.step}: ${outcome.detail}`);
    }
    return {
      problems,
      kind: outcome.kind,
      ...(outcome.kind === "refused" ? { code: outcome.code } : {}),
      ...(outcome.kind === "extension" ? { extension: outcome.name } : {}),
      ran,
      compared,
      shown,
    };
  } finally {
    await database.close();
  }
}

/**
 * The text fence a page shows as the output of `file.ts`, titled `file.out`.
 *
 * @param text - Page source
 * @param title - Title of the program fence
 * @returns The fence body, or `undefined` when the page shows none
 */
export function outputFence(text: string, title: string): string | undefined {
  const out = title.replace(/\.ts$/, ".out");
  return new RegExp(
    `\`\`\`text title="${out.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\n([\\s\\S]*?)\`\`\``,
  ).exec(text)?.[1];
}

/**
 * A script that calls the one exported `async function name(url: string)` of a program.
 *
 * Such a program holds its `connect()` inside that function, so the closed loop can load
 * the schema and then run the function against the database it built.
 *
 * @param body - Fence source
 * @returns The script, or `undefined` when the program exports no such function
 */
function exportedRunner(body: string): string | undefined {
  const names = [...body.matchAll(/^export\s+async\s+function\s+(\w+)\(url: string\)/gm)].map(
    (match) => match[1] ?? "",
  );
  if (names.length !== 1) return undefined;
  return `import { ${names[0] ?? ""} } from "./schema.ts";\n\nawait ${names[0] ?? ""}(process.env.DATABASE_URL!);\n`;
}
