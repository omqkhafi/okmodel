/**
 * The pooler-setting lint: a docs sentence that names a pooler or connection setting cites a test
 * that sets it.
 *
 * A sentence names a setting when it holds one of {@link POOLER_SETTINGS} as a whole word. It
 * cites a test with a proof comment that follows the sentence: `{/* proof: tests/x.test.ts *\/}` in
 * MDX, `<!-- proof: tests/x.test.ts -->` in Markdown. A comment belongs to the sentence before it.
 * The comment lists one or more paths, separated by commas, and each setting the sentence names has
 * to be set by at least one listed path.
 *
 * {@link POOLER_PROOFS} is the table of what each setting is proven by. The lint also reads every
 * listed file and fails when it does not exist or does not set the setting, so a test that stops
 * setting it breaks the docs that cite it. Decision records and `docs/errors` are not scanned: a
 * record is history, and an error page is generated from the registry text in `src/`, which is
 * where the pooler fix text names `track_extra_parameters`.
 *
 *   bun ./scripts/docs-pooler.ts
 *   bun ./scripts/docs-pooler.ts --report
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { exitOnProblems } from "./report.js";
import { repoRoot } from "./root.js";

/** Settings whose use a sentence must prove. */
export const POOLER_SETTINGS = [
  "track_extra_parameters",
  "ignore_startup_parameters",
  "connect_query",
  "server_reset_query",
  "max_prepared_statements",
  "pool_mode",
] as const;

/** A pooler or connection setting named in {@link POOLER_SETTINGS}. */
export type PoolerSetting = (typeof POOLER_SETTINGS)[number];

/**
 * Test files that set each setting, in a PgBouncer config or a server option.
 *
 * `max_prepared_statements` is set to 200 and to 0 by the PgBouncer harness the Bun.sql named-statements test starts. The
 * PgBouncer default is not a claim this repository proves.
 */
export const POOLER_PROOFS: Readonly<Record<PoolerSetting, readonly string[]>> = {
  track_extra_parameters: [
    "tests/pooler-search-path-pg.test.ts",
    "tests/pooler-namespace-pg.test.ts",
  ],
  ignore_startup_parameters: ["tests/pooler-search-path-pg.test.ts"],
  connect_query: ["tests/pooler-search-path-pg.test.ts"],
  server_reset_query: ["tests/rls-tenancy-pg.test.ts"],
  max_prepared_statements: ["packages/harness/src/pgbouncer.ts"],
  pool_mode: [
    "tests/pooler-service-pg.test.ts",
    "tests/rls-tenancy-pg.test.ts",
    "tests/partitions-pg.test.ts",
    "scripts/pooler-proof.ts",
  ],
};

/** One sentence that names settings, the settings it names, and the paths it cites. */
export type PoolerSentence = {
  readonly path: string;
  readonly sentence: string;
  readonly settings: readonly PoolerSetting[];
  readonly cited: readonly string[];
};

const COMMENT = /\{\/\*\s*proof:\s*([^*]*?)\s*\*\/\}|<!--\s*proof:\s*([^>]*?)\s*-->/g;
const MARK = "⟦";
const MARK_END = "⟧";

/**
 * Sentences that name a pooler setting, with the proof each one cites.
 *
 * Frontmatter, fenced code, and headings are not sentences. A sentence ends at a full stop,
 * question mark, or exclamation mark followed by a space and not by a proof comment.
 *
 * @param path - Path shown in findings
 * @param text - MDX or Markdown source
 * @returns One entry for each sentence that names a setting
 */
