# Lazy `await import()` for an optional heavy dependency

**Category:** Recommended
**Applies to:** `src/runtime`, `src/adapters`, `src/dialects`

A dependency only some apps use (a driver, the catalog compiler, an observer) is loaded when the feature is first used, not when the module is imported. The cost moves from every cold start to the first call of the feature.

## Bad

```ts
import { compileCatalog } from "../tooling/catalog-compile.js"; // 150 KiB, every app pays

export function readCatalog(path: string) {
  return compileCatalog(path);
}
```

## Good

```ts
export async function readCatalog(path: string) {
  const { compileCatalog } = await import("../tooling/catalog-compile.js");
  return compileCatalog(path);
}
```

## How to measure

`bun ./packages/bench/src/first-call.ts audit` lists every `import()` under `src/runtime`, `src/adapters`, `src/dialects` with its scenario. `bun ./packages/bench/src/first-call.ts run --only <scenario>` prints cold, loaded, and warm time and the files and bytes the first call adds. The featureless load lists (`tests/fixtures/entry-cost/featureless-*.txt`) show what a plain app loads: a new file there is drift to explain.

## Source

- https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/import
- docs/size.md, "What is measured"
