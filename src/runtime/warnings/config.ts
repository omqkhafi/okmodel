/**
 * Validates warning configuration.
 *
 * Project config accepts `levels` and `ignore`. The slot also accepts
 * `onWarning` and `env`. An ignore without a reason is refused.
 */

import { closedKeys, invalidOption, refuseValue } from "../../contracts/option.js";
import { isWarningRecord, type WarningIgnore, type WarningLevel } from "./catalog.js";
import type { WarningNotice } from "./report.js";

const LEVELS: readonly WarningLevel[] = ["off", "hint", "warn", "error"];
const RULE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Options for {@link warnings}. */
export type WarningOptions = {
  /** Per-rule level. The key is the rule id, not the code. */
  readonly levels?: Readonly<Record<string, WarningLevel>>;
  /** Rules to skip. Each entry needs a reason. */
  readonly ignore?: readonly WarningIgnore[];
  /** Replaces the console. One notice per rule and call site. */
  readonly onWarning?: (notice: WarningNotice) => void;
  /** Overrides `NODE_ENV` for the development and production defaults. */
  readonly env?: "development" | "production";
};

/** Parsed slot options. */
export type ParsedWarnings = {
  readonly levels: Readonly<Record<string, WarningLevel>> | undefined;
  readonly ignore: readonly WarningIgnore[];
  readonly onWarning: ((notice: WarningNotice) => void) | undefined;
  readonly env: "development" | "production" | undefined;
};

/**
 * Validates `defineConfig({ warnings })`.
 *
 * @param value - The `warnings` field, or `undefined`
 */
export function assertProjectWarnings(value: unknown): void {
  if (value === undefined) return;
  const where = "defineConfig({ warnings })";
  if (!isWarningRecord(value)) {
    refuseValue(where, "its value", value, "Pass an object: warnings: { levels, ignore }.");
  }
  closedKeys(where, value, ["levels", "ignore"]);
  readLevels(value.levels, where);
  readIgnoreList(value.ignore, where);
}

/**
 * Validates and copies `warnings()` options.
 *
 * @param value - Caller options
 * @returns The parsed options
 */
export function parseWarningOptions(value: WarningOptions | undefined): ParsedWarnings {
  if (value === undefined)
    return { levels: undefined, ignore: [], onWarning: undefined, env: undefined };
  const where = "warnings()";
  if (!isWarningRecord(value)) {
    refuseValue(
      where,
      "its argument",
      value,
      "Pass an options object: warnings({ levels, ignore }).",
    );
  }
  closedKeys(where, value, ["levels", "ignore", "onWarning", "env"]);
  return {
    levels: readLevels(value.levels, where),
    ignore: readIgnoreList(value.ignore, where),
    onWarning: readHandler(value.onWarning, where),
    env: readEnv(value.env, where),
  };
}

/**
 * Reads a call-site ignore. One object or a list. A missing reason throws.
 *
 * @param value - The `ignore` option
 * @returns The ignores. Empty when the option is absent
 */
export function readCallIgnore(value: unknown): readonly WarningIgnore[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => readIgnore(item, false, "find({ ignore })"));
}

function readIgnoreList(value: unknown, where: string): readonly WarningIgnore[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    refuseValue(where, "the option `ignore`", value, "Pass a list: ignore: [{ rule, reason }].");
  }
  return value.map((item) => readIgnore(item, true, where));
}

function readIgnore(value: unknown, allowTarget: boolean, where: string): WarningIgnore {
  if (!isWarningRecord(value)) {
    refuseValue(
      where,
      "an entry of `ignore`",
      value,
      'Pass { rule: "unordered-limit", reason: "one row" }.',
    );
  }
  closedKeys(where, value, allowTarget ? ["rule", "reason", "target"] : ["rule", "reason"]);
  if (typeof value.rule !== "string" || !RULE_ID.test(value.rule)) {
    refuseValue(
      where,
      "the option `rule`",
      value.rule,
      'Pass a rule id such as "unordered-limit".',
    );
  }
  if (typeof value.reason !== "string" || value.reason.trim() === "") {
    refuseValue(
      where,
      "the option `reason`",
      value.reason,
      'Say why the rule is off here, such as reason: "one row".',
    );
  }
  if (value.target === undefined) return { rule: value.rule, reason: value.reason.trim() };
  if (typeof value.target !== "string" || value.target.trim() === "") {
    refuseValue(
      where,
      "the option `target`",
      value.target,
      'Pass a table or table.column name, such as "orders" or "orders.status".',
    );
  }
  return { rule: value.rule, reason: value.reason.trim(), target: value.target.trim() };
}

function readLevels(
  value: unknown,
  where: string,
): Readonly<Record<string, WarningLevel>> | undefined {
  if (value === undefined) return undefined;
  if (!isWarningRecord(value)) {
    refuseValue(
      where,
      "the option `levels`",
      value,
      'Pass an object: levels: { "unordered-limit": "off" }.',
    );
  }
  const levels: Record<string, WarningLevel> = {};
  for (const [rule, level] of Object.entries(value)) {
    if (!RULE_ID.test(rule)) {
      invalidOption(
        `${where} does not accept \`${rule}\` as a rule id in the option \`levels\`.`,
        'Write the rule id in kebab case, such as "unordered-limit".',
      );
    }
    if (typeof level !== "string" || !isLevel(level)) {
      refuseValue(where, `the level of \`${rule}\``, level, "Pass off, hint, warn, or error.");
    }
    levels[rule] = level;
  }
  return levels;
}

function readHandler(value: unknown, where: string): ((notice: WarningNotice) => void) | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "function") {
    refuseValue(
      where,
      "the option `onWarning`",
      value,
      "Pass a function: (notice) => log(notice).",
    );
  }
  return value as (notice: WarningNotice) => void;
}

function readEnv(value: unknown, where: string): "development" | "production" | undefined {
  if (value === undefined) return undefined;
  if (value === "development" || value === "production") return value;
  return refuseValue(where, "the option `env`", value, 'Pass "development" or "production".');
}

function isLevel(value: string): value is WarningLevel {
  return (LEVELS as readonly string[]).includes(value);
}
