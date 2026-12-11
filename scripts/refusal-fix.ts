import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { listTypeScriptFiles } from "./files.js";
import { exitOnProblems } from "./report.js";
import { repoRoot } from "./root.js";

/**
 * Helpers that take the fix as a required argument. A throw through one of them cannot lack a fix.
 */
const WITH_FIX = new Set([
  "invalidOption",
  "refuseOption",
  "refuseValue",
  "closedKeys",
  // The error-page example pairs catch an error. They throw nothing.
  "thrown",
]);

/** Fix sentences that say nothing about the call. Only the default for a kind may hold them. */
const GENERIC_FIX = [
  "Pass the value the message says this call takes.",
  "Change the value so it passes the check.",
  "Use a name the message lists.",
];

/** Files that name the code without throwing it: the error type, the registry, the generic default. */
const NAMES_ONLY = new Set(["src/contracts/error.ts", "src/tooling/errors/registry.ts"]);

/**
 * `throwNamed` sites that keep the shared default.
 *
 * A sentence at the call is inlined into the featureless startup graph. These
 * files are on that graph, so the fix stays the one default in `throwNamed`.
 */
const STARTUP_DEFAULT_FIX = new Set([
  "src/dialects/pg/schema.ts",
  "src/runtime/client.ts",
  "src/runtime/plan.ts",
]);

/**
 * Finds every OKM1120 throw site that has no fix of its own.
 *
 * A refusal with the code `OKM1120` must say what to pass instead. The site is one of the shared
 * helpers in `src/contracts/option.ts`, which take the fix as an argument; `fail("OKM1120", message,
 * fix)`, which the type refuses without a fix; or `new OkmError("OKM1120", message, { fix })`. Any
 * other call that names the code is a problem, and so is a fix sentence that is the generic default.
 *
 * @param root - Repository root
 * @returns One line per problem, `path:line text`
 */
export function refusalFixProblems(root: string): readonly string[] {
  const problems: string[] = [];
  for (const file of listTypeScriptFiles(join(root, "src"))) {
    const path = relative(root, file).split("\\").join("/");
    problems.push(...sourceProblems(path, readFileSync(file, "utf8")));
  }
  return problems;
}

/**
 * The same check over one file's text.
 *
 * @param path - Path shown in a problem
 * @param text - Source text
 * @returns One line per problem
 */
export function sourceProblems(path: string, text: string): readonly string[] {
  const problems: string[] = [];
  if (!NAMES_ONLY.has(path)) {
    for (const generic of GENERIC_FIX) {
      for (const at of occurrences(text, generic)) {
        problems.push(`${path}:${lineOf(text, at)} generic fix: ${generic}`);
      }
    }
    const site = /([A-Za-z_$][\w$]*)\(\s*"OKM1120"/g;
    for (const found of text.matchAll(site)) {
      const callee = found[1] ?? "";
      const open = found.index + callee.length;
      const line = lineOf(text, found.index);
      const args = splitArguments(text, open);
      if (callee === "OkmError") {
        if (!/\bfix\b/.test(args.join(","))) {
          problems.push(`${path}:${line} new OkmError("OKM1120") has no fix`);
        }
      } else if (callee === "fail") {
        if ((args[2] ?? "").trim().length === 0) {
          problems.push(`${path}:${line} fail("OKM1120") has no fix`);
        }
      } else if (callee !== "throwNamed" && !WITH_FIX.has(callee)) {
        problems.push(`${path}:${line} ${callee}("OKM1120") throws without a fix`);
      }
    }
  }
  const named = /throwNamed\s*\(/g;
  for (const found of text.matchAll(named)) {
    const open = (found.index ?? 0) + found[0].length - 1;
    const args = splitArguments(text, open);
    const fix = (args[4] ?? "").trim();
    const line = lineOf(text, found.index ?? 0);
    if (fix.length === 0) {
      if (!STARTUP_DEFAULT_FIX.has(path)) problems.push(`${path}:${line} throwNamed has no fix`);
    } else if (GENERIC_FIX.some((generic) => fix.includes(generic))) {
      problems.push(`${path}:${line} throwNamed generic fix`);
    }
  }
  return problems;
}

function occurrences(text: string, part: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) {
    found.push(at);
  }
  return found;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let at = text.indexOf("\n"); at !== -1 && at < index; at = text.indexOf("\n", at + 1)) {
    line += 1;
  }
  return line;
}

/** The top-level arguments of the call whose `(` is at `open`. Strings and brackets are skipped. */
function splitArguments(text: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = open + 1;
  for (let at = open; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (quote !== undefined) {
      if (char === "\\") at += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(" || char === "{" || char === "[") depth += 1;
    else if (char === ")" || char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) {
        args.push(text.slice(start, at));
        return args;
      }
    } else if (char === "," && depth === 1) {
      args.push(text.slice(start, at));
      start = at + 1;
    }
  }
  args.push(text.slice(start));
  return args;
}

if (import.meta.main) exitOnProblems(refusalFixProblems(repoRoot()));
