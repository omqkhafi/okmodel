/**
 * Fence renderer for a page that opted into Run.
 *
 * The default docs renderer does not import this file. The page loads it
 * only when the handbook page has a marked example, so other docs pages do
 * not ship the button.
 */

import type { ComponentProps } from "react";

import { RunExample } from "./run-example";
import { DocsPre } from "./mdx";

/**
 * The Run button plus the highlighted fence.
 *
 * The button's first render is empty, so the static page has no button.
 *
 * @param props - Compiled `pre` props, including `data-run`
 */
export function DocsPreWithRun({
  "data-run": runAttr,
  ...props
}: ComponentProps<"pre"> & { readonly title?: string; readonly "data-run"?: string }) {
  const runId = typeof runAttr === "string" && runAttr.length > 0 ? runAttr : undefined;
  return (
    <>
      {runId !== undefined ? <RunExample id={runId} /> : null}
      <DocsPre {...props} data-run={runAttr} />
    </>
  );
}
