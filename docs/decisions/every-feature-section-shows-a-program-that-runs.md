# every-feature-section-shows-a-program-that-runs — Every feature section shows a program that runs

- **Status:** accepted
- **Area:** docs
- **Supersedes:** none

---

A handbook heading that names a registry feature, or an option, parameter, flag, config key, builder method, operator, hook, or error a reader can write or run, has five parts: what it is and when to use it in two to four specific sentences, a program that runs, what okm does with it as an output a test compares, a table of the options the code accepts, and the error code or lint rule that fires. A part with nothing true to say is left out. A short section is fine and an empty one is not.

`scripts/docs-sections.ts` is the gate, and `bun run docs:check` runs it. For every heading with a `[feature="key"]` marker, the text up to the next heading of any level has at least 40 words of prose outside code and at least one fence that holds an anchor of the feature. The anchor is the last segment of the registry key or the words of the heading, split at capitals and punctuation, found next to each other in the fence's identifiers. A key whose program does not spell its own name, such as `index.partial` written as `.where()`, has an entry in `ANCHOR_OVERRIDES` with a written reason. That table is the only exemption. A section cannot opt out, and an unused override fails. A sentence of 40 characters or more that a feature section shares with another section fails.

`tests/docs-sections.test.ts` proves the gate on the real `index.partial` section of the Indexes page, edited in memory: with its fences removed, with an unrelated program in its fence, and with its prose cut below 40 words, the gate fails each time. On the commit before this change the gate failed 127 of 155 feature sections.

The docs loop runs what the gate asks for. A complete `schema()` program goes through `generate init`, `migrate apply`, `check`, `migrate verify`, `pull`, and `check`. A text fence titled `<program>.plan.out` or `<program>.check.out` is compared with `okm migrate plan` or `okm check` for that program, and `<program>.out` with the stdout of its exported runner. A shell fence titled `<name>.sh` and a text fence `<name>.sh.out` compare a command run against the program above. A `defineConfig` snippet has to pass `okm migrate status`. A bare `roles` flag on a program fence applies its grants with the docs roles, and a refusal that the page names, at generate, apply, or check, is a pass. An output no test compares is not written by hand.

Sub-headings say what they are: `Comment on a table`, not `Table`. A renamed heading keeps its marker, and every link to its old anchor is updated in the same change.

An anchor has to be specific. `scripts/docs-sections.ts` counts, for every feature section, the share of all the handbook's fences that hold its anchor, and `tests/docs-sections.test.ts` fails above 15%, naming the key and the share. A word such as `table`, `schema`, `with`, or `as` is in a fifth to half of the fences and shows nothing about one feature. An anchor is therefore a call or option name that only that feature spells, such as `fillfactor` for `index.storage`, or several parts joined with `+` that one fence must all hold, such as `table + comment` for `comment.table`. The limit is a constant, there is no list of exempt keys, and a section that has no specific word writes one into its program: `schema.core` shows the `schema()` call read back through its `catalog`. The test also swaps the fences of the real `policies.table` and `comment.table` sections for a fence that only holds the word `table`, and the gate fails each time.

A text fence titled `<program>.out` has to be printed by its program, an exported runner with a `console.log`, so no output is typed by hand. A program that is refused only because the topology image has no pgvector runs again on the `pgvector/pgvector` image the proof tests use, with its output compared.

