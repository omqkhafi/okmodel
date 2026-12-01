/**
 * `okm generate` acknowledges every step that `okm migrate apply` would refuse.
 *
 * A step that triggers a lint error carries a `-- okm-allow CODE: reason`
 * line, so the file holds the acknowledgement a reviewer reads. The reason
 * comes from a question on a terminal, or from `--allow CODE=reason` when
 * there is none. A step with no acknowledgement writes nothing.
 */

import { OkmError } from "../../contracts/error.js";
import type { Finding } from "./lint.js";
import { STEP_RULES } from "./lint-rules.js";
import type { MigrationPlan, PlanStep } from "./plan.js";

/** Written when the person answers yes and leaves the reason empty. */
export const DEFAULT_ALLOW_REASON = "confirmed at okm generate";

/** One planned step that needs an acknowledgement, as the question lists it. */
export type PlannedAllow = {
  /** One-based step number. */
  readonly step: number;
  readonly code: string;
  readonly sql: string;
  /** What the rule says the step does to data, locks, or readers. */
  readonly effect: string;
  /** What this step does, as the lint finding words it. */
  readonly reason: string;
  /** The safe form the lint finding names. */
  readonly fix: string;
  /** Lock the step takes. */
  readonly lock: string;
  /**
   * Count sentence, including the trailing space.
   *
   * Absent when the target was not read. The question stays `Allow it? [y/N]`.
   */
  readonly holds?: string;
};

/** One acknowledgement to write: a step, a code, and the reason. */
export type Acknowledgement = {
  readonly step: number;
  readonly code: string;
  readonly reason: string;
};

/**
 * Asks whether the planned steps are intended.
 *
 * @returns The reason to write, or `undefined` when the person declined
 */
export type ConfirmAllows = (items: readonly PlannedAllow[]) => Promise<string | undefined>;

const RULE_BY_CODE: ReadonlyMap<string, (typeof STEP_RULES)[number]> = new Map(
  STEP_RULES.map((rule) => [rule.code, rule]),
);

/**
 * The error findings of a plan that an override can silence, one per step and code.
 *
 * @param plan - Planned steps
 * @param findings - Lint findings for that plan
 * @returns Steps in step order
 */
export function plannedAllows(plan: MigrationPlan, findings: readonly Finding[]): PlannedAllow[] {
  const items: PlannedAllow[] = [];
  for (const finding of findings) {
    const rule = RULE_BY_CODE.get(finding.code);
    if (finding.severity !== "error" || rule === undefined) continue;
    const step = Number(/^step (\d+)/.exec(finding.place)?.[1]);
    const planned = plan.steps[step - 1];
    if (planned === undefined) continue;
    if (items.some((item) => item.step === step && item.code === finding.code)) continue;
    items.push({
      step,
      code: finding.code,
      sql: planned.sql,
      effect: rule.doc,
      reason: finding.reason,
      fix: finding.fix,
      lock: planned.lock,
    });
  }
  return items;
}

/**
 * The plan with `-- okm-allow` on each acknowledged step.
 *
 * @param plan - Planned steps
 * @param given - Acknowledgements to write
 * @returns A new plan. Steps without an acknowledgement are the same objects
 */
export function acknowledge(plan: MigrationPlan, given: readonly Acknowledgement[]): MigrationPlan {
  const steps = plan.steps.map((item, index): PlanStep => {
    const own = given.filter((entry) => entry.step === index + 1);
    if (own.length === 0) return item;
    return {
      ...item,
      allows: [...(item.allows ?? []), ...own.map(({ code, reason }) => ({ code, reason }))],
    };
  });
  return { ...plan, steps };
}

/**
 * Parses `--allow CODE=reason` values.
 *
 * @param flags - Values as the command line gave them
 * @returns The reason for each code
 * @throws OkmError OKM1510 when a code repeats
 */
export function parseAllowFlags(flags: readonly string[]): ReadonlyMap<string, string> {
  const reasons = new Map<string, string>();
  for (const flag of flags) {
    const at = flag.indexOf("=");
    const code = flag.slice(0, at);
    if (reasons.has(code)) {
      throw new OkmError("OKM1510", `--allow ${code} is given twice. Nothing was written.`, {
        fix: { summary: `Pass --allow ${code}="<reason>" once.` },
      });
    }
    reasons.set(code, flag.slice(at + 1).trim());
  }
  return reasons;
}

