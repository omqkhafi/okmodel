"use client";

/**
 * A code block with a Run button in its title bar.
 *
 * The button sits next to the copy button, so the example and its action are
 * one object. The import runs in the browser, and only when this component is
 * mounted, so a page with no Run flag does not request the button module.
 * The progress and the plan open under the block, in an outlet the button
 * writes into.
 */

import { CodeBlock, type CodeBlockProps } from "@fumadocs/base-ui/components/codeblock";
import { useEffect, useState } from "react";

import { cn } from "@/lib/cn";

import type { RunExample } from "./run-example";

/** Props of {@link RunCodeBlock}: a code block, plus the example id. */
export interface RunCodeBlockProps extends Omit<CodeBlockProps, "Actions"> {
  /** Example id compiled into the worker. */
  readonly runId: string;
}

/**
 * One fence that opted in to Run.
 *
 * @param runId - Example id compiled into the worker
 * @param props - Code block props
 */
export function RunCodeBlock({ runId, children, ...props }: RunCodeBlockProps) {
  const [Example, setExample] = useState<typeof RunExample | null>(null);
  const [outlet, setOutlet] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    let live = true;
    void import("./run-example").then((mod) => {
      if (live) setExample(() => mod.RunExample);
    });
    return () => {
      live = false;
    };
  }, []);

  return (
    <>
      <CodeBlock
        {...props}
        Actions={({ className, children: copy }) => (
          <div className={cn("flex items-center gap-1.5", className)}>
            {Example === null ? null : <Example id={runId} outlet={outlet} />}
            {copy}
          </div>
        )}
      >
        {children}
      </CodeBlock>
      <div ref={setOutlet} className="not-prose" />
    </>
  );
}
