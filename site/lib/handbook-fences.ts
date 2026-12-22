/**
 * Handbook `ts` fences the docs runner and the browser runner share.
 *
 * One scan decides which blocks are complete `schema()` programs and which
 * of those opted into Run. The markdown twins strip the same flag.
 */

const FENCE = /```ts([^\n]*)\n([\s\S]*?)```/g;
const TOKEN = /(?<=^|\s)([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|(\d+)))?/g;

/** One fenced TypeScript sample. */
export type HandbookFence = {
  readonly meta: string;
  readonly title: string;
  readonly body: string;
};

/**
 * Every `ts` fence on a page, in order.
 *
 * @param text - Page source
 */
export function handbookFences(text: string): HandbookFence[] {
  const fences: HandbookFence[] = [];
  for (const match of text.matchAll(FENCE)) {
    const meta = match[1] ?? "";
    const body = match[2] ?? "";
    fences.push({ meta, title: fenceTitle(meta), body });
  }
  return fences;
}

/**
 * Output a page may show for a complete program, by the suffix of the fence title.
 *
 * `plan` is what `okm migrate plan` prints for the program on an empty database. `check` is what
 * `okm check` prints for it: the lint finding or the refusal. A text fence titled
 * `<program>.plan.out` or `<program>.check.out` is compared with the real output.
 */
export const CAPTURED_OUTPUTS = {
  plan: ["migrate", "plan"],
  check: ["check"],
} as const satisfies Record<string, readonly string[]>;

/** One output fence and the command whose output it shows. */
export type CapturedOutput = {
  readonly suffix: keyof typeof CAPTURED_OUTPUTS;
  readonly argv: readonly string[];
  readonly title: string;
  readonly expected: string;
};

const TEXT_FENCE = /```text title="([^"]+)"[^\n]*\n([\s\S]*?)```/g;

/**
 * The `.plan.out` and `.check.out` fences that belong to one program.
 *
 * @param text - Page source
 * @param title - Title of the program fence, such as `partial.ts`
 */
export function capturedOutputs(text: string, title: string): CapturedOutput[] {
  const stem = title.replace(/\.ts$/, "");
  const found: CapturedOutput[] = [];
  for (const match of text.matchAll(TEXT_FENCE)) {
    const fenceName = match[1] ?? "";
    for (const suffix of Object.keys(CAPTURED_OUTPUTS) as (keyof typeof CAPTURED_OUTPUTS)[]) {
      if (fenceName !== `${stem}.${suffix}.out`) continue;
      found.push({ suffix, argv: CAPTURED_OUTPUTS[suffix], title: fenceName, expected: match[2] ?? "" });
    }
  }
  return found;
}

/**
 * Titles of `.plan.out` and `.check.out` fences that no complete program on the page owns.
 *
 * @param text - Page source
 */
export function orphanedOutputs(text: string): string[] {
  const programs = new Set(pushableSchemas(text).map((sample) => sample.title.replace(/\.ts$/, "")));
  const orphans: string[] = [];
  for (const match of text.matchAll(TEXT_FENCE)) {
    const name = /^(.*)\.(?:plan|check)\.out$/.exec(match[1] ?? "")?.[1];
    if (name !== undefined && !programs.has(name)) orphans.push(match[1] ?? "");
  }
  return orphans;
}

/**
 * Output as a page shows it: no config line, no temporary path, the program's own file name, and
 * the docs roles under the names a page gives them (`app`, not `okm_docs_app`).
 *
 * @param out - Combined output of a command
 * @param title - Title of the program fence, which the loop wrote as `schema.ts`
 */
