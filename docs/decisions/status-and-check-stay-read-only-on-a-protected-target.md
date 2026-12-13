# status-and-check-stay-read-only-on-a-protected-target — Status and check stay read-only on a protected target

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`okm migrate status` and `okm check` read a protected target without a flag (D100). A first version of the class guard made both fail with OKM1850 when a contract or unclassified step was pending, which left no way to read the state of `prod` while a contract migration waited, and which changed exit codes that 0.11.2 had: `status` printed `behind by contract` and exited 0, and `check` printed the drift and exited 1 (OKM1520). Only `apply` and `push` refuse.

Both commands keep their 0.11.2 output and exit code and add one line after it: `note: apply is refused here:` and the message `apply` gives for that target, from one function (`protectedRefusal`), so the two cannot differ. `status --json` keeps `ok: true` and exit 0, and `data` gains `applyRefusals`, one `{ target, code, message }` for each target where apply is refused. The field is absent when there is none. The programmatic `status()` returns the same code and message as `applyRefusal` on the target's row. `check` under `--json` is unchanged; its note is a human line. When `check` fails, the note is written to stderr before the failure.

The same change reads the class of a step from every statement of its SQL, and an `ALTER TABLE` from every top-level comma-separated action, with the planner's own kind table. `drop` followed by anything but `constraint` is a column drop with or without `column`, so `add column x integer, drop column note` and `drop note` are contract, and OKM1512 uses the same recogniser. A statement that no kind matches and that starts with `delete` or `truncate` is unclassified. A `DO` block and dynamic SQL are not read, and the docs say so. The class stored on the step stays the file's line, so `okm migrate verify` still sees a hand edit.
