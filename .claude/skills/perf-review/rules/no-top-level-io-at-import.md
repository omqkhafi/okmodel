# No I/O or computation at import time

**Category:** Recommended
**Applies to:** every file

A module that reads a file, opens a socket, builds a table, or starts a timer when it is imported charges every importer, including those that never use it, and makes the import order matter (repository rule 8: no module-level computation).

## Bad

```ts
const roles = JSON.parse(readFileSync("roles.json", "utf8")); // runs on import
const table = buildLookup(100_000); // runs on import
setInterval(flush, 1000); // runs on import
```

## Good

```ts
let roles: Roles | undefined;
export function getRoles(): Roles {
  return (roles ??= JSON.parse(readFileSync("roles.json", "utf8")));
}
```

## How to measure

`bun ./packages/bench/src/cold-import.ts --runs 10` (median cold import of each driver entry) and `bun ./scripts/size-report.ts` (cold import of the runtime entry). `rg -n "^(const|let) .* = (readFileSync|await |new |build|setInterval)" src` finds candidates. Treat a cold-import change under a millisecond as noise.

## Source

- docs/rules.md rule 8
- https://nodejs.org/api/esm.html (evaluation order of ES modules)
