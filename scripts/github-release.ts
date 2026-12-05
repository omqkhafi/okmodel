/**
 * What the GitHub Release for one version says and how `gh` creates it.
 *
 * A stable release carries the body of its `## v` changelog section. A
 * prerelease carries one line. `gh release create` creates the tag at the
 * release commit, so nothing pushes a tag. The promote job runs it after
 * `latest` reads the released version. It does not close a milestone.
 */

/**
 * The body of `## v<version>` in a changelog, without the heading.
 *
 * @param changelog - Full `changelog.md` text
 * @param version - Package version, such as `0.1.1`
 * @returns The section body, ending in a newline
 */
export function changelogReleaseNotes(changelog: string, version: string): string {
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  const heading = new RegExp(`^## v${escapeRegExp(version)}(?:\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) throw new Error(`changelog.md has no ## v${version} section`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  const body = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  if (body.length === 0) throw new Error(`changelog.md ## v${version} section is empty`);
  return `${body}\n`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The one-line note of a prerelease. A prerelease has no changelog section.
 *
 * @param version - Prerelease version, such as `0.12.0-next.1`
 * @returns The note
 */
export function prereleaseNote(version: string): string {
  return `Prerelease ${version}, published on the npm next tag. latest is unchanged.`;
}

/**
 * Arguments for `gh release create` of one version at the release commit.
 *
 * `--target` makes GitHub create the tag at that commit. A prerelease passes
 * `--prerelease` and a one-line note. A stable release reads its notes from
 * a file.
 *
 * @param input - Version, release commit, and the notes file of a stable release
 * @returns The argv, including `gh`
 */
export function githubReleaseArgs(input: {
  readonly version: string;
  readonly sha: string;
  readonly prerelease: boolean;
  readonly notesPath: string;
}): readonly string[] {
  const tag = `v${input.version}`;
  const base = ["gh", "release", "create", tag, "--title", tag, "--target", input.sha];
  if (input.prerelease) {
    return [...base, "--prerelease", "--notes", prereleaseNote(input.version)];
  }
  return [...base, "--notes-file", input.notesPath];
}
