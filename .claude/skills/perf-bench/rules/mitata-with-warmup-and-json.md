# mitata with `do_not_optimize`, warmup, and JSON out

**Category:** Recommended
**Applies to:** a new bench file

A loop whose result is unused can be removed by the engine, and a first run includes compilation. `do_not_optimize` keeps the result alive, a warmup run pays compilation, and JSON out lets a runner compare. The existing suites use hand-rolled loops with a warm-up and a sink: a new suite may use either, with all three properties.

## Bad

```ts
bench("decode", () => decodeUuid(value)); // result unused, no warmup, text output only
```

## Good

```ts
import { bench, do_not_optimize, run } from "mitata";

bench("decode", () => do_not_optimize(decodeUuid(value)));
await run({ format: "json" }); // a runner reads this; warmup is mitata's default
```

## How to measure

Run the file twice: the two medians must agree within the noise threshold. Change the function to return a constant: the number must drop, or the loop was not measuring the call.

## Source

- https://github.com/evanwashere/mitata
- packages/bench/src/codec-uuid.ts (hand-rolled loop with a sink)
