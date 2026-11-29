"use client";

/**
 * Version chip beside a heading.
 *
 * The mark is the same Postgres pill as the page badge. The visible text is
 * "Postgres". A real minimum (`15+`, `18+`) stays on the pill. `any` does
 * not. The tooltip is the version table.
 */

import { useId, useState, type ReactNode } from "react";

import { POSTGRES_BADGE_CLASS, PostgresIcon } from "@/components/database-support";
import { ENGINES } from "@/lib/generated/docs-constants";
import type { EngineRule } from "@/lib/feature-model";
import { tooltipEvent, tooltipOpen, type TooltipEvent, type TooltipState } from "@/lib/support-tooltip";

/**
 * Visible engine name. The map has one engine.
 *
 * @param id - Rule engine id
 * @returns The handbook name
 */
function engineName(id: string): string {
  return id === ENGINES.postgres.id ? ENGINES.postgres.name : id;
}

const CLOSED: TooltipState = { hover: false, focus: false, sticky: false };

/** Word on the pill. The tooltip still uses the full engine name. */
function badgeName(id: string): string {
  return id === ENGINES.postgres.id ? "Postgres" : engineName(id);
}

/**
 * Pill text. `any` is every supported major, so the word adds nothing.
 *
 * @param rule - Generated rule for this heading
 * @returns The badge label
 */
function badgeText(rule: EngineRule): string {
  const name = badgeName(rule.engine);
  return rule.label === "any" ? name : `${name} ${rule.label}`;
}

/**
 * Chip with hover, focus, and tap state.
 *
 * @param rule - Generated rule for this heading
 */
export function SupportChip({ rule }: { readonly rule: EngineRule }): ReactNode {
  const [state, setState] = useState<TooltipState>(CLOSED);
  const onEvent = (event: TooltipEvent): void => {
    setState((current) => tooltipEvent(current, event));
  };
  return <SupportChipView rule={rule} open={tooltipOpen(state)} onEvent={onEvent} />;
}

/**
 * Chip markup. Tests render this with `open` set directly.
 *
 * @param rule - Generated rule
 * @param open - Whether the version table is shown
 * @param onEvent - Input handler. Omitted in a static render
 */
export function SupportChipView({
  rule,
  open,
  onEvent,
}: {
  readonly rule: EngineRule;
  readonly open: boolean;
  readonly onEvent?: (event: TooltipEvent) => void;
}): ReactNode {
  const tooltipId = useId();
  const name = badgeText(rule);
  const send = (event: TooltipEvent) => (): void => {
    onEvent?.(event);
  };
  return (
    <div className="not-prose relative inline-flex align-middle">
      <button
        type="button"
        className={`inline-flex h-5 items-center gap-1 rounded-full border px-1.5 text-xs font-normal leading-none ${POSTGRES_BADGE_CLASS}`}
        aria-expanded={open}
        aria-controls={open ? tooltipId : undefined}
        aria-describedby={open ? tooltipId : undefined}
        onPointerEnter={send("enter")}
        onPointerLeave={send("leave")}
        onFocus={send("focus")}
        onBlur={send("blur")}
        onClick={send("tap")}
      >
        <PostgresIcon className="size-3 shrink-0 fill-current text-current" />
        <span>{name}</span>
      </button>
      {open ? (
        <div
          id={tooltipId}
          role="tooltip"
          className="absolute start-0 top-full z-20 mt-1 w-80 rounded-md border border-fd-border bg-fd-background p-2 text-sm text-fd-foreground shadow-md"
        >
          <VersionTable rule={rule} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Version table for one rule. Available and Tested are colored marks.
 * The word stays for assistive technology.
 *
 * @param rule - Generated rule
 */
function VersionTable({ rule }: { readonly rule: EngineRule }): ReactNode {
  return (
    <div>
      <table className="w-full border-collapse text-start">
        <caption className="mb-1 text-start font-medium">
          {rule.docsOnly
            ? `${engineName(rule.engine)}, docs only, no proof`
            : rule.label === "any"
              ? engineName(rule.engine)
              : `${engineName(rule.engine)} ${rule.label}`}
        </caption>
        <thead>
          <tr>
            <th scope="col" className="px-1 py-0.5 text-start font-medium">
              Version
            </th>
            <th scope="col" className="px-1 py-0.5 text-center font-medium">
              Available
            </th>
            <th scope="col" className="px-1 py-0.5 text-center font-medium">
              Tested
            </th>
            <th scope="col" className="px-1 py-0.5 text-start font-medium">
              Note
            </th>
          </tr>
        </thead>
        <tbody>
          {rule.versions.map((row) => (
            <tr key={row.version}>
              <th scope="row" className="px-1 py-0.5 text-start font-normal">
                {row.version}
              </th>
              <td className="px-1 py-0.5 text-center">
                <StateMark mark={row.available ? "check" : "cross"} word={row.available ? "yes" : "no"} />
              </td>
              <td className="px-1 py-0.5 text-center">
                <StateMark mark={row.tested ? "check" : "dash"} word={row.tested ? "tested" : "not tested"} />
              </td>
              <td className="px-1 py-0.5">{row.note.length > 0 ? row.note : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rule.label === "any" ? null : <p className="mt-1">{rule.line}</p>}
    </div>
  );
}

/** One colored mark: a check, a cross, or a dash. */
type Mark = "check" | "cross" | "dash";

/**
 * Colored state icon. A check is green, a cross is red, and a dash is muted.
 *
 * @param mark - Which glyph to draw
 * @param word - The state name, read by assistive technology
 */
function StateMark({ mark, word }: { readonly mark: Mark; readonly word: string }): ReactNode {
  const tone =
    mark === "check" ? "text-emerald-600 dark:text-emerald-400" : mark === "cross" ? "text-rose-600 dark:text-rose-400" : "text-zinc-400";
  return (
    <span className={`inline-flex items-center justify-center ${tone}`}>
      <MarkIcon mark={mark} />
      <span className="sr-only">{word}</span>
    </span>
  );
}

/**
 * Stroke icon for one state. Drawn here so the chip does not import an icon package.
 *
 * @param mark - Which glyph to draw
 */
function MarkIcon({ mark }: { readonly mark: Mark }): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {mark === "check" ? <path d="M20 6 9 17l-5-5" /> : null}
      {mark === "cross" ? (
        <>
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </>
      ) : null}
      {mark === "dash" ? <path d="M5 12h14" /> : null}
    </svg>
  );
}
