"use client";
import { RootProvider } from "@fumadocs/base-ui/provider/next";
import { lazy, type ReactNode } from "react";

/** The search palette loads as its own chunk, so the first paint does not wait for `cmdk`. */
const SearchDialog = lazy(() => import("@/components/search"));

/**
 * Site-wide Fumadocs provider (search + next-themes).
 *
 * React 19 warns when a client component renders `<script>`. next-themes
 * injects a FOUC-prevention script; on the client we mark it
 * `application/json` so React does not treat it as executable. SSR still
 * emits a real script so the theme class lands before first paint.
 */
export function Provider({ children }: { children: ReactNode }) {
  return (
    <RootProvider
      search={{ SearchDialog }}
      theme={{
        scriptProps: typeof window === "undefined" ? undefined : { type: "application/json" },
      }}
    >
      {children}
    </RootProvider>
  );
}
