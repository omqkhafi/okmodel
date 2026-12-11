# before-release-replaces-after-merge-siblings-come-first — Before release replaces After merge, siblings come first

- **Status:** accepted
- **Area:** ci, tooling
- **Supersedes:** none

---

Amends D331. **Name.** The workflow `After merge` is `Before release`. The five-major Postgres run (15 through 19, with the rest of the full test matrix) happens only before a release: by manual dispatch on the release candidate, before the release pull request is approved, and never automatically. The old name suggested it ran after every merge. `release.yml` also calls it on the release commit. Only the `name:` changed. The file keeps `after-merge.yml`, the job id `after-merge` and the concurrency group `after-merge-<sha>`, because `release.yml` calls the file by that path and names the job in its gate, and `scripts/release-workflow.ts` and the release tests pin both. A full rename is the file, those three lines of `release.yml`, and the pins together, in a change that is allowed to touch the Release workflow. The docs, rules, scripts and workflow comments say Before release; decision files and review logs keep the old name as history.

**Siblings.** `okm migrate verify` with two migration files that share a number prints the OKM1548 finding before an error about its own target, when the selected target is missing (OKM1845, exit 2), refuses the connection (`unavailable`, exit 5) or accepts it and never answers (`unavailable`, exit 5, after about 8 seconds: 3 for the optional history read and 5 for the connection). The history of that target was not read, so the finding says the keeper is not confirmed and advises deleting no file, in the words the unread-secondary case already uses. With no target configured it says no target history was read. The error that follows is thrown unchanged, so the exit code stays the target error's. `--json` keeps stdout as the envelope and carries the finding as an OKM1548 warning next to that error. A protected target, a failed scratch-schema replay and every other refusal are unchanged.

Not changed: any `okmodel/*` export, error code, option, or the shard layout and `gate / check`.

Proved on a local PostgreSQL 16 and on a local TCP server that never answers, in `tests/migrate-check-siblings.test.ts`, `scripts/ci-shard-proof.test.ts` and `tests/release-flow.test.ts`. Majors 15, 17, 18 and 19 were not run here.
