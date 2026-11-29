"use client";

/**
 * Run button for one compiled schema example.
 *
 * The first render is empty, so a browser without JavaScript shows nothing.
 * The worker, the example module, and PGlite load on the press. Leaving the
 * page aborts the run. Focus stays on the button.
 */

import { useEffect, useRef, useState } from "react";

import { createRunSession } from "../lib/run-session";
import {
  isRunEvent,
  RUN_UNSUPPORTED_MESSAGE,
  RUN_WORKER_URL,
  type RunEvent,
} from "../lib/run-protocol";

/**
 * The button and the read-only plan.
 *
 * @param id - Example id compiled into the worker
 */
export function RunExample({ id }: { readonly id: string }) {
  const session = useRef(createRunSession());
  const worker = useRef<Worker | null>(null);
  const alive = useRef(true);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    alive.current = true;
    setReady(true);
    const currentSession = session.current;
    return () => {
      alive.current = false;
      currentSession.leave();
      const current = worker.current;
      if (current === null) return;
      current.postMessage({ type: "abort" });
      current.onmessage = () => {
        current.terminate();
        worker.current = null;
      };
    };
  }, []);

  if (!ready) return null;
  if (failed || typeof Worker === "undefined" || typeof WebAssembly === "undefined") {
    return <p className="not-prose mb-2 text-sm text-fd-muted-foreground">{RUN_UNSUPPORTED_MESSAGE}</p>;
  }

  return (
    <div className="not-prose mb-2">
      <button
        type="button"
        aria-label="Run this example"
        onClick={() => {
          const current = openWorker(worker, session.current, alive, setFailed, setRunning, setStatus);
          if (current === undefined) {
            setFailed(true);
            return;
          }
          const generation = session.current.start((event) => {
            if (!alive.current) return;
            if (event.type === "result") {
              setRunning(false);
              setStatus(formatResult(event));
            } else if (event.type === "error") {
              setRunning(false);
              setStatus(event.message);
            }
          });
          setRunning(true);
          setStatus("Running this example.");
          current.postMessage({ type: "abort" });
          current.postMessage({ type: "start", id, generation });
        }}
        className="inline-flex items-center rounded-md border border-fd-border bg-fd-card px-2.5 py-1 text-xs font-medium text-fd-foreground hover:bg-fd-accent"
      >
        Run
      </button>
      <pre
        role="status"
        aria-live="polite"
        aria-busy={running}
        className={
          status.length === 0
            ? "sr-only"
            : "mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border border-fd-border bg-fd-card p-3 font-mono text-xs text-fd-muted-foreground"
        }
      >
        {status}
      </pre>
    </div>
  );
}

/**
 * Opens the worker once. Later presses reuse it.
 *
 * @param slot - The worker, if one is already open
 * @param button - Session that filters stale results
 * @param alive - False after the page unmounts
 * @param fail - Shows the unsupported sentence
 * @param setRunning - Clears the busy state
 * @param setStatus - Writes the panel
 */
function openWorker(
  slot: { current: Worker | null },
  button: ReturnType<typeof createRunSession>,
  alive: { current: boolean },
  fail: (failed: boolean) => void,
  setRunning: (running: boolean) => void,
  setStatus: (status: string) => void,
): Worker | undefined {
  if (slot.current !== null) return slot.current;
  try {
    const created = new Worker(RUN_WORKER_URL, { type: "module" });
    created.onmessage = (event: MessageEvent<unknown>) => {
      if (!isRunEvent(event.data)) return;
      button.deliver(event.data);
    };
    created.onerror = () => {
      if (!alive.current) return;
      setRunning(false);
      setStatus(RUN_UNSUPPORTED_MESSAGE);
      fail(true);
    };
    slot.current = created;
    return created;
  } catch {
    return undefined;
  }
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
