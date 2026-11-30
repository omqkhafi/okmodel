/**
 * Hero title and calls to action. Layout follows better-auth's
 * `docs/components/landing/hero-title.tsx` under the MIT License.
 * Copyright (c) 2024 - present, Bereket Engida. See site/NOTICE.
 * Copy and links are OKModel's. The settle-in is CSS, not an animation library.
 */

"use client";

import {
  ArrowRightIcon,
  CheckIcon,
  ChatGPTMark,
  ClaudeCodeMark,
  ClipboardIcon,
  CursorMark,
} from "@/components/chrome/icons";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  HERO_AGENT_COPIED,
  HERO_AGENT_LABEL,
  HERO_HEADLINE_LINES,
  HERO_PILL,
  HERO_SUBHEAD,
} from "@/lib/hero-copy";

/** Settle-in step. Each block starts this much after the one above it. */
const STEP_MS = 80;

function settle(index: number): CSSProperties {
  return { "--settle-delay": `${index * STEP_MS}ms` } as CSSProperties;
}

/**
 * Trim a label to its cap height and baseline, so text in any font centres on
 * the same line. Browsers without `text-box` keep the default centring.
 */
const TRIM_TEXT = "[text-box:trim-both_cap_alphabetic]";

/** Primary action: the one solid button in the row. */
const PRIMARY_BUTTON =
  "group inline-flex h-10 w-full shrink-0 items-center justify-center rounded-md border border-transparent bg-fd-foreground px-5 text-sm leading-none font-medium text-fd-background transition-opacity hover:opacity-90 sm:w-auto";

/** Secondary actions: the two copy buttons share one outlined style. */
const SECONDARY_BUTTON =
  "group relative inline-flex h-10 w-full shrink-0 items-center justify-center gap-2.5 rounded-md border border-fd-border bg-fd-card px-4 text-sm leading-none text-fd-foreground transition-colors hover:bg-fd-secondary/60 data-[copied]:border-fd-foreground/40 sm:w-auto";

/** Milliseconds a copy confirmation stays up. */
const COPIED_MS = 1500;

/**
 * Clipboard write with a short-lived confirmation flag.
 *
 * @param text - Text the returned function writes to the clipboard
 */
function useCopy(text: string): readonly [copied: boolean, copy: () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = () => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
      },
      () => undefined,
    );
  };
  return [copied, copy];
}

/**
 * @param command - Install command the copy button writes to the clipboard
 * @param agentPrompt - Setup prompt the agent button writes to the clipboard
 */
export function HeroTitle({
  command,
  agentPrompt,
}: {
  readonly command: string;
  readonly agentPrompt: string;
}) {
  const [copied, copy] = useCopy(command);
  const [agentCopied, copyAgent] = useCopy(agentPrompt);

  return (
    <div className="flex flex-col items-center">
      <div className="okm-settle" style={settle(0)}>
        <Link
          href="/docs/schema/the-schema"
          className="group inline-flex w-fit items-center rounded-full border border-fd-border bg-fd-card px-4 py-1.5 text-xs text-fd-muted-foreground transition-colors hover:bg-fd-secondary/60"
        >
          <span className="font-medium text-fd-foreground">{HERO_PILL}</span>
          <ArrowRightIcon
            className="size-3 w-0 opacity-0 transition-[width,opacity,transform,margin] duration-200 group-hover:ml-1.5 group-hover:w-3 group-hover:translate-x-0.5 group-hover:opacity-100"
          />
        </Link>
      </div>

      <h1 className="pt-6 text-5xl leading-[1.02] font-semibold tracking-tight text-balance sm:text-6xl xl:text-7xl">
        <span className="sr-only">{HERO_HEADLINE_LINES.join(" ")}</span>
        <span aria-hidden className="flex flex-col items-center">
          {HERO_HEADLINE_LINES.map((line, index) => (
            <span key={line} className="okm-settle block" style={settle(index + 1)}>
              {line}
            </span>
          ))}
        </span>
      </h1>

      <p
        className="okm-settle max-w-2xl pt-5 text-sm leading-relaxed text-pretty text-fd-muted-foreground sm:text-base"
        style={settle(3)}
      >
        {HERO_SUBHEAD}
      </p>

      <div
        className="okm-settle flex w-full max-w-sm flex-col gap-3 pt-7 sm:w-auto sm:max-w-none sm:flex-row sm:gap-2.5"
        style={settle(4)}
      >
        <Link
          href="/docs/start"
          className={PRIMARY_BUTTON}
        >
          <span className={TRIM_TEXT}>Let&apos;s start</span>
          <ArrowRightIcon className="ml-2 size-3.5 transition-transform duration-300 group-hover:translate-x-0.5" />
        </Link>

        <button
          type="button"
          onClick={copy}
          aria-label={`Copy ${command}`}
          data-copied={copied ? "" : undefined}
          className={SECONDARY_BUTTON}
        >
          <span aria-hidden className={cn(TRIM_TEXT, "text-fd-muted-foreground/60 select-none")}>
            $
          </span>
          <span className={cn(TRIM_TEXT, "font-mono")}>{command}</span>
          {copied ? (
            <CheckIcon className="size-3.5 text-fd-foreground" />
          ) : (
            <ClipboardIcon
              className="size-3.5 text-fd-muted-foreground/60 transition-colors group-hover:text-fd-foreground"
            />
          )}
          <span
            aria-hidden
            className="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 rounded-md border border-fd-border bg-fd-card px-2 py-1 font-sans text-xs text-fd-foreground opacity-0 transition-opacity duration-200 group-data-[copied]:opacity-100"
          >
            Copied
          </span>
        </button>
        <span role="status" className="sr-only">
          {copied ? "Install command copied" : ""}
        </span>
        <button
          type="button"
          onClick={copyAgent}
          data-copied={agentCopied ? "" : undefined}
          className={SECONDARY_BUTTON}
        >
          <span aria-hidden className="flex shrink-0 items-center -space-x-1.5">
            {[ClaudeCodeMark, ChatGPTMark, CursorMark].map((Mark, index) => (
              <span
                key={index}
                className="flex size-6 items-center justify-center rounded-full border border-fd-border bg-fd-background text-fd-foreground"
              >
                <Mark className="size-3.5" />
              </span>
            ))}
          </span>
          {/* Both labels share one grid cell, so the button keeps its width when the text swaps. */}
          <span className="grid min-w-0">
            <span className={cn(TRIM_TEXT, "col-start-1 row-start-1 whitespace-nowrap", agentCopied && "invisible")}>
              {HERO_AGENT_LABEL}
            </span>
            <span aria-hidden className={cn(TRIM_TEXT, "col-start-1 row-start-1 whitespace-nowrap", !agentCopied && "invisible")}>
              {HERO_AGENT_COPIED}
            </span>
          </span>
          {agentCopied ? (
            <CheckIcon className="size-3.5 shrink-0 text-fd-foreground" />
          ) : (
            <ClipboardIcon className="size-3.5 shrink-0 text-fd-muted-foreground/60 transition-colors group-hover:text-fd-foreground" />
          )}
        </button>
        <span role="status" className="sr-only">
          {agentCopied ? "Agent setup prompt copied" : ""}
        </span>
      </div>
    </div>
  );
}
