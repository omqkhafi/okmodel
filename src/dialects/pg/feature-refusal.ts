/**
 * The refusals of a feature that is a value the app imports (OKM1948, OKM1949,
 * and OKM1204).
 *
 * Before 0.12 `watch: true`, `watch: { ... }`, and `partition: { ... }` were
 * data the core read (OKM1948), and `t.composite` and `t.range` were builders on
 * `t` (OKM1949). They are values now: the app imports the function and calls
 * it. Validation changed the same way: a table validates when it holds a rule,
 * and the boundary is `validators(app)` (OKM1204). Each function here loads
 * only when the old form is found, so the text is not on the startup graph of
 * an app that follows the rules.
 */

import { OkmError } from "../../contracts/error.js";

/** What each feature option is imported as, and where from. */
const IMPORTS = {
  watch: 'import { watch } from "okmodel/pg/watch";',
  partition: 'import { partition } from "okmodel/pg/partition";',
} as const;

const VALIDATORS =
  'import { validators } from "okmodel/validate"; export const api = validators(app);';

/** What each removed validation form is now, in the words the error uses. */
const REMOVED: Readonly<Record<string, string>> = {
  validation:
    '`validation` is no longer an option, and neither is `style`. A table validates its writes when a field or the table `validate` option holds a rule: `title: t.varchar(200).validate([v.trim(), v.min(1, "title_required")])` or `validate: [v.rule(...)]`, with `v` from "okmodel/validate". `validate: [v.derived()]` turns on the checks the column types imply and nothing else.',
  validate:
    'the table option `validate` is a list of row rules now, such as `validate: [v.rule((row) => ..., "path", "key")]`. Per-field rules go on the field: `t.text().validate([...])`. The `{ field: [...], $row: [...] }` form is gone.',
  rule: '`.validate()` takes rules from `v` in "okmodel/validate". Wrap a Standard Schema (Zod, Valibot, ArkType) with `v.standard(schema)`.',
  input: `\`app.input\` is gone. ${VALIDATORS} Then \`api.<table>.insert\` and \`api.<table>.update\` are what \`app.input.<table>\` had.`,
  output: `\`app.output\` is gone. ${VALIDATORS} Then \`api.<table>.row\` is what \`app.output.<table>\` had.`,
  handle:
    '`insert.check`, `insert.validate`, `insert.pick`, `insert.omit`, `insert.jsonSchema`, `update.validate`, and the Standard Schema members on the table handle are gone. Use `api.<table>.insert.check(body)` and the rest from `validators(app)` in "okmodel/validate". A write validates itself when the table has rules; `{ validate: false }` skips one call.',
};

/**
 * Throws OKM1948 for a feature option written as plain data, or OKM1204 for a
 * validation form that was removed.
 *
 * The message names what to write instead. For a feature it shows the old value
 * in the same shape the app wrote it.
 *
 * @param table - Table name, or the place the old form was found
 * @param option - `watch`, `partition`, `validation`, `validate`, `rule`, `input`, `output`, or `handle`
 * @param value - The option as the caller wrote it
 */
export function refuseFeatureOption(table: string, option: string, value: unknown): never {
  const removed = REMOVED[option];
  if (removed !== undefined) {
    throw new OkmError("OKM1204", `${table}: ${removed}`, {
      fix: {
        summary:
          "Declare rules on the field or in the table `validate` option, and import `validators` from okmodel/validate for the request boundary.",
      },
    });
  }
  const feature = option === "watch" || option === "partition" ? option : undefined;
  if (feature !== undefined) {
    const call = `${feature}(${feature === "partition" ? "{ ... }" : ""})`;
    const passed = describePassed(feature, call, value);
    if (passed !== undefined) {
      throw new OkmError(
        "OKM1948",
        `Table ${table}: \`${feature}\` was passed ${passed.said}; import \`${feature}\` from "okmodel/pg/${feature}" and write \`${feature}: ${call}\`.`,
        { fix: { summary: passed.fix } },
      );
    }
  }
  const written =
    value === true
      ? "true"
      : typeof value === "object" && value !== null
        ? "{ ... }"
        : String(value);
  const args = typeof value === "object" && value !== null ? "{ ... }" : "";
  throw new OkmError(
    "OKM1948",
    `Table ${table}: \`${option}: ${written}\` is no longer an option; import \`${option}\` from "okmodel/pg/${option}" and write \`${option}: ${option}(${args})\`.`,
    {
      fix: {
        summary:
          feature !== undefined
            ? `Add ${IMPORTS[feature]} and call it. The argument is what the option was.`
            : `${option} is not a feature option.`,
      },
    },
  );
}

/**
 * What a feature option holds when it is not the data the old form wrote.
 *
 * @param option - `watch` or `partition`
 * @param call - The call that makes the value, as the message writes it
 * @param value - The option as the caller wrote it
 * @returns What was passed and the one-line fix, or `undefined` for the old data forms
 */
function describePassed(
  option: "watch" | "partition",
  call: string,
  value: unknown,
): { readonly said: string; readonly fix: string } | undefined {
  if (typeof value === "function") {
    return {
      said: "a function that was not called",
      fix: `Call it: \`${option}: ${call}\`.`,
    };
  }
  if (value === null) {
    return {
      said: "null",
      fix: `Write \`${option}: ${call}\`, or leave the option out.`,
    };
  }
  if (Array.isArray(value)) return { said: "an array", fix: `Write \`${option}: ${call}\`.` };
  const made = (value as { readonly "~feature"?: unknown } | undefined)?.["~feature"];
  if (typeof value !== "object" || typeof made !== "string") return undefined;
  if (made === option) {
    return {
      said: `an object marked \`${option}\` that \`${option}()\` did not make`,
      fix: `Use what \`${call}\` returns for \`${option}\`, not an object written by hand.`,
    };
  }
  return {
    said: `a ${made}() value`,
    fix: `\`${option}\` takes \`${call}\`; a ${made}() value belongs on the \`${made}\` option.`,
  };
}

/** What each builder that left `t` is imported as, and where from. */
const MOVED = {
  composite: { call: "composite", from: "okmodel/pg/composite" },
  range: { call: "rangeType", from: "okmodel/pg/range" },
} as const;

/**
 * Throws OKM1949.
 *
 * `t.composite(...)` and `t.range(...)` are `composite(...)` and `rangeType(...)`
 * from their own modules. The arguments are the same.
 *
 * @param builder - The builder the caller reached on `t`
 */
export function refuseMovedBuilder(builder: keyof typeof MOVED): never {
  const { call, from } = MOVED[builder];
  throw new OkmError(
    "OKM1949",
    `\`t.${builder}(...)\` is no longer a builder; import \`${call}\` from "${from}" and write \`${call}(...)\` with the same arguments.`,
    {
      fix: {
        summary: `Add import { ${call} } from "${from}"; and replace t.${builder}( with ${call}(. The arguments are what t.${builder} took.`,
      },
    },
  );
}
