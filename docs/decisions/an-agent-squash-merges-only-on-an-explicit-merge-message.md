# an-agent-squash-merges-only-on-an-explicit-merge-message — An agent squash-merges only on an explicit merge message

- **Status:** accepted
- **Area:** ci
- **Supersedes:** none

---

`AGENTS.md`, `docs/rules.md` item 15, and `.cursor/rules/project-map.mdc` said "Agents never merge and never tag". No decision file records that sentence: `docs/rules.md` cited D331 for it, and D331 settles only that Before release is manual and no workflow opens an issue. This decision is the record of the merge rule. D331 is cited for what it says and is not changed. D206 ("Merges are squash only", "Agents do not open issues") is not changed either. What changes is the agent text: an agent still opens a pull request and stops, and it never tags, but it may now squash-merge one pull request when the person says so.

The merge is a separate message after review, not a step the pull request run takes itself. A pull request run runs only the changed test groups, so the review of the pushed branch catches what the run cannot, and merging at the end of the same turn would skip that review. The message names the pull request number and the head SHA that was reviewed, for example `merge #870 at 1a2b3c4`. Two guards then apply, each read once with no polling: the pull request is open, not a draft, its head SHA equals the SHA in the message, and `mergeable` is not false; and `gate / check` concluded `success` on that SHA. A new push moves the head, so a pull request that changed after review is refused, not merged. A check that is still running or red, or a SHA that differs, ends the attempt with a report of which. The agent does not wait and does not retry.

The call is `PUT repos/omqkhafi/okmodel/pulls/<n>/merge` with `merge_method=squash`, `sha` set to the reviewed SHA so GitHub refuses a head that moved after the read, a `commit_title` of the pull request title followed by `(#<n>)`, and a `commit_message` of exactly the two trailers in `AGENTS.md` § Commits. The pull request body, which now has nine sections, never becomes the commit message, because the repository's default for a squash is the commit messages and would otherwise carry it into `main`.

Still forbidden: the auto-merge API (it is GraphQL, and the agent proxy refuses it), an admin or bypass merge, GraphQL, and `curl` with a token. A refused call is reported with its status code and response text and nothing else is changed. After a merge the agent reports the merge commit SHA and stops: it does not fix `main`, dispatch a workflow, or open a follow-up pull request, and a red `main` gets a separate small fix prompt from the person. A release pull request (one that bumps the version or edits `changelog.md`) is never merged by an agent. Tagging, publishing, `bun run bump release`, `bun run bump next --publish`, and a release dispatch beyond `/release X` stay as the Merge flow text says. No workflow, script, test, or public API changes.
