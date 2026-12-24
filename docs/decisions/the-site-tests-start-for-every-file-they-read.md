# the-site-tests-start-for-every-file-they-read — The site tests start for every file they read

- **Status:** accepted
- **Area:** ci
- **Supersedes:** none

---

The site tests moved into `gate / check` behind `site/`, `src/tooling`, `src/dialects`, and `exports`. They also read the README, the changelog, `package.json`, `docs/`, `schemas/cli-1`, a skill, and more of `src/`. A pull request that changed only one of those could break a site test and stay green.

`scripts/site-reads.ts` lists what the tests read outside `site/`, and the plan starts `site / tests` for it. `site/lib/site-reads-preload.ts` records the `node:fs` reads and loaded modules of `bun run test` and fails the run on a read the list lacks, or on an entry nothing reads. A source scan would miss a path built at run time. A read in a child process is not recorded.

`docs code` has its own plan key: `src/`, the handbook pages, the check, the readme examples it leaves out, and `exports`. A changelog or README change builds no package for it.

`docs/decisions/` leaves `STARTS_NOTHING`, since the URL test reads it, and starts the site tests alone. The tarball does not hold it, nor the changelog, so neither starts the pack check. `version`, `description`, and `license` start the site tests. This changes those parts of `decision:an-optional-job-starts-only-for-what-can-change-its-result`.
