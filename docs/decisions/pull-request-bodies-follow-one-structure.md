# pull-request-bodies-follow-one-structure — Pull request bodies follow one structure

- **Status:** accepted
- **Area:** docs
- **Supersedes:** none

---

The pull request template was `## Summary` and `## Test plan` with one checkbox, so a body said that something changed and not what, why, or how it was checked, and a reader had to open the diff or the chat. Every body, small or large, now has nine sections in this order: Summary, Changes, Examples, Decisions, Measurements, Tests, Not done and follow-ups, Release notes, Reviewer notes. `.github/pull_request_template.md` is the rule. It holds a short comment under each heading, so an agent fills it in and a person sees what each part is for.

Changes has one `### n. <item>` per item of the brief and a code block, before and after, for every user-visible change. Examples holds runnable usage with its output. Decisions lists new decision files by slug and every deviation from the brief with the reason. Measurements is a table of before, after, and delta, with the command and the sample size, and is left out when nothing was measured. Tests says what each new test proves, what ran and its result, and what did not run and why. Release notes is one user-visible line per change, ready for the changelog, or "none". A one-line change still gets Summary, Changes with a code block, and Tests.

The body is written once, after the last push, because a body edit does not rerun `gate / check` and an early body goes stale. The report to the person stays at most 40 lines and links to the body for the detail. Nothing reads the body or the template: `scripts/pr-lint.ts` checks the title only (`docs/github.md`), and the one test that names the template path only checks that a change under `.github/` is exempt from the release guard. The section names are not enforced by any check. No workflow, script, or test changes.
