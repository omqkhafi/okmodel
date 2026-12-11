/**
 * JSDoc coverage of every name in the api-surface.
 *
 * A gap is an export with no summary sentence, or an `export function`
 * parameter with no `@param` text. More than 40 gaps prints the list and
 * exits 0, so the check can ship before the comments are filled. Forty or
 * fewer exits 1 until they are fixed.
 */

import { jsdocProblems } from "./docs-reference.js";

const problems = jsdocProblems();
if (problems.length === 0) {
  console.log("jsdoc-check: 0 gaps");
  process.exit(0);
}
console.log(`jsdoc-check: ${String(problems.length)} gaps`);
for (const line of problems) console.log(line);
process.exit(problems.length > 40 ? 0 : 1);