export function poolerSentences(path: string, text: string): readonly PoolerSentence[] {
  const prose = text
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(COMMENT, (_all, mdx: string | undefined, md: string | undefined) => {
      return `${MARK}${mdx ?? md ?? ""}${MARK_END}`;
    });
  const found: PoolerSentence[] = [];
  for (const block of prose.split(/\n\s*\n|\n(?=\s*[-*]\s|#{1,6}\s)/)) {
    if (/^\s*#{1,6}\s/.test(block)) continue;
    const flat = block.replace(/\s+/g, " ").trim();
    for (const piece of flat.split(new RegExp(`(?<=[.!?${MARK_END}])\\s+(?!${MARK})`))) {
      const cited = [...piece.matchAll(new RegExp(`${MARK}([^${MARK_END}]*)${MARK_END}`, "g"))]
        .flatMap((match) => (match[1] ?? "").split(","))
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "");
      const sentence = piece
        .replace(new RegExp(`\\s*${MARK}[^${MARK_END}]*${MARK_END}`, "g"), "")
        .trim();
      const settings = POOLER_SETTINGS.filter((name) =>
        new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(sentence),
      );
      if (settings.length > 0) found.push({ path, sentence, settings, cited });
    }
  }
  return found;
}

/**
 * Problems for sentences that name a setting without proof.
 *
 * @param sentences - Output of {@link poolerSentences}
 * @param proofs - Which files set which setting
 * @returns Problem lines. Empty when every sentence cites a test that sets what it names
 */
export function poolerSentenceProblems(
  sentences: readonly PoolerSentence[],
  proofs: Readonly<Record<PoolerSetting, readonly string[]>> = POOLER_PROOFS,
): readonly string[] {
  const problems: string[] = [];
  for (const entry of sentences) {
    for (const setting of entry.settings) {
      const table = proofs[setting];
      if (entry.cited.some((cited) => table.includes(cited))) continue;
      const why =
        table.length === 0
          ? "no test in the repository sets it"
          : `cite one of ${table.join(", ")}`;
      problems.push(
        `docs-pooler: ${entry.path} names ${setting} and cites no test that sets it (${why}): ${entry.sentence}`,
      );
    }
  }
  return problems;
}

/**
 * Problems for table rows whose file does not set the setting.
 *
 * A file sets a setting when a line that is not a comment holds `setting =` or `setting=`.
 *
 * @param root - Repository root
 * @param proofs - Which files set which setting
 * @returns Problem lines
 */
export function poolerTableProblems(
  root: string,
  proofs: Readonly<Record<PoolerSetting, readonly string[]>> = POOLER_PROOFS,
): readonly string[] {
  const problems: string[] = [];
  for (const setting of POOLER_SETTINGS) {
    for (const file of proofs[setting]) {
      const path = join(root, file);
      if (!existsSync(path)) {
        problems.push(`docs-pooler: ${file} is listed for ${setting} and does not exist`);
        continue;
      }
      const setsIt = readFileSync(path, "utf8")
        .split("\n")
        .some(
          (line) =>
            !/^\s*(?:\*|\/\/|\/\*)/.test(line) && new RegExp(`\\b${setting}\\s*=`).test(line),
        );
      if (!setsIt)
        problems.push(`docs-pooler: ${file} is listed for ${setting} and does not set it`);
    }
  }
  return problems;
}

/**
 * Every file the lint reads: handbook pages, the README, skills, and the top-level docs.
 *
 * @param root - Repository root
 * @returns Repository-relative paths
 */
export function poolerLintFiles(root: string): readonly string[] {
  const files: string[] = [];
  const walk = (dir: string, extensions: readonly string[], skip: readonly string[]): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (!skip.includes(name)) walk(path, extensions, skip);
      } else if (extensions.some((extension) => name.endsWith(extension))) {
        files.push(relative(root, path));
      }
    }
  };
  walk(join(root, "site/content/docs"), [".mdx"], []);
  walk(join(root, "skills"), [".md"], []);
  walk(join(root, "docs"), [".md"], ["decisions", "errors"]);
  if (existsSync(join(root, "README.md"))) files.push("README.md");
  return files;
}

/**
 * Sentences that name a pooler setting anywhere the lint reads.
 *
 * @param root - Repository root
 * @returns Entries with the proof each cites
 */
export function poolerFindings(root: string = repoRoot()): readonly PoolerSentence[] {
  return poolerLintFiles(root).flatMap((file) =>
    poolerSentences(file, readFileSync(join(root, file), "utf8")),
  );
}

/**
 * Problems from the pooler-setting lint.
 *
 * @param root - Repository root
 * @returns Problem lines. Empty when the lint passes
 */
export function poolerSettingProblems(root: string = repoRoot()): readonly string[] {
  return [...poolerTableProblems(root), ...poolerSentenceProblems(poolerFindings(root))];
}

if (import.meta.main) {
  if (process.argv.includes("--report")) {
    for (const entry of poolerFindings()) {
      console.log(
        `${entry.path}: ${entry.settings.join(", ")} -> ${entry.cited.join(", ") || "(none)"}\n  ${entry.sentence}`,
      );
    }
  }
  exitOnProblems(poolerSettingProblems());
}
