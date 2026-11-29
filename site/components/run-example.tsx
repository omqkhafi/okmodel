"use client";

/**
 * Run button for one compiled schema example.
 *
 * The button renders where it is mounted, in the code block's title bar. The
 * progress and the plan render into `outlet`, under the block.
 *
 * The first render is empty, so a browser without JavaScript shows nothing.
 * The worker, the example module, and PGlite load on the press. Leaving the
 * page aborts the run. Focus stays on the button.
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { PlayIcon } from "./chrome/icons";

import { createRunSession } from "../lib/run-session";
import {
  isRunEvent,
  RUN_BUTTON_LABEL,
  RUN_DOWNLOAD_MESSAGE,
  RUN_PROGRESS_MESSAGE,
  RUN_STALL_MESSAGE,
  RUN_STALL_MS,
  RUN_UNSUPPORTED_MESSAGE,
  type RunEvent,
} from "../lib/run-protocol";
import { stopRunWorker, type RunPhase } from "../lib/run-stop";
import { RUN_WORKER_URL } from "../lib/run-worker-url";

/**
 * The button, and the read-only plan in the outlet.
 *
 * @param id - Example id compiled into the worker
 * @param outlet - Element under the code block that receives the progress and the plan
 */
export function RunExample({ id, outlet }: { readonly id: string; readonly outlet: HTMLElement | null }) {
  const session = useRef(createRunSession());
  const worker = useRef<Worker | null>(null);
  const alive = useRef(true);
  const phase = useRef<RunPhase>("download");
  const filesLoaded = useRef(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const [stage, setStage] = useState<RunPhase>("download");
  const [progress, setProgress] = useState<Download | null>(null);
  const stall = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    alive.current = true;
    setReady(true);
    const currentSession = session.current;
    return () => {
      alive.current = false;
      clearTimeout(stall.current);
      currentSession.leave();
      const current = worker.current;
      if (current === null) return;
      stopRunWorker(current, phase.current);
      worker.current = null;
    };
  }, []);

  if (!ready) return null;
  if (failed || typeof Worker === "undefined" || typeof WebAssembly === "undefined") {
    return outlet === null
      ? null
      : createPortal(<p className="mb-2 text-sm text-fd-muted-foreground">{RUN_UNSUPPORTED_MESSAGE}</p>, outlet);
  }

  /** Stops waiting: drops the worker so the next press starts clean, and says why. */
  const giveUp = (message: string): void => {
    clearTimeout(stall.current);
    const current = worker.current;
    worker.current = null;
    if (current !== null) {
      current.onmessage = null;
      current.terminate();
    }
    filesLoaded.current = false;
    session.current.leave();
    setRunning(false);
    setStatus(message);
  };
  /** Restarts the stall clock. Each downloaded chunk calls it. */
  const watchStall = (): void => {
    clearTimeout(stall.current);
    stall.current = setTimeout(() => {
      if (alive.current) giveUp(RUN_STALL_MESSAGE);
    }, RUN_STALL_MS);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          const current = openWorker(worker, session.current, alive, giveUp);
          if (current === undefined) {
            setFailed(true);
            return;
          }
          const generation = session.current.start((event) => {
            if (!alive.current) return;
            if (event.type === "progress") {
              if (phase.current !== "download") return;
              setProgress({ loaded: event.loaded, total: event.total });
              watchStall();
            } else if (event.type === "ready") {
              clearTimeout(stall.current);
              filesLoaded.current = true;
              phase.current = "run";
              setStage("run");
            } else if (event.type === "result") {
              clearTimeout(stall.current);
              setRunning(false);
              setStatus(formatResult(event));
            } else if (event.type === "error") {
              clearTimeout(stall.current);
              setRunning(false);
              setStatus(event.message);
            }
          });
          setRunning(true);
          setStatus("");
          setProgress(null);
          const next: RunPhase = filesLoaded.current ? "run" : "download";
          phase.current = next;
          setStage(next);
          if (next === "download") watchStall();
          current.postMessage({ type: "abort" });
          current.postMessage({ type: "start", id, generation });
        }}
        aria-label={RUN_BUTTON_LABEL}
        className="group/run inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-fd-foreground/10 px-2 text-[11px] font-medium text-fd-muted-foreground transition-colors hover:border-fd-foreground/20 hover:bg-fd-foreground/5 hover:text-fd-foreground"
      >
        <PlayIcon className="size-2.5 text-fd-primary" />
        <span aria-hidden="true" className="max-sm:hidden">
          Run with
        </span>
        <img src="/pglite-mark.png" alt="" aria-hidden="true" width={17} height={12} className="h-3 w-auto" />
        {/* The wordmark is near-white, so it is darkened on a light page. */}
        <img
          src="/pglite-word.png"
          alt=""
          aria-hidden="true"
          width={34}
          height={10}
          className="okm-pglite-word h-2.5 w-auto"
        />
      </button>
      {outlet === null
        ? null
        : createPortal(
            running ? <RunProgress stage={stage} progress={progress} /> : <RunStatus text={status} />,
            outlet,
          )}
    </>
  );
}

/** The steps a press passes through, in order. */
const RUN_STEPS: readonly { readonly phase: RunPhase; readonly label: string; readonly note: string }[] = [
  { phase: "download", label: "Loading database", note: RUN_DOWNLOAD_MESSAGE },
  { phase: "run", label: "Migrating", note: RUN_PROGRESS_MESSAGE },
];

/** Bytes of the database files received, and all of them. */
type Download = { readonly loaded: number; readonly total: number };

/**
 * Megabytes with one decimal.
 *
 * @param bytes - A byte count
 */
