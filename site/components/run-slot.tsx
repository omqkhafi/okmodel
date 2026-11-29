"use client";

/**
 * Loads the Run button only after a fence that opted in has rendered.
 *
 * The import runs in the browser, and only when this component is mounted,
 * so a page with no Run flag does not request the button module.
 */

import { useEffect, useState } from "react";

import type { RunExample } from "./run-example";

/**
 * The button under one fence.
 *
 * @param id - Example id compiled into the worker
 */
export function RunSlot({ id }: { readonly id: string }) {
  const [Example, setExample] = useState<typeof RunExample | null>(null);

  useEffect(() => {
    let live = true;
    void import("./run-example").then((mod) => {
      if (live) setExample(() => mod.RunExample);
    });
    return () => {
      live = false;
    };
  }, []);

  if (Example === null) return null;
  return <Example id={id} />;
}
