# Mixed element or argument types, in a hot path

**Category:** Investigate
**Applies to:** files listed in PERF.md only

An array that mixes numbers, strings, and objects, or a function called with several argument types, loses the engine's fast paths. Keep one type per array and per parameter on a measured path.

## Bad

```ts
const wire = [1, "2", null, { id: 3 }]; // four kinds in one array
decode(value as number | string | bigint);
```

## Good

```ts
const ids: number[] = [1, 2, 3];
const names: string[] = ["a", "b"];
```

## How to measure

The suite that covers the path, base against change, paired rounds. Check the change is above the noise threshold and above the two spreads before calling it.

## Source

- https://v8.dev/blog/elements-kinds
- PERF.md
