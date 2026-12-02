/**
 * Changelog notes from merged pull request titles.
 */

import { expect, test } from "bun:test";

import {
  addedDraft,
  addedFromFeatures,
  changelogFromCommits,
  insertUnreleasedNotes,
  registryFeatureKeys,
  unreleasedMinor,
  type AddedFeaturePage,
  type CommitNote,
} from "./changelog-from-commits.js";
import type { Registry } from "../src/tooling/capabilities/types.js";
import { repoRoot } from "./root.js";

function commit(subject: string, body = ""): CommitNote {
  return { subject, body };
}

test("types land in Added, Changed, Fixed, and Security", () => {
  const notes = changelogFromCommits([
    commit("feat(runtime): route reads to a replica"),
    commit("fix(ci): settle a cancelled gate"),
    commit("perf(adapters): skip a copy on the hot path"),
    commit("refactor(tooling): fold two helpers"),
    commit("security(runtime): refuse a cross-tenant token"),
    commit("docs(readme): fix a link"),
    commit("test(ci): cover the gate"),
    commit("chore(deps): bump the npm group"),
  ]);
  expect(notes).toContain("### ✨ Added");
  expect(notes).toContain("- Route reads to a replica.");
  expect(notes).toContain("### 🐛 Fixed");
  expect(notes).toContain("- Settle a cancelled gate.");
  expect(notes).toContain("### ♻️ Changed");
  expect(notes).toContain("- Skip a copy on the hot path.");
  expect(notes).toContain("- Fold two helpers.");
  expect(notes).toContain("### 🔒 Security");
  expect(notes).toContain("- Refuse a cross-tenant token.");
  expect(notes).not.toContain("fix a link");
  expect(notes).not.toContain("Cover the gate");
  expect(notes).not.toContain("npm group");
});

test("a bang or a BREAKING CHANGE line is only a breaking note", () => {
  const notes = changelogFromCommits([
    commit("feat(runtime)!: drop the old connect option"),
    commit("fix(runtime): keep the error kind", "BREAKING CHANGE: the code moved"),
  ]);
  expect(notes).toContain("### 💥 Breaking Changes");
  expect(notes).toContain("- Drop the old connect option.");
  expect(notes).toContain("- Keep the error kind.");
  expect(notes).not.toContain("### ✨ Added");
  expect(notes).not.toContain("### 🐛 Fixed");
});

test("a pull request number on the subject is not part of the note", () => {
  const notes = changelogFromCommits([commit("fix(runtime): close the pool (#433)")]);
  expect(notes).toContain("- Close the pool.");
  expect(notes).not.toContain("#433");
});

test("eight bullets in one group gain area headings", () => {
  const commits = Array.from({ length: 8 }, (_, index) =>
    commit(`feat(runtime): add path ${String(index)}`),
  );
  const notes = changelogFromCommits(commits);
  expect(notes).toContain("#### runtime");
  expect(notes).toContain("- Add path 0.");
  expect(notes).toContain("- Add path 7.");
});

test("the unreleased minor is the next minor, and a prerelease suffix is ignored", () => {
  expect(unreleasedMinor("0.10.6")).toBe("0.11");
  expect(unreleasedMinor("0.10.6-next.2")).toBe("0.11");
});

test("Added lines are registry keys whose page since is that minor", () => {
  const pages: AddedFeaturePage[] = [
    {
      path: "schema/comments.mdx",
      since: "0.11",
      feature: "comment.table",
      title: "Comments",
      summary: "A comment is stored and written as COMMENT ON.",
      keys: ["comment.table", "comment.column"],
    },
    {
      path: "queries/watch.mdx",
      since: "0.11",
      title: "Watch",
      summary: "A watch reads the table at start and after a wake.",
      keys: ["watch.feed"],
    },
    {
      path: "schema/indexes.mdx",
      since: "0.10",
      keys: ["index.partial"],
    },
    {
      path: "migrations/fleet.mdx",
      since: "0.11.0",
      feature: "migrate.fleet",
      keys: ["migrate.fleet"],
    },
  ];
  const extra: Registry = {
    "watch.feed": { support: "native", proof: "proof:watch.feed" },
    "migrate.fleet": { support: "native", proof: "proof:migrate.fleet" },
    "index.partial": { support: "native", proof: "proof:index.partial" },
  };
  const notes = addedFromFeatures(
    registryFeatureKeys([
      { "comment.table": extra["watch.feed"]!, "comment.column": extra["watch.feed"]! },
      extra,
    ]),
    pages,
    "0.11",
  );
  expect(notes).toContain("### ✨ Added");
  expect(notes).toContain("#### dialects");
  expect(notes).toContain("#### runtime");
  expect(notes).toContain("#### tooling");
  // One line for each page: the title, the page's sentence, then its keys.
  expect(notes).toContain(
    "- [Comments](https://okm.omqkhafi.dev/docs/schema/comments): A comment is stored and written as COMMENT ON. Features: `comment.table`, `comment.column`.",
  );
  expect(notes).toContain(
    "- [Watch](https://okm.omqkhafi.dev/docs/queries/watch): A watch reads the table at start and after a wake. Features: `watch.feed`.",
  );
  // A page with no title or summary falls back to its path and prints its keys.
  expect(notes).toContain(
    "- [migrations/fleet](https://okm.omqkhafi.dev/docs/migrations/fleet): Features: `migrate.fleet`.",
  );
  expect(notes.match(/schema\/comments\)/g)).toHaveLength(1);
  expect(notes).not.toContain("index.partial");
  expect(notes.indexOf("#### dialects")).toBeLessThan(notes.indexOf("#### runtime"));
  expect(notes.indexOf("#### runtime")).toBeLessThan(notes.indexOf("#### tooling"));
});

test("the live draft links a 0.11 registry key and skips a 0.10 page", async () => {
  // Pinned: the draft follows the unreleased minor, which moves once 0.11.0 is cut.
  const notes = await addedDraft(repoRoot(), "0.10.6");
  expect(notes).toContain("- [Comments](https://okm.omqkhafi.dev/docs/schema/comments): ");
  expect(notes).toContain("Features: `comment.table`, ");
  expect(notes).toContain("#### dialects");
  expect(notes).not.toContain("index.partial");
  // Every Added line is a page link with a sentence, never a bare registry key.
  for (const line of notes.split("\n").filter((row) => row.startsWith("- "))) {
    expect(line).toMatch(
      /^- \[[^\]`]+\]\(https:\/\/okm\.omqkhafi\.dev\/docs\/[^)]*\): .+ Features: .+\.$/,
    );
  }
});

test("insertUnreleasedNotes fills an empty Unreleased section", () => {
  const raw = "# Changelog\n\n## Unreleased\n\n## v0.1.0 — 2026-01-01\n\n- Old.\n";
  const out = insertUnreleasedNotes(raw, "### 🐛 Fixed\n\n- Close the pool.\n");
  expect(out).toContain("## Unreleased\n\n### 🐛 Fixed\n\n- Close the pool.\n\n## v0.1.0");
});
