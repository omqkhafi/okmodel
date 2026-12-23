/**
 * Refuses an `import()` that makes a new promise each time it runs.
 *
 * Bun can run the callbacks of two `import()`s of one module out of order, so a
 * path that runs twice keeps the promise in a module-level `let`:
 * `(x ??= import("./m.js"))`, with or without `.then` on the import. A one-shot site carries
 * `// import-once: allow <reason>` on its line or on the line above.
 * `typeof import("./m.js")` is a type, not a call, and is not looked at.
 *
 *   bun ./scripts/import-once.ts [root]
 */

import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { parseSync } from "oxc-parser";

import { listTypeScriptFiles } from "./files.js";
import { exitOnProblems } from "./report.js";
import { repoRoot } from "./root.js";

const MARKER = "import-once: allow";

const FIX =
  'declare `let x: Promise<typeof import("./m.js")> | undefined;` at module level and use ' +
  `\`(x ??= import("./m.js"))\`, or mark a one-shot site with \`// ${MARKER} <reason>\``;

/** Any ESTree node. The walk reads the few fields it needs by name. */
type Node = { readonly type: string; readonly start: number; readonly [key: string]: unknown };

/**
 * The refused `import()` calls of one file.
 *
 * @param source - File text
 * @param filename - Name in the report; the extension picks the dialect
 * @returns One `file:line` message per refused call, in source order
 */
export function importOnceProblems(source: string, filename = "module.ts"): readonly string[] {
  const parsed = parseSync(filename, source, { sourceType: "module" });
  const failure = parsed.errors[0];
  if (failure !== undefined) {
    return [`${filename}: ${failure.message}`];
  }

  const lineOf = (offset: number): number => source.slice(0, offset).split("\n").length;

  /** Lines a marker with a reason covers. */
  const allowed = new Set<number>();
  for (const comment of parsed.comments) {
    const text = comment.value.trim();
    if (comment.type !== "Line" || !text.startsWith(`${MARKER} `)) continue;
    const line = lineOf(comment.start);
    allowed.add(line);
    const before = source.slice(source.lastIndexOf("\n", comment.start) + 1, comment.start);
    if (before.trim() === "") allowed.add(line + 1);
  }

  const program = parsed.program as unknown as Node;
  const moduleLets = new Set(
    (program["body"] as readonly Node[])
      .map((statement) =>
        statement.type === "ExportNamedDeclaration" ? statement["declaration"] : statement,
      )
      .filter((node) => isNode(node) && node["kind"] === "let")
      .flatMap((node) => declaredNames(node as Node)),
  );

  const lines: number[] = [];
  const cached = new Set<Node>();
  const visit = (node: Node, shadowed: ReadonlySet<string>): void => {
    const inner = node === program ? shadowed : withScope(node, shadowed);
    const assigned = cachedImport(node);
    if (assigned !== undefined && moduleLets.has(assigned.name) && !inner.has(assigned.name)) {
      cached.add(assigned.call);
    }
    if (node.type === "ImportExpression" && !cached.has(node)) {
      const line = lineOf(node.start);
      if (!allowed.has(line)) lines.push(line);
    }
    for (const child of children(node)) visit(child, inner);
  };
  visit(program, new Set());

  return lines.map((line) => `${filename}:${line}: uncached import(): ${FIX}`);
}

/**
 * The refused `import()` calls of every TypeScript file under `root`.
 *
 * @param root - Source folder
 */
export function checkImportOnce(root: string): readonly string[] {
  return listTypeScriptFiles(root).flatMap((file) =>
    importOnceProblems(readFileSync(file, "utf8"), relative(process.cwd(), file)),
  );
}

/** `name ??= import(...)`, also in parentheses or with `.then`, `.catch`, or `.finally` after it. */
function cachedImport(node: Node): { readonly name: string; readonly call: Node } | undefined {
  if (node.type !== "AssignmentExpression" || node["operator"] !== "??=") return undefined;
  const left = node["left"] as Node;
  if (left.type !== "Identifier") return undefined;
  let call = node["right"] as Node;
  for (;;) {
    if (call.type === "ImportExpression") return { name: left["name"] as string, call };
    if (call.type === "ParenthesizedExpression") {
      call = call["expression"] as Node;
      continue;
    }
    if (call.type !== "CallExpression") return undefined;
    const callee = call["callee"] as Node;
    if (callee.type !== "MemberExpression") return undefined;
    const method = (callee["property"] as Node)["name"];
    if (method !== "then" && method !== "catch" && method !== "finally") return undefined;
    call = callee["object"] as Node;
  }
}

/** `shadowed` plus the names `node` declares for its own subtree. */
function withScope(node: Node, shadowed: ReadonlySet<string>): ReadonlySet<string> {
  const names: string[] = [];
  if (Array.isArray(node["params"])) {
    for (const param of node["params"]) names.push(...boundNames(param));
  }
  if (node.type === "CatchClause") names.push(...boundNames(node["param"]));
  if (node.type === "BlockStatement" || node.type === "StaticBlock") {
    for (const statement of node["body"] as readonly Node[]) {
      names.push(...declaredNames(statement));
    }
  }
  if (isNode(node["init"])) names.push(...declaredNames(node["init"]));
  if (isNode(node["left"])) names.push(...declaredNames(node["left"]));
  return names.length === 0 ? shadowed : new Set([...shadowed, ...names]);
}

function declaredNames(node: Node): string[] {
  if (node.type !== "VariableDeclaration") return [];
  return (node["declarations"] as readonly Node[]).flatMap((item) => boundNames(item["id"]));
}

/** Every identifier under a binding pattern. A type or default name counts too, which only refuses more. */
function boundNames(pattern: unknown): string[] {
  if (!isNode(pattern)) return [];
  if (pattern.type === "Identifier") return [pattern["name"] as string];
  return children(pattern).flatMap(boundNames);
}

function children(node: Node): Node[] {
  return Object.values(node)
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter(isNode);
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && "type" in value;
}

if (import.meta.main) {
  exitOnProblems(checkImportOnce(process.argv[2] ?? join(repoRoot(), "src")));
}
