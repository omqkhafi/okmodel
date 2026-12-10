/**
 * OKID as a client generator.
 *
 * Calling {@link okid} does not mint an id. It returns a function that mints
 * one id per call, so `.default(okid({ prefix }))` fills each inserted row.
 * The vendored {@link mintOkid} is what that function calls.
 */

import {
  clientGenerator,
  type ClientGenerator,
  type GeneratorOptions,
} from "../../contracts/generator.js";
import { closedKeys, invalidOption, refuseValue } from "../../contracts/option.js";
import { okid as mintOkid, type OkidOptions } from "./okid.js";
import { OKID_MAX_LENGTH, OKID_MIN_LENGTH, OKID_SORTABLE_MIN_LENGTH } from "./okid-shared.js";

const OKID_KEYS = [
  "length",
  "prefix",
  "sortable",
  "lowercase",
  "uppercase",
  "numbers",
  "symbols",
  "lookAlikes",
];
const OKID_FLAGS = ["sortable", "lowercase", "uppercase", "numbers", "symbols", "lookAlikes"];

export type { OkidOptions } from "./okid.js";

/**
 * Binds OKID options into a client generator.
 *
 * `okid()` and `okid(length)` use the default alphabet. `okid({ prefix,
 * sortable, length })` keeps those options for every row. Sortable ids embed
 * the creation time. An OKID column is `text` with collation `C`.
 *
 * @param options - Body length, or prefix, sortable, and alphabet toggles
 * @returns A generator. Call it to mint one id
 */
export function okid(options?: number | OkidOptions): ClientGenerator<string> {
  checkOkid(options);
  const stored = optionsRecord(options);
  return clientGenerator(() => mint(options), "okid", stored);
}

/**
 * Refuses a length, a flag, or a key `okid` does not take, at the call.
 *
 * The vendored minter still checks the same bounds. A `RangeError` from it becomes OKM1120.
 *
 * @param options - What the caller passed
 */
function checkOkid(options: number | OkidOptions | undefined): void {
  if (options === undefined) return;
  if (typeof options === "number") {
    checkLength(options, OKID_MIN_LENGTH);
    return;
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    refuseValue(
      "okid()",
      "its options",
      options,
      "Pass a length, or { length, prefix, sortable }.",
    );
  }
  closedKeys("okid()", options, OKID_KEYS);
  const record = options as Record<string, unknown>;
  for (const key of OKID_FLAGS) {
    if (record[key] !== undefined && typeof record[key] !== "boolean") {
      refuseValue("okid()", `the option \`${key}\``, record[key], "Pass true or false.");
    }
  }
  if (record.prefix !== undefined && typeof record.prefix !== "string") {
    refuseValue(
      "okid()",
      "the option `prefix`",
      record.prefix,
      "Pass a prefix made of OKID alphabet characters.",
    );
  }
  if (record.length !== undefined) {
    checkLength(
      record.length,
      record.sortable === true ? OKID_SORTABLE_MIN_LENGTH : OKID_MIN_LENGTH,
    );
  }
}

/** OKM1120 unless `length` is an integer in range. */
function checkLength(length: unknown, min: number): void {
  if (
    typeof length !== "number" ||
    !Number.isInteger(length) ||
    length < min ||
    length > OKID_MAX_LENGTH
  ) {
    refuseValue(
      "okid()",
      "the option `length`",
      length,
      `Pass an integer from ${String(min)} to ${String(OKID_MAX_LENGTH)}.`,
    );
  }
}

/** Mints one id. A vendored `RangeError` is OKM1120, at the call that asked for the id. */
function mint(options: number | OkidOptions | undefined): string {
  try {
    return options === undefined ? mintOkid() : mintOkid(options);
  } catch (error) {
    if (error instanceof RangeError) {
      invalidOption(
        error.message,
        "Pass a length in range and a prefix made of OKID alphabet characters.",
      );
    }
    throw error;
  }
}

function optionsRecord(options: number | OkidOptions | undefined): GeneratorOptions | undefined {
  if (options === undefined) return undefined;
  if (typeof options === "number") return { length: options };
  const stored: Record<string, string | number | boolean> = {};
  if (options.length !== undefined) stored.length = options.length;
  if (options.prefix !== undefined) stored.prefix = options.prefix;
  if (options.sortable !== undefined) stored.sortable = options.sortable;
  if (options.lowercase !== undefined) stored.lowercase = options.lowercase;
  if (options.uppercase !== undefined) stored.uppercase = options.uppercase;
  if (options.numbers !== undefined) stored.numbers = options.numbers;
  if (options.symbols !== undefined) stored.symbols = options.symbols;
  if (options.lookAlikes !== undefined) stored.lookAlikes = options.lookAlikes;
  return stored;
}