function megabytes(bytes: number): string {
  return (bytes / 1_048_576).toFixed(1);
}

/**
 * The live progress while a press is in flight: a bar, the steps with the
 * current one marked, and a skeleton where the plan will appear. The download
 * bar fills with the bytes received. Before the first byte, and while
 * migrating, it slides. The current note is the polite status, so a screen
 * reader hears each step once and the page does not repeat it; the byte count
 * is only drawn.
 *
 * @param stage - `download` until the database is ready, then `run`
 * @param progress - Bytes received so far, once the first chunk arrives
 */
function RunProgress({ stage, progress }: { readonly stage: RunPhase; readonly progress: Download | null }) {
  const index = RUN_STEPS.findIndex((step) => step.phase === stage);
  const current = RUN_STEPS[index] ?? RUN_STEPS[0];
  const fraction =
    stage === "download" && progress !== null && progress.total > 0
      ? Math.min(1, progress.loaded / progress.total)
      : null;
  return (
    <div className="mt-3 space-y-3">
      <div
        role="progressbar"
        aria-label={current?.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={fraction === null ? undefined : Math.round(fraction * 100)}
        className="h-1 w-full overflow-hidden rounded-full bg-fd-border"
      >
        {fraction === null ? (
          <div className="okm-indeterminate h-full w-2/5 rounded-full bg-fd-primary" />
        ) : (
          <div
            className="h-full rounded-full bg-fd-primary transition-[width] duration-150 ease-out"
            style={{ width: `${(fraction * 100).toFixed(1)}%` }}
          />
        )}
      </div>
      <ol className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {RUN_STEPS.map((step, position) => {
          const state = position < index ? "done" : position === index ? "active" : "waiting";
          return (
            <li
              key={step.phase}
              aria-current={state === "active" ? "step" : undefined}
              className={
                state === "active"
                  ? "flex items-center gap-1.5 font-medium text-fd-foreground"
                  : state === "done"
                    ? "flex items-center gap-1.5 text-fd-muted-foreground"
                    : "flex items-center gap-1.5 text-fd-muted-foreground/60"
              }
            >
              <span
                aria-hidden="true"
                className={
                  state === "active"
                    ? "okm-pulse size-1.5 rounded-full bg-fd-primary"
                    : state === "done"
                      ? "size-1.5 rounded-full bg-fd-primary"
                      : "size-1.5 rounded-full bg-fd-border"
                }
              />
              {step.label}
            </li>
          );
        })}
      </ol>
      <div role="status" aria-live="polite" aria-busy="true" className="sr-only">
        {current?.note}
      </div>
      {fraction !== null && progress !== null ? (
        <p aria-hidden="true" className="text-end text-xs tabular-nums text-fd-muted-foreground">
          {megabytes(progress.loaded)} / {megabytes(progress.total)} MB · {Math.round(fraction * 100)}%
        </p>
      ) : null}
      <div aria-hidden="true" className="space-y-2 rounded-lg border border-fd-border bg-fd-card p-3">
        <div className="okm-skeleton h-3 w-1/3 rounded" />
        <div className="okm-skeleton h-3 w-11/12 rounded" />
        <div className="okm-skeleton h-3 w-4/5 rounded" />
        <div className="okm-skeleton h-3 w-2/3 rounded" />
      </div>
    </div>
  );
}

/**
 * Opens the worker once. Later presses reuse it.
 *
 * @param slot - The worker, if one is already open
 * @param button - Session that filters stale results
 * @param alive - False after the page unmounts
 * @param giveUp - Drops the worker and writes the reason
 */
function openWorker(
  slot: { current: Worker | null },
  button: ReturnType<typeof createRunSession>,
  alive: { current: boolean },
  giveUp: (message: string) => void,
): Worker | undefined {
  if (slot.current !== null) return slot.current;
  try {
    const created = new Worker(RUN_WORKER_URL, { type: "module" });
    created.onmessage = (event: MessageEvent<unknown>) => {
      if (!isRunEvent(event.data)) return;
      button.deliver(event.data);
    };
    created.onerror = (event) => {
      if (!alive.current) return;
      const reason = event.message.length > 0 ? event.message : `${RUN_WORKER_URL} did not load`;
      giveUp(`The Run worker failed: ${reason}.`);
    };
    slot.current = created;
    return created;
  } catch {
    return undefined;
  }
}

/**
 * The polite status under the button. A one-line note stays a paragraph.
 * The plan stays a read-only block. Nothing here moves focus.
 *
 * @param text - The current sentence or plan
 */
function RunStatus({ text }: { readonly text: string }) {
  const plain = !text.includes("\n");
  const className =
    text.length === 0
      ? "sr-only"
      : plain
        ? "mt-2 text-sm text-fd-muted-foreground"
        : "mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border border-fd-border bg-fd-card p-3 font-mono text-xs text-fd-muted-foreground";
  return (
    <div role="status" aria-live="polite" className={className}>
      {text}
    </div>
  );
}

/**
 * The plan, then the second plan.
 *
 * @param event - A finished run
 */
function formatResult(event: Extract<RunEvent, { type: "result" }>): string {
  const applied =
    event.first.length === 1 ? "Applied 1 statement." : `Applied ${String(event.first.length)} statements.`;
  const first = event.first.map((step) => `-- ${step.class}\n${step.sql}`).join("\n\n");
  if (event.second.length === 0) {
    return `${first}\n\n${applied}\nThe second plan is empty.`;
  }
  const second = event.second.map((step) => `-- ${step.class}\n${step.sql}`).join("\n\n");
  const count = String(event.second.length);
  return `${first}\n\n${applied}\nThe second plan has ${count} statements.\n\n${second}`;
}
