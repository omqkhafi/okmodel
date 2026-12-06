/**
 * The refusal of a feature option written as plain data (OKM1948).
 *
 * Before 0.12 `watch: true`, `watch: { ... }`, and `partition: { ... }` were
 * data the core read. They are values now: the app imports the function and
 * calls it. `table()` loads this module only when it finds the old form, so the
 * text is not on the startup graph of an app that follows the rule.
 */

import { OkmError } from "../../contracts/error.js";

/** What each feature option is imported as, and where from. */
const IMPORTS = {
  watch: 'import { watch } from "okmodel/pg/watch";',
  partition: 'import { partition } from "okmodel/pg/partition";',
} as const;

/**
 * Throws OKM1948.
 *
 * The message names the import to add and the call to write, and shows the old
 * value in the same shape the app wrote it.
 *
 * @param table - Table name
 * @param option - `watch` or `partition`
 * @param value - The option as the caller wrote it
 */
export function refuseFeatureOption(table: string, option: string, value: unknown): never {
  const known = option === "watch" || option === "partition";
  const written =
    value === true
      ? "true"
      : typeof value === "object" && value !== null
        ? "{ ... }"
        : String(value);
  const args =
    value === true || value === undefined ? "" : typeof value === "object" ? "{ ... }" : "";
  throw new OkmError(
    "OKM1948",
    `Table ${table}: \`${option}: ${written}\` is no longer an option; import \`${option}\` from "okmodel/pg/${option}" and write \`${option}: ${option}(${args})\`.`,
    {
      fix: {
        summary: known
          ? `Add ${IMPORTS[option]} and call it. The argument is what the option was.`
          : `${option} is not a feature option.`,
      },
    },
  );
}