export function shownOutput(out: string, title: string): string {
  return out
    .split("\n")
    .filter((line) => !line.startsWith("config: "))
    .join("\n")
    .replace(/\/tmp\/okm-loop-[^/\s]+\/app\//g, "")
    .replace(/okm_docs_(migrator|app|reporting|reader)/g, "$1")
    .replaceAll("schema.ts:", `${title}:`)
    .trim();
}

const SH_FENCE = /```sh title="([^"]+\.sh)"[^\n]*\n([\s\S]*?)```/g;

/** One command fence, the output the page shows for it, and the program it runs against. */
export type CliFence = {
  readonly title: string;
  readonly commands: readonly (readonly string[])[];
  readonly expected: string;
  /** The last complete program above the fence, which the loop applies first. */
  readonly program:
    | { readonly title: string; readonly body: string; readonly roles: boolean }
    | undefined;
};

/**
 * Shell fences titled `<name>.sh` that have a text fence titled `<name>.sh.out`.
 *
 * Each line of the fence is one `okm` command: `okm ...`, `bunx okm ...`, or `bun run okm ...`.
 * The commands run in the project the nearest complete program above the fence made and applied.
 *
 * @param text - Page source
 */
export function cliFences(text: string): CliFence[] {
  const found: CliFence[] = [];
  for (const match of text.matchAll(SH_FENCE)) {
    const title = match[1] ?? "";
    const expected = new RegExp(
      `\`\`\`text title="${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.out"[^\\n]*\\n([\\s\\S]*?)\`\`\``,
    ).exec(text)?.[1];
    if (expected === undefined) continue;
    const commands = (match[2] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .map((line) => line.replace(/^(?:bunx|bun run|npx)\s+okm\b|^okm\b/, "").trim())
      .map((line) => line.match(/"[^"]*"|'[^']*'|\S+/g)?.map((word) => word.replace(/^["']|["']$/g, "")) ?? []);
    const before = text.slice(0, match.index ?? 0);
    const programs = pushableSchemas(before);
    found.push({ title, commands, expected, program: programs.at(-1) });
  }
  return found;
}

/**
 * Fences that are a complete exported `schema()` program.
 *
 * A fragment that never calls `schema()`, imports a sibling file, or opens a
 * connection stays with the typecheck and is not pushed.
 *
 * @param text - Page source
 */
export function pushableSchemas(
  text: string,
): { title: string; body: string; roles: boolean; pull: boolean }[] {
  const samples: { title: string; body: string; roles: boolean; pull: boolean }[] = [];
  for (const fence of handbookFences(text)) {
    if (!isCompleteSchema(fence.body)) continue;
    samples.push({
      title: fence.title,
      body: fence.body,
      roles: hasFlag(fence.meta, "roles"),
      pull: !hasFlag(fence.meta, "no-pull"),
    });
  }
  return samples;
}

/**
 * Why a fence that mentions `schema(` is not a program the closed loop can run.
 *
 * A runtime program opens a connection and needs the app. A fence that
 * imports a sibling file or exports nothing is a fragment of a larger
 * project. A complete program, or a fence without `schema(`, has no reason.
 *
 * @param body - Fence source, without the opening line
 */
