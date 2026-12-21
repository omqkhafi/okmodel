# sideEffects, publint, and attw on package changes

**Category:** Recommended
**Applies to:** `package.json`, `exports`, build config

A package change can break resolution for one tool (types for Node16, an `exports` condition) or stop a bundler dropping unused modules (`sideEffects`). These are correctness checks with a command each.

## Bad

```ts
{
  "exports": { ".": "./dist/index.js" },
  "sideEffects": true
}
```

## Good

```ts
{
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "sideEffects": false
}
```

## How to measure

`bun run build && bun ./scripts/attw.ts` (arethetypeswrong), `bun run pack-contract` (exports map snapshot), `bunx publint` on the packed tarball, and `bun ./scripts/entry-cost.ts` for the closure. `sideEffects: false` is true only when no file runs code at import (see `no-top-level-io-at-import`).

## Source

- https://publint.dev
- https://arethetypeswrong.github.io
- https://webpack.js.org/guides/tree-shaking/#mark-the-file-as-side-effect-free
