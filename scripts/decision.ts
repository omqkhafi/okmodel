/**
 * Prints one decision, by number or by slug.
 *
 *   bun ./scripts/decision.ts D91
 *   bun ./scripts/decision.ts decisions-are-named-by-slug
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DECISIONS_DIR, isDecisionId, loadDecisionRecords } from "./decisions.js";
import { exitOnProblems } from "./report.js";
import { repoRoot } from "./root.js";

if (import.meta.main) {
  const root = repoRoot();
  const [argument] = process.argv.slice(2);
  const loaded = loadDecisionRecords(root);
  exitOnProblems(loaded.problems);
  if (argument === undefined || !isDecisionId(argument)) {
    exitOnProblems(["decision: usage is D### or a slug"]);
  } else if (!loaded.records.some((record) => record.id === argument)) {
    exitOnProblems([`decision: no file for ${argument}`]);
  } else {
    process.stdout.write(readFileSync(join(root, DECISIONS_DIR, `${argument}.md`), "utf8"));
  }
}