/**
 * Splits planned steps into those a flag covers and those still to ask.
 *
 * @param items - Steps from {@link plannedAllows}
 * @param flags - Reasons from {@link parseAllowFlags}
 * @returns Acknowledgements the flags gave, and the steps left
 * @throws OkmError OKM1510 when a flag names a code no step of this migration triggered
 */
export function applyAllowFlags(
  items: readonly PlannedAllow[],
  flags: ReadonlyMap<string, string>,
): { readonly given: readonly Acknowledgement[]; readonly left: readonly PlannedAllow[] } {
  for (const code of flags.keys()) {
    if (items.some((item) => item.code === code)) continue;
    throw new OkmError(
      "OKM1510",
      `--allow ${code} matches no step of this migration. Nothing was written.`,
      {
        fix: {
          summary:
            items.length === 0
              ? `Drop --allow ${code}. This migration needs no acknowledgement.`
              : `Pass --allow for ${items.map((item) => item.code).join(", ")} only.`,
        },
      },
    );
  }
  const given: Acknowledgement[] = [];
  const left: PlannedAllow[] = [];
  for (const item of items) {
    const reason = flags.get(item.code);
    if (reason === undefined) left.push(item);
    else given.push({ step: item.step, code: item.code, reason });
  }
  return { given, left };
}

/**
 * The refusal when steps need an acknowledgement and nothing gave one.
 *
 * @param left - Steps without a reason
 * @param command - The `okm generate` line to run again, without the `--allow` flags
 * @returns OKM1510 naming each step and the flags that acknowledge it
 */
export function unacknowledged(left: readonly PlannedAllow[], command: string): OkmError {
  const lines = left.map(
    (item) => `error ${item.code} step ${String(item.step)}: ${item.reason} -- fix: ${item.fix}`,
  );
  const codes = [...new Set(left.map((item) => item.code))];
  const flags = codes.map((code) => `--allow ${code}="<reason>"`).join(" ");
  return new OkmError(
    "OKM1510",
    `okm migrate apply would refuse this migration. Nothing was written.\n${lines.join("\n")}`,
    {
      fix: {
        summary: `Run ${command} ${flags}, with the reason in place of <reason>. In a terminal okm generate asks for it instead.`,
      },
    },
  );
}

/**
 * Reads one answer. Ctrl+D ends the input, and readline reports that as an
 * abort: a person leaving, not a bug.
 *
 * @throws OkmError `cancelled` when the person ended the input
 */
async function answered(ask: (label: string) => Promise<string>, label: string): Promise<string> {
  try {
    return await ask(label);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      (error.name !== "AbortError" && !/Ctrl\+D/.test(error.message))
    ) {
      throw error;
    }
    throw new OkmError("cancelled", "Cancelled at the prompt. Nothing was written.", {
      kind: "cancelled",
      cause: error,
      fix: {
        summary:
          'Run okm generate again and answer, or pass --allow CODE="<reason>" to skip the question.',
      },
    });
  }
}

/**
 * Terminal question for {@link ConfirmAllows}.
 *
 * @param ask - Reads one answer. The question text goes to stderr
 * @param write - Writes the list of steps to stderr
 * @returns The callback `okm generate` passes on a terminal
 * @throws OkmError `cancelled` when the person presses Ctrl+D at a question
 */
export function terminalConfirm(
  ask: (label: string) => Promise<string>,
  write: (text: string) => void,
): ConfirmAllows {
  return async (items) => {
    let text = "okm migrate apply refuses these steps unless the file acknowledges them:\n";
    for (const item of items) {
      text += `  step ${String(item.step)} ${item.code}: ${item.sql}\n`;
      text += `    ${item.effect} Lock: ${item.lock}.\n`;
    }
    write(text);
    const holds = items
      .map((item) => item.holds)
      .filter((line): line is string => line !== undefined && line.length > 0)
      .join("");
    const answer = (await answered(ask, `${holds}Allow it? [y/N] `)).toLowerCase();
    if (answer !== "y" && answer !== "yes") return undefined;
    const reason = (await answered(ask, `Reason (Enter for "${DEFAULT_ALLOW_REASON}"): `)).trim();
    return reason.length === 0 ? DEFAULT_ALLOW_REASON : reason;
  };
}
