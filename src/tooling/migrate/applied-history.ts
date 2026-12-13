/**
 * History gaps apply can see without a hash of the SQL.
 *
 * `okm_history` stores a class and a catalog hash, not the statement.
 * `decision:a-deleted-or-out-of-order-migration-is-refused-before-apply`.
 */

const NUMBERED = /^(\d+)_/;

/** A missing applied file, or a pending file that sorts too early. */
export type AppliedHistoryGap =
  | { readonly kind: "missing"; readonly id: string }
  | { readonly kind: "order"; readonly id: string; readonly applied: string };

/**
 * A numbered history id whose file is gone and that sorts before the last
 * file in this checkout, or a pending file that sorts before the last
 * applied file.
 *
 * An id that sorts after every file is the database being ahead of this
 * checkout (D197). Two files that share a number stay with OKM1548.
 * `provisioned@` and `baselined@` cover every file up through the mark.
 * `restamp-N` and `push-N` are not files.
 *
 * @param files - Migration ids in this checkout
 * @param historyIds - `migration_id` values in `okm_history`
 * @returns The gap, or `undefined` when apply can continue
 */
export function appliedHistoryGap(
  files: readonly string[],
  historyIds: readonly string[],
): AppliedHistoryGap | undefined {
  const known = new Set(files);
  let lastFile: string | undefined;
  for (const id of files) if (lastFile === undefined || id > lastFile) lastFile = id;
  for (const id of historyIds) {
    if (!NUMBERED.test(id) || known.has(id)) continue;
    if (lastFile !== undefined && id < lastFile) return { kind: "missing", id };
  }
  const applied = appliedFileIds(files, historyIds);
  let lastApplied: string | undefined;
  for (const id of applied) if (lastApplied === undefined || id > lastApplied) lastApplied = id;
  if (lastApplied === undefined) return undefined;
  const numbers = new Set(
    [...applied].map((id) => NUMBERED.exec(id)?.[1]).filter((item) => item !== undefined),
  );
  for (const id of [...files].sort()) {
    if (applied.has(id) || id >= lastApplied) continue;
    const number = NUMBERED.exec(id)?.[1];
    if (number !== undefined && numbers.has(number)) continue;
    return { kind: "order", id, applied: lastApplied };
  }
  return undefined;
}

/**
 * The status sentence for a gap. The code is in the text, as OKM1951 is.
 *
 * @param gap - Gap from {@link appliedHistoryGap}
 * @returns Text for a diverged status row
 */
export function appliedHistoryDetail(gap: AppliedHistoryGap): string {
  if (gap.kind === "missing") {
    return `migration ${gap.id} is in okm_history and its file is missing (OKM1954)`;
  }
  return `migration ${gap.id} sorts before ${gap.applied}, which is already applied (OKM1955)`;
}

/**
 * The apply sentence for a gap.
 *
 * @param gap - Gap from {@link appliedHistoryGap}
 * @returns OKM1954 or OKM1955 message
 */
export function appliedHistoryMessage(gap: AppliedHistoryGap): {
  readonly code: "OKM1954" | "OKM1955";
  readonly summary: string;
  readonly fix: string;
} {
  if (gap.kind === "missing") {
    return {
      code: "OKM1954",
      summary: `Migration ${gap.id} is in okm_history and its file is missing.`,
      fix: "Restore that file, or check out the release that applied it.",
    };
  }
  return {
    code: "OKM1955",
    summary: `Migration ${gap.id} sorts before ${gap.applied}, which is already applied.`,
    fix: "Rename the file so it sorts after the last applied migration.",
  };
}

function appliedFileIds(files: readonly string[], historyIds: readonly string[]): Set<string> {
  const known = new Set(files);
  const sorted = [...files].sort();
  const applied = new Set<string>();
  let covered = -1;
  for (const historyId of historyIds) {
    if (known.has(historyId)) {
      applied.add(historyId);
      continue;
    }
    const marked = markedFile(historyId);
    if (marked === undefined || !known.has(marked)) continue;
    const index = sorted.indexOf(marked);
    if (index > covered) covered = index;
  }
  for (let index = 0; index <= covered; index += 1) {
    const id = sorted[index];
    if (id !== undefined) applied.add(id);
  }
  return applied;
}

function markedFile(historyId: string): string | undefined {
  const prefix = historyId.startsWith("provisioned@")
    ? "provisioned@"
    : historyId.startsWith("baselined@")
      ? "baselined@"
      : undefined;
  if (prefix === undefined) return undefined;
  const id = historyId.slice(prefix.length);
  return id.length > 0 ? id : undefined;
}
