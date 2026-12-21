# A new circular import or a jump in module count

**Category:** Investigate
**Applies to:** files that add an import

A cycle forces an evaluation order that a bundler can only keep by hoisting more into one chunk. A jump in modules per entry is the visible effect of a new import edge. Neither is wrong by itself: find out which edge did it.

## Bad

```ts
// runtime/client.ts
import { plan } from "./plan.js";
// runtime/plan.ts
import { openClient } from "./client.js"; // closes the cycle
```

## Good

```ts
// move the shared piece down a layer, and import it from both
// runtime/shape-key.ts has no import from client.ts or plan.ts
```

## How to measure

`bun run build`, then `bun ./scripts/entry-cost.ts report` before and after: the files column per entry is the module count. `bun ./scripts/entry-cost.ts worklist --top 10` names the edge. For cycles, `bunx madge --circular --extensions ts src` (not a dependency of this repository, run it ad hoc). Layer direction is `bun run layers-check`.

## Source

- docs/rules.md rule 4 (layers)
- https://github.com/pahen/madge
