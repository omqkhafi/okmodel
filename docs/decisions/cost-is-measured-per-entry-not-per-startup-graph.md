# cost-is-measured-per-entry-not-per-startup-graph — Cost is measured per entry, not per startup graph

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

The size gates bundle one app and replace every lazy `import()` with an empty module (D248). That number stayed flat while an unbundled app grew. The audit before this step found the startup graph at 94.5 to 94.7 KB minified across the releases while an unbundled app grew 30 to 40 percent since 0.10.6, and traced the growth to one function: `quoteIdent` sits in a shared chunk that also holds the DDL renderer and the catalog plan order, so every entry that imports it loads both. Nothing measured what an unbundled app loads, what a bundler without splitting inlines, or which entry reaches which module. `scripts/entry-cost.ts` measures those from `dist`, as structure and not as bytes. It does not change D354: there is still no byte, millisecond, or type-cost ceiling, and no existing size gate is moved, raised, or removed. No file under `src/` changed.

**The graph.** Nodes are the `.js` files under `dist`. An edge is a static `import ... from`, `export ... from`, or a bare `import "x"`, read from the Oxc AST. A dynamic `import()` is not an edge. The entries are derived from the `package.json` exports map, one per non-`types` condition, so `okmodel/pg` and its `workerd` file are two entries and a new export is picked up with no edit. Shared chunks are named by content hash, so a path cannot go in a committed file. A chunk is named by the first source module in its `// src/...` markers, which Bun writes into each chunk (`shared/contracts/catalog/plan-order`). A module sits in one chunk, so the name changes only when that module moves or an earlier-sorting module joins the chunk. A chunk with no marker is a barrel and is named by its export names and a digest of its text with the hashes masked. Two builds and two runs write the same files byte for byte.

**Four gates**, all in `tests/fixtures/entry-cost/`. A person edits `forbidden-modules.txt` and `known-violations.txt`. `bun ./scripts/entry-cost.ts update` writes the other four files and never those two.

1. *File set.* `entries.txt` lists the files and bytes of every entry's closure. An entry that gains a file fails, and so does an entry the file does not know. A file lost or a byte count changed is reported and does not fail.
2. *Forbidden modules.* `forbidden-modules.txt` names the source modules or directories a runtime entry must not reach, one reason per line: `src/tooling/`, `src/dialects/pg/ddl.ts`, `src/contracts/catalog/plan-order.ts`, `src/contracts/catalog/document.ts`. `okmodel/migrate` and `okmodel/testing` are exempt. `known-violations.txt` lists today's violations with the reason `removed by S1`. A violation not on the list fails, and so does a listed one that no longer occurs, so the step that fixes the cause has to empty the list.
3. *Featureless load list.* A PGlite app in memory runs connect, insert, one, update, and delete with no feature, and the files it loads from `dist` are recorded. On Node an ESM `load` hook records them. On Bun a runtime plugin `onLoad` does. A file that joins `featureless-node.txt` or `featureless-bun.txt` fails with a message that a decision is needed. A dynamic `import()` the app runs is a load, so it counts here although it is not a static edge. A runtime that is not installed is a note, and a failure when `CI` is set.
4. *Dialect-free runtime files.* `dialect-free.txt` lists the `src/runtime` files whose static value-import closure reaches no file under `src/dialects/`. `import type`, `export type`, and `import()` are not edges. A listed file that gains a path fails and prints the chain. Nothing moves in this step.

**Measured** on `2bcb8cdb` (after #804), unminified `dist`, Node 22.23.5 and Bun 1.4.4:

| | Measured | The audit |
| --- | --- | --- |
| `okmodel/pg` | 48 files, 426.1 KiB | 48 files, 426 KiB |
| Featureless load list, Node and Bun | 72 files, 614,242 bytes, the same files on both | about 72 files, 614 KB |
| Single-file connect bundle | 511,016 min, 159,293 gzip | 511,016 / 159,293 |
| Dialect-free runtime files | 43 of 118 | 43 |
| Import edges bringing 40 KiB or more | 46 reachable from a public entry, 164 in all of `dist` | 144 |

The first three match the audit, which was measured before #804. The last does not, and its definition is not in the repository: here an edge's weight is the bytes of the target's closure that the importer reaches through no other path. The 164 includes the CLI graph. All 40 entries together load 818 files and 8,247.2 KiB, counted once per entry. 57 violations are known: three modules (the DDL renderer, the plan order, the catalog document) across 19 entries. `okmodel/pg/pglite`, `postgresjs`, `bun`, `neon`, `pg`, the root, `ids`, `safety`, and `session` reach none of them. No runtime entry reaches `src/tooling/`. `okmodel/pg/catalog` and the `workerd` file hold the catalog compiler and may need an exemption with a reason, not a fix. S1 decides.

**Reports, not gates.** `report` prints the per-entry table against the baseline, the violations, the load list sizes, and one single-file bundle: `scripts/app-connect-bundle.ts` with `bun build --target=bun --minify`, and the 82 inlined modules (67 features) that no static import from `okmodel/pg` or `okmodel/pg/bun` and no featureless run loads. `worklist` prints the import edges that bring 40 KiB or more, with importer, target, and imported names. Neither is committed and neither fails.

**Where it runs.** `tests/package.entry-cost.test.ts` is in the `package` test group, which `test / changed` runs on every pull request after it downloads `dist`. It needs no workflow edit and no new job. The gates take about four seconds. Negative proofs are in `tests/package.entry-cost-plants.test.ts`: each plants one change in a temporary copy and expects the gate to name it. A planted static import from a runtime entry to the DDL renderer, a new file in a closure, a dialect import in a dialect-free file, and a new file in the load list each turn a gate red. A dynamic `import()` does not.

**What is not covered.** A `require()` of a CommonJS file on Node skips the ESM hook, and the app reads no `.catalog`, so that path is not traced. Bun's plugin hands the file text back to the loader, so a path Bun loads without a plugin call would be missed. The Node and Bun lists are equal, and that is the only cross-check between them. The CLI and `driver-run` are not exports and have no entry. The byte column of `entries.txt` goes stale between updates by design. A file that leaves a closure is a note, so a ratchet loosens until `update` runs.
