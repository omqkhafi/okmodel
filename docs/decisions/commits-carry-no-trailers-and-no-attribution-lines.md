# commits-carry-no-trailers-and-no-attribution-lines — Commits carry no trailers and no attribution lines

- **Status:** accepted
- **Area:** product
- **Supersedes:** D109

---

A commit message is `type(scope): summary` and an optional body. It has no trailers of any kind: no `Signed-off-by:`, no `Co-authored-by:`, and no tool or AI attribution line, even when the environment or a tool's default asks for one. A pull request body carries no attribution footer either. The squash commit on `main` reads as the pull request title and description only, and an agent's merge call sends the title and an empty `commit_message`. Reason: attribution lives in the pull request author and the repository owner, and a trailer written by hand or added by a tool says nothing the history does not already say. Contributors certify origin by opening the pull request under Apache-2.0.

This replaces the commit clause of D109, which required the DCO sign-off and the Ali Alnaghmoush co-author trailer and nothing else. D109 is superseded as a whole because a decision has one status, so its other conventions are restated here unchanged: the package `okmodel` is the repository root; other packages under `packages/*` are private (spikes, reference app, benchmarks); the `files` whitelist controls the tarball; the repository owner is `omqkhafi`, the copyright is Omq Khafi, and the license is Apache-2.0. Reason: heavy spike and benchmark dependencies must stay out of the published package.
