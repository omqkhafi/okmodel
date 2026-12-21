# Static import paths

**Category:** Recommended
**Applies to:** every file

A bundler, `dist-graph.ts`, and `layers-check` read import specifiers as text. A computed path hides the edge: the file is bundled whole or missed, and the entry-cost closure is wrong.

## Bad

```ts
const name = process.env.DRIVER ?? "postgresjs";
const driver = await import(`../runtime/pg/${name}.js`);
```

## Good

```ts
const drivers = {
  postgresjs: () => import("../runtime/pg/postgresjs.js"),
  bun: () => import("../runtime/pg/bun.js"),
} as const;
const driver = await drivers[name]();
```

## How to measure

`bun run build`, then `bun ./scripts/entry-cost.ts` (a dynamic path shows as a file missing from the closure) and `bun run layers-check`. `bun ./packages/bench/src/first-call.ts audit` flags an `import()` it cannot resolve.

## Source

- https://bun.sh/docs/bundler (static analysis of imports)
- scripts/dist-graph.ts (a dynamic import() is not an edge)
