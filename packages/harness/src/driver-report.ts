/**
 * Reads the report `okm driver test` prints.
 */

/**
 * The failed cases of a report.
 *
 * @param report - Standard output of `okm driver test`
 * @returns One line per failed case: the id, then the first line of its error
 */
export function failedCases(report: string): string[] {
  const lines = report.split("\n");
  return lines.flatMap((line, index) => {
    const [id, , result] = line.split("\t");
    if (result !== "fail") return [];
    const next = (lines[index + 1] ?? "").trimEnd();
    const detail = next.startsWith("  ") ? next.trim() : "no failure text";
    return [`${id ?? "?"}: ${detail}`];
  });
}
