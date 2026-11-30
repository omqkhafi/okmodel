# local-test-reruns-cache-passes-and-the-final-pass-is-not — Local test reruns cache passes and the final pass is not

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

A fix round used to pay the full price of a run again after every failure: the docs loop is 600+ programs per PostgreSQL major, and a Postgres shard takes minutes. Three local tools now start from what failed. `bun run test:resume` runs the files that failed last time first, with `--bail`, then `bun test --changed=<green tree>`. The green tree is a commit object of the working tree, built in a temporary index at the last full green run, with no ref and no stash. The docs loop keeps a pass per program in `.cache/docs-loop/<major>.json`, and `OKM_DOCS_FAILED=1` runs only the programs that failed. `postgres-suite.ts --failed` reruns the recorded failures of one major and shard.

What is cached is a pass of one docs program, valid for one key: the program, its output fences, the content of `src/`, `packages/harness/`, the loop's own import closure, `package.json` and the lockfile, the server version, the pgvector image when used, and the Bun version. Content is hashed, never mtimes, so a change in any one `src` file drops every entry. What is never cached is a failure, a refusal, a skip, and any pass of a whole test run. A resume pass prints that it is not a full pass and records nothing. `--changed` follows the import graph, so a file a test reads at run time is not seen by it. Bun also counts every untracked file as changed.

The pass before a push is uncached: `bun run test:resume --all`, `OKM_DOCS_CACHE=0`, and the Postgres suite without `--failed`. A cache can only say a result was true for the same inputs, and the key cannot list every input. CI is the authority, and with `CI` set none of these tools reads or writes state.

Postgres majors are not run at the same time. They share the compose project, the container names that three tests address, and fixed ports, so a second major replaces the running topology. `test:majors` was not built for that reason.
