/**
 * Homepage hero copy. One place, so the HTML hero and its markdown twin say the
 * same thing. Every claim here is one the hero stage shows or the README makes.
 */

/** The two lines of the headline. Joined, they are the page's `h1`. */
export const HERO_HEADLINE_LINES = ["Edit your schema.", "Get a safe migration."] as const;

/** Positioning pill above the headline. */
export const HERO_PILL = "SQL into TypeScript, PostgreSQL first";

/** One-paragraph pitch under the headline. */
export const HERO_SUBHEAD =
  "Every change to schema.ts becomes a lock-aware migration, a lint report, and fresh types. Typed in TypeScript, with no runtime dependencies.";

/** Label of the agent setup button. */
export const HERO_AGENT_LABEL = "Set up with your agent";

/** Label of the agent setup button while the prompt is on the clipboard. */
export const HERO_AGENT_COPIED = "Copied! Paste to agent";

/**
 * Prompt the agent setup button copies. Every command is one the README gives,
 * and the safe command order matches the `okmodel` skill.
 *
 * @param install - Install command, for example `bun add okmodel`
 * @param origin - Site origin with no trailing slash
 */
export function heroAgentPrompt(install: string, origin: string): string {
  return [
    "Set up OKModel, which turns SQL into TypeScript and works with PostgreSQL today, in this project.",
    `1. Run \`${install}\`.`,
    "2. Run `bunx okm init --agents` to write the project notes and the okmodel skill.",
    `3. Read the handbook at ${origin}/llms.txt before you write a schema.`,
    "4. Run `okm check` and `okm migrate plan` before `okm migrate apply`.",
  ].join("\n");
}
