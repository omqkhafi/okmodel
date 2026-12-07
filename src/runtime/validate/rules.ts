/**
 * Rule objects `v` returns.
 *
 * The engine interprets `k`. Each rule carries the engine, so a table that
 * holds one validates its writes and the core never imports this module.
 */

import type { ValidateFeature } from "../../contracts/feature.js";
import { CARRY } from "./carry.js";
import type { StandardRule } from "./steps.js";

/** What every rule carries: the marker the core reads and the engine it calls. */
type Carried = ValidateFeature;

/** Trims a string. Other values are left as they are. */
type TrimRule = Carried & { readonly k: "trim" };

/** Lowercases a string. Other values are left as they are. */
type LowerRule = Carried & { readonly k: "lower" };

/** Rejects a string that is not an email. `key` is the issue message. */
type EmailRule = Carried & { readonly k: "email"; readonly key: string };

/** Minimum string length or number. `key` is the issue message. */
type MinRule = Carried & { readonly k: "min"; readonly n: number; readonly key: string };

/** A caller predicate. `false` records `key` at `path`. */
type PredicateRule = Carried & {
  readonly k: "rule";
  readonly fn: (value: unknown) => boolean;
  readonly path: string;
  readonly key: string;
};

/** Runs the inner rule only on insert or only on update. */
type WhenRule = Carried & {
  readonly k: "when";
  readonly op: "insert" | "update";
  readonly rule: unknown;
};

/** Following rules in the same list run only on this operation, until the next phase. */
type PhaseRule = Carried & { readonly k: "phase"; readonly op: "insert" | "update" };

/** Turns on the checks the column types imply and adds no rule of its own. */
type DerivedRule = Carried & { readonly k: "derived" };

/** A Standard Schema (Zod, Valibot, ArkType) used as a rule. */
export type StandardSchemaRule = Carried & {
  readonly "~standard": StandardRule["~standard"];
};

/** One object `v` can return. */
export type Rule =
  | DerivedRule
  | StandardSchemaRule
  | TrimRule
  | LowerRule
  | EmailRule
  | MinRule
  | PredicateRule
  | WhenRule
  | PhaseRule;

/**
 * Validation rules.
 *
 * Transforms (`trim`, `lowercase`) run before checks. `onInsert()` and
 * `onUpdate()` with no argument scope the rules that follow them in the same
 * list. Passed a rule, they scope that rule only.
 */
export const v = {
  /**
   * Removes leading and trailing whitespace from a string.
   *
   * @returns A transform rule
   */
  trim(): TrimRule {
    return { ...CARRY, k: "trim" };
  },
  /**
   * Lowercases a string.
   *
   * @returns A transform rule
   */
  lowercase(): LowerRule {
    return { ...CARRY, k: "lower" };
  },
  /**
   * Requires an email address.
   *
   * @param key - Issue message key
   * @returns A check rule
   */
  email(key: string): EmailRule {
    return { ...CARRY, k: "email", key };
  },
  /**
   * Requires a string at least `n` characters long, or a number at least `n`.
   *
   * @param n - Minimum length or value
   * @param key - Issue message key
   * @returns A check rule
   */
  min(n: number, key: string): MinRule {
    return { ...CARRY, k: "min", n, key };
  },
  /**
   * Records `key` at `path` when `fn` returns false.
   *
   * On a field, `fn` receives the field value. In `$row`, it receives the row
   * after field transforms.
   *
   * @param fn - Predicate. `true` accepts the value
   * @param path - Issue path segment
   * @param key - Issue message key
   * @returns A check rule
   */
  rule<T>(fn: (value: T) => boolean, path: string, key: string): PredicateRule {
    return { ...CARRY, k: "rule", fn: fn as (value: unknown) => boolean, path, key };
  },
  /**
   * Wraps a Standard Schema (Zod, Valibot, ArkType) as a rule.
   *
   * It runs after the rules before it, on the value they left. An issue it
   * reports keeps its own message.
   *
   * @param schema - Any Standard Schema V1 value
   * @returns A check rule
   */
  standard(schema: Pick<StandardRule, "~standard">): StandardSchemaRule {
    return { ...CARRY, "~standard": schema["~standard"] };
  },
  /**
   * Declares that the table validates and adds no rule.
   *
   * A table validates its writes when a rule is declared. This is the rule for
   * a table that wants only what its column types imply: a length, a picklist,
   * an integer range, a uuid, a required field.
   *
   * @returns A rule that checks nothing itself
   */
  derived(): DerivedRule {
    return { ...CARRY, k: "derived" };
  },
  /**
   * Limits a rule, or the rules that follow, to insert.
   *
   * @param rule - One rule. Omitted, the rules after this marker are limited
   * @returns A phase marker or a wrapped rule
   */
  onInsert(rule?: unknown): PhaseRule | WhenRule {
    return rule === undefined
      ? { ...CARRY, k: "phase", op: "insert" }
      : { ...CARRY, k: "when", op: "insert", rule };
  },
  /**
   * Limits a rule, or the rules that follow, to update.
   *
   * @param rule - One rule. Omitted, the rules after this marker are limited
   * @returns A phase marker or a wrapped rule
   */
  onUpdate(rule?: unknown): PhaseRule | WhenRule {
    return rule === undefined
      ? { ...CARRY, k: "phase", op: "update" }
      : { ...CARRY, k: "when", op: "update", rule };
  },
};
