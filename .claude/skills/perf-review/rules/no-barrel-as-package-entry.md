# No barrel file as a package entry

**Category:** Recommended
**Applies to:** every file, package.json `exports` and `src/**/index.ts`

An entry that re-exports a whole tree makes every importer load every module under it, and a bundler without splitting inlines them. Each public entry names the modules it needs.

## Bad

```ts
// src/index.ts, listed in package.json "exports"
export * from "./runtime/client.js";
export * from "./runtime/migrate.js"; // tooling, loaded by every app
export * from "./dialects/pg/ddl.js"; // DDL renderer, loaded by every app
```

## Good

```ts
// one entry per feature, each with a narrow list
// package.json: "./pg": ..., "./migrate": ..., "./ids": ...
export { connect } from "./runtime/pg/postgresjs.js";
```

## How to measure

`bun run build`, then `bun ./scripts/entry-cost.ts report` (files and KiB per entry) and `bun ./scripts/entry-cost.ts worklist` (import edges that bring 40 KiB or more). Compare the entry's row before and after. The forbidden-module gate blocks the worst case (DDL renderer, plan order, catalog document, tooling).

## Source

- PERF.md, "Hot paths", `dist/` entries
- https://marvinh.dev/blog/speeding-up-javascript-ecosystem-part-7/ (the barrel file debacle)
