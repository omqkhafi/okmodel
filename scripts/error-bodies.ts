/**
 * Writes `tests/fixtures/cli-error-bodies.snap.json`: the body of every registry code.
 * `tests/error-pages.test.ts` fails when the file is behind.
 *
 *   bun ./scripts/error-bodies.ts --write
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { ERROR_DOCS } from "../src/tooling/errors/registry.js";
import { errorBody } from "../src/tooling/errors/body.js";
import { repoRoot } from "./root.js";

/** The snapshot file contents for the registry as it is now. */
export function renderErrorBodies(): string {
  const bodies = ERROR_DOCS.map((doc) =>
    errorBody(new OkmError(doc.code, doc.summary, { fix: { summary: doc.fix } })),
  );
  return `${JSON.stringify(bodies, null, 2)}\n`;
}

if (import.meta.main) {
  if (!process.argv.includes("--write")) {
    console.error("Pass --write to regenerate tests/fixtures/cli-error-bodies.snap.json.");
    process.exit(1);
  }
  writeFileSync(join(repoRoot(), "tests/fixtures/cli-error-bodies.snap.json"), renderErrorBodies());
  console.log("error-bodies: wrote the snapshot");
}
