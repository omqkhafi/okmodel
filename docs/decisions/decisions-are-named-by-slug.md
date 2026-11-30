# decisions-are-named-by-slug — Decisions are named by slug

- **Status:** accepted
- **Area:** docs
- **Supersedes:** none

---

A new decision is `docs/decisions/<slug>.md`, with no number. The slug is the title in kebab-case, at most 60 characters, and the heading repeats it. Numbered decisions, D1 to D380, keep their files and their citations. Parallel pull requests each took the next number, so every one of them collided and `docs:check` rejected the gap a rebase left. A slug cannot collide unless two decisions have the same title, and then git reports the file. A decision is cited as `D###` or as `decision:<slug>`, in docs, in code comments, and in tests. `docs:check` fails when two decisions share an id, when a file name is neither form, when a slug is not the one its title derives, and when a citation has no file. Numbers may have gaps. `docs/decisions/INDEX.md` is generated at check time and is not committed, because a committed index conflicts on every pull request that adds a decision. The command that printed the next free number and the rebase steps for the old single file are removed.
