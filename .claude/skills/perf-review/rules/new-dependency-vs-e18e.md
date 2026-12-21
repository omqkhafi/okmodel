# A new dependency is checked against e18e module-replacements

**Category:** Investigate
**Applies to:** `package.json` changes

The runtime has no dependencies (repository rule 5). A dependency in a tool, a script, or the harness still costs install size and supply-chain surface, and many small packages have a native replacement. Look it up before adding it.

## Bad

```ts
// package.json devDependencies
"left-pad": "^1.3.0",
"is-number": "^7.0.0"
```

## Good

```ts
// the platform already has it
const padded = value.padStart(8, " ");
const isNumber = typeof value === "number" && Number.isFinite(value);
```

## How to measure

Search the package name in the e18e module-replacements list. Then `bun pm ls --all | wc -l` before and after, and the tarball size from `bun ./scripts/size-report.ts`. A runtime dependency is a rule 5 failure, not a performance finding.

## Source

- https://github.com/es-tooling/module-replacements
- docs/rules.md rule 5
