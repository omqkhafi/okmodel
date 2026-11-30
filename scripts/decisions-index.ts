/**
 * Writes `docs/decisions/INDEX.md` from the decision files on disk.
 *
 * The file is generated and not committed. `bun run docs:check` writes it too.
 *
 *   bun ./scripts/decisions-index.ts
 */

import { loadDecisionRecords, writeDecisionIndex } from "./decisions.js";
import { exitOnProblems } from "./report.js";
import { repoRoot } from "./root.js";

if (import.meta.main) {
  const root = repoRoot();
  const loaded = loadDecisionRecords(root);
  exitOnProblems(loaded.problems);
  writeDecisionIndex(root, loaded.records);
  console.log("decisions-index: wrote docs/decisions/INDEX.md");
}
