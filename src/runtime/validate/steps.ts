/**
 * The rules of one list that apply to one operation.
 *
 * A field's rules and the `$row` rules are lists with phase markers
 * (`v.onInsert()`, `v.onUpdate()`) and wrapped rules. The engine runs the
 * result and the JSON Schema writer reads it, so the two cannot disagree
 * about which rule applies.
 */

type Op = "insert" | "update";

/** A rule object from `v`, as the engine reads it. */
export type Rule = {
  readonly k: string;
  readonly key?: string;
  readonly n?: number;
  readonly path?: string;
  readonly fn?: (value: unknown) => boolean;
  readonly op?: Op;
  readonly rule?: unknown;
};

/** A Standard Schema used as a rule. */
export type StandardRule = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor?: string;
    readonly validate: (value: unknown) => StandardOutcome | Promise<StandardOutcome>;
    readonly jsonSchema?: {
      readonly input: (options: { readonly target: string }) => Record<string, unknown>;
      readonly output: (options: { readonly target: string }) => Record<string, unknown>;
    };
  };
};

/** What a Standard Schema `validate` returns. */
export type StandardOutcome =
  | { readonly value: unknown; readonly issues?: undefined }
  | {
      readonly issues: readonly {
        readonly message: string;
        readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
      }[];
    };

/** One rule that applies. */
export type Step = Rule | StandardRule;

/**
 * Reads a value as a Standard Schema.
 *
 * @param value - A rule or a Standard Schema
 * @returns Whether it has a version 1 `~standard` with a `validate` function
 */
export function isStandard(value: unknown): value is StandardRule {
  if (typeof value !== "object" || value === null || !("~standard" in value)) return false;
  const standard = (
    value as { readonly "~standard": { readonly version?: unknown; readonly validate?: unknown } }
  )["~standard"];
  return (
    typeof standard === "object" &&
    standard !== null &&
    standard.version === 1 &&
    typeof standard.validate === "function"
  );
}

function isRule(value: unknown): value is Rule {
  return (
    typeof value === "object" &&
    value !== null &&
    "k" in value &&
    typeof (value as { readonly k: unknown }).k === "string"
  );
}

/**
 * Whether a step changes the value and never reports an issue.
 *
 * @param step - A rule
 * @returns `true` for `trim` and `lowercase`
 */
export function isTransform(step: Step): step is Rule & { readonly k: "trim" | "lower" } {
  return !isStandard(step) && (step.k === "trim" || step.k === "lower");
}

/**
 * The steps of a list that run for one operation, in order.
 *
 * A phase marker limits the rules after it. `v.onInsert(rule)` limits that
 * rule only. A Standard Schema in the list runs on both operations unless
 * it is wrapped. An object that is not a rule is skipped.
 *
 * @param rules - A field's rules, or the `$row` rules
 * @param op - Insert or update
 * @returns The steps that apply
 */
export function stepsOf(rules: readonly unknown[] | undefined, op: Op): readonly Step[] {
  const steps: Step[] = [];
  if (rules === undefined) return steps;
  let phase: Op | undefined;
  for (const item of rules) {
    if (isStandard(item)) {
      steps.push(item);
      continue;
    }
    if (!isRule(item)) continue;
    if (item.k === "phase" && (item.op === "insert" || item.op === "update")) {
      phase = item.op;
      continue;
    }
    if (item.k === "when" && (item.op === "insert" || item.op === "update")) {
      const inner = item.rule;
      if ((isStandard(inner) || isRule(inner)) && item.op === op) steps.push(inner);
      continue;
    }
    if (phase === undefined || phase === op) steps.push(item);
  }
  return steps;
}
