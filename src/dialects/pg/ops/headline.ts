/**
 * Highlighted snippet for a full-text match.
 *
 * The SQL is `ts_headline` of the same configuration and the same query
 * function `matches` stored. The document text is not escaped.
 *
 * decision:search-distance-score-and-headline
 */

import { OkmError } from "../../../contracts/error.js";
import { closedKeys, invalidOption, refuseValue } from "../../../contracts/option.js";
import {
  isOperator,
  operatorName,
  operatorValue,
  tag,
  type Headline,
  type HeadlineOptions,
  type MatchValue,
} from "../operators.js";

export type { HeadlineOptions } from "../operators.js";

const OPTION_KEYS = ["startSel", "stopSel", "maxWords", "minWords", "maxFragments"] as const;

/**
 * A highlighted snippet of `column` for `query`.
 *
 * Pass it as a `select` value. `query` is a `matches()` value, so the
 * configuration and the tsquery are the ones that filter uses. Options are
 * `startSel`, `stopSel`, `maxWords`, `minWords`, and `maxFragments`. The
 * options string is a bound parameter. `ts_headline` does not escape the
 * document, so the snippet is not safe HTML.
 *
 * @param column - Field name of the document. A text column
 * @param query - The `matches()` value whose configuration and tsquery are reused
 * @param options - Headline bounds and the strings wrapped around a match
 * @returns A tagged select value
 */
export function headline(column: string, query: unknown, options?: HeadlineOptions): Headline {
  if (!isOperator(query) || operatorName(query) !== "matches") {
    throw new OkmError("OKM1121", "headline takes a column name and matches().", {
      fix: { summary: 'Pass matches(): headline("body", matches("fast orm")).' },
    });
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(column)) {
    throw new OkmError("OKM1121", "headline column must be one field name.", {
      fix: { summary: "Pass the field name, such as body." },
    });
  }
  const match = operatorValue(query);
  if (!isMatch(match)) {
    throw new OkmError("OKM1121", "headline takes a column name and matches().", {
      fix: { summary: 'Pass matches(): headline("body", matches("fast orm")).' },
    });
  }
  return tag("headline", {
    column,
    match,
    ...(options === undefined ? {} : { options: checkedOptions(options) }),
  });
}

/**
 * Keeps the closed option set and the integers the server will accept.
 *
 * @param options - Caller options
 * @returns The same fields, with no unknown key
 */
function checkedOptions(options: unknown): HeadlineOptions {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return refuseValue(
      "headline()",
      "its options",
      options,
      "Pass an object of startSel, stopSel, maxWords, minWords, or maxFragments, or leave the options out.",
    );
  }
  const record = options as Record<string, unknown> & HeadlineOptions;
  closedKeys("headline()", record, OPTION_KEYS);
  const startSel = optionalText(record.startSel, "startSel");
  const stopSel = optionalText(record.stopSel, "stopSel");
  const maxWords = optionalInt(record.maxWords, "maxWords", 1);
  const minWords = optionalInt(record.minWords, "minWords", 1);
  const maxFragments = optionalInt(record.maxFragments, "maxFragments", 0);
  const min = minWords ?? 15;
  const max = maxWords ?? 35;
  if (min >= max) {
    return invalidOption(
      "headline() needs minWords less than maxWords.",
      "minWords defaults to 15 and maxWords to 35. A maxWords of 15 or less needs a smaller minWords.",
    );
  }
  return {
    ...(startSel === undefined ? {} : { startSel }),
    ...(stopSel === undefined ? {} : { stopSel }),
    ...(maxWords === undefined ? {} : { maxWords }),
    ...(minWords === undefined ? {} : { minWords }),
    ...(maxFragments === undefined ? {} : { maxFragments }),
  };
}

/**
 * Reads a selector string.
 *
 * @param value - The option, or `undefined` when it was omitted
 * @param name - Option name, for the error
 * @returns The string, or `undefined` when it was omitted
 */
function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 32_767) {
    return refuseValue(
      "headline()",
      `the option \`${name}\``,
      value,
      `Pass ${name}: "${name === "startSel" ? "<b>" : "</b>"}", a string of at most 32767 characters, or leave ${name} out.`,
    );
  }
  return value;
}

/**
 * Reads an integer option.
 *
 * @param value - The option, or `undefined` when it was omitted
 * @param name - Option name, for the error
 * @param min - Smallest accepted integer
 * @returns The integer, or `undefined` when it was omitted
 */
function optionalInt(value: unknown, name: string, min: number): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > 2_147_483_647
  ) {
    return refuseValue(
      "headline()",
      `the option \`${name}\``,
      value,
      `Pass ${name}: ${String(Math.max(min, 1) + 9)}, a whole number from ${String(min)} up, or leave ${name} out.`,
    );
  }
  return value;
}

/**
 * Reports whether `value` is the operand `matches` stores.
 *
 * @param value - Operand read off the operator
 * @returns `true` when query, match, and language have the stored shape
 */
function isMatch(value: unknown): value is MatchValue {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.query === "string" && typeof record.match === "string";
}