export function fragmentReason(body: string): string | undefined {
  if (!body.includes("schema(")) return undefined;
  if (needsTheApp(body)) return "runtime program";
  if (/from\s+["']\.\.?\/|import\s+["']\.\.?\//.test(body)) return "imports a sibling file";
  if (!/\bexport\s+(?:default|const|function|async)\b/.test(body)) return "exports nothing";
  return undefined;
}

/**
 * Whether the module is a runtime program the closed loop cannot load.
 *
 * A `connect(` inside a function body only runs when something calls the function. A
 * module that exports its schema and keeps `connect()` there can be loaded by the CLI, and
 * the exported function runs after the loop. A `connect(` at the top level, or in a module
 * that exports no schema, needs the app.
 *
 * @param body - Fence source, without the opening line
 */
function needsTheApp(body: string): boolean {
  if (!body.includes("connect(")) return false;
  const topLevel = /^(?:export\s+)?(?:const|let|var|await\s+using|using)\b[^\n]*\bconnect\(/m;
  const exportsSchema = /^export\s+(?:const\s+\w+\s*=\s*schema\(|default\s+schema\()/m;
  return topLevel.test(body) || !exportsSchema.test(body);
}

/**
 * Whether a fence body is safe to execute as its own module.
 *
 * @param body - Fence source, without the opening line
 */
export function isCompleteSchema(body: string): boolean {
  return body.includes("schema(") && fragmentReason(body) === undefined;
}

/**
 * Whether the fence info string has a bare `run` flag.
 *
 * `run="id"` is the id the build writes. `title="run.ts"` is a file name.
 * Neither is the flag.
 *
 * @param meta - Text after the language on the opening line
 */
export function hasRunFlag(meta: string): boolean {
  return hasFlag(meta, "run");
}

/**
 * Whether the fence info string has a bare flag of this name.
 *
 * `roles` on a program fence runs it with the docs roles, so its grants are applied.
 * `no-pull` leaves the pulled-project steps out.
 *
 * @param meta - Text after the language on the opening line
 * @param flag - Flag name
 */
export function hasFlag(meta: string, flag: string): boolean {
  for (const match of meta.matchAll(TOKEN)) {
    const name = match[1];
    const quoted = match[2] ?? match[3];
    const number = match[4];
    if (name === flag && quoted === undefined && number === undefined) return true;
  }
  return false;
}

/**
 * Stable id for one marked fence.
 *
 * The index is the nth `run` flag on that page, starting at 0.
 *
 * @param page - Path under `content/docs`, such as `schema/the-schema.mdx`
 * @param title - Fence title
 * @param index - Occurrence on the page
 */
export function runExampleId(page: string, title: string, index: number): string {
  const stem = page.replace(/\\/g, "/").replace(/\.mdx$/i, "");
  const slug = stem.replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "");
  const name = title.replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "");
  return `${slug}-${name}-${String(index)}`;
}

/**
 * Marked fences that are also complete schemas, in page order.
 *
 * @param text - Page source
 * @param page - Path under `content/docs`
 */
export function markedRunFences(
  text: string,
  page: string,
): { readonly id: string; readonly title: string; readonly body: string }[] {
  const found: { id: string; title: string; body: string }[] = [];
  let index = 0;
  for (const fence of handbookFences(text)) {
    if (!hasRunFlag(fence.meta) || !isCompleteSchema(fence.body)) continue;
    found.push({
      id: runExampleId(page, fence.title, index),
      title: fence.title,
      body: fence.body,
    });
    index += 1;
  }
  return found;
}

/**
 * Removes the Run flag and the build id from opening fence lines.
 *
 * Code inside a fence is left alone, including a file named `run.ts`.
 *
 * @param markdown - Page markdown
 */
export function stripRunMarkup(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let open = false;
  const next = lines.map((line) => {
    if (!line.startsWith("```")) return line;
    const closing = open;
    open = !open;
    if (closing) return line;
    return stripFenceInfo(line);
  });
  return next.join("\n");
}

/**
 * Appends a bare `run` flag to the nth complete fence with this title.
 *
 * @param text - Page source
 * @param title - Fence title
 * @param nth - Zero-based match among complete fences with that title
 * @returns The page, with one flag added
 */
export function insertRunFlag(text: string, title: string, nth: number): string {
  let seen = 0;
  for (const match of text.matchAll(FENCE)) {
    const meta = match[1] ?? "";
    const body = match[2] ?? "";
    if (!isCompleteSchema(body) || fenceTitle(meta) !== title) continue;
    if (seen === nth) {
      if (hasRunFlag(meta)) return text;
      const at = (match.index ?? 0) + match[0].indexOf("\n");
      return `${text.slice(0, at).trimEnd()} run${text.slice(at)}`;
    }
    seen += 1;
  }
  throw new Error(`missing fence ${title} #${String(nth)}`);
}

/**
 * Points `okmodel/…` imports at source files.
 *
 * @param body - Module source
 * @param imports - Specifier and absolute path, longer specifiers first
 */
export function rewritePackageImports(
  body: string,
  imports: readonly (readonly [string, string])[],
): string {
  let next = body;
  for (const [specifier, path] of imports) {
    next = next.replaceAll(`from "${specifier}"`, `from ${JSON.stringify(path)}`);
    next = next.replaceAll(`from '${specifier}'`, `from ${JSON.stringify(path)}`);
    next = next.replaceAll(`import "${specifier}"`, `import ${JSON.stringify(path)}`);
    next = next.replaceAll(`import '${specifier}'`, `import ${JSON.stringify(path)}`);
  }
  return next;
}

/**
 * Fence title, or `schema.ts` when the info string has none.
 *
 * @param meta - Text after the language
 */
function fenceTitle(meta: string): string {
  return /title="([^"]+)"/.exec(meta)?.[1] ?? "schema.ts";
}

/**
 * Opening fence line with the Run flag and the build id removed.
 *
 * @param line - A line that starts a fence
 */
function stripFenceInfo(line: string): string {
  const fence = line.slice(0, 3);
  let info = line.slice(3);
  info = info.replace(/[ \t]+run="[^"]*"/g, "");
  info = info.replace(/[ \t]+run='[^']*'/g, "");
  info = info.replace(/[ \t]+run(?=[ \t]|$)/g, "");
  return `${fence}${info.replace(/[ \t]+$/g, "")}`;
}
