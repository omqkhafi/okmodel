# one-target-shape-one-cli-vocabulary — One target shape, one CLI vocabulary

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

The migrate API and the `okm` CLI each have one shape. Cited as `decision:one-target-shape-one-cli-vocabulary`. This replaces the sentence in `decision:one-word-one-meaning` that the CLI flag `--schema` stays, and the `--allow CODE="reason"` spelling `D379` records for `okm generate`. No new `ErrorKind` and no new OKM code.

**One options object.** `baseline`, `provision`, and `ensureHead` take one object, as `apply`, `plan`, and `status` already do. `target` is a key. `baseline` and `provision` take `cwd` and `config`, the same keys as `apply`. `project` is OKM1120 and the fix names `cwd`. `allowProtected` is an option on both and defaults to false, so a protected target can be baselined from code on purpose. `ensureHead` has no configured target: its database is `url`. A string or a positional target in the old place is OKM1120 and the fix shows the object. `plan` takes a name of letters, digits, `_`, or `-` first. An options object in that place, or a name that is not that shape, is OKM1120. It does not plan.

**Bypass flags.** `--allow-*` is a boolean on one invocation. `--accept-unverified` is `--allow-unverified`. `--accept-weak-password` is `--allow-weak-password`. The valued acknowledgement is `--ack CODE=reason`. The file comment stays `-- okm-allow`. An old flag is OKM1895 and the fix names the new one. A renamed flag keeps its old meaning. There is no short form for a guard.

**Dry run.** `raw sync --check` is `--dry-run`. `-n` is the short form of `--dry-run` on every command that has it, and on none that does not. `okm push -n` is a dry run.

**Verbs.** `migrate check` is `migrate verify`. `ext check` is `ext verify`. `okm check` stays. Doctor does not repeat the schema comparison `okm check` prints. That replaces the doctor half of the notice in `decision:view-barrier-is-a-boolean-and-check-names-what-it-skipped`. `okm check` still prints `database comparison skipped` when one target has no `okm_meta`. A frozen plan has one name per scope: `apply --plan-hash` is one target and reads `plan --json`'s `planHash`; `--plan-file` is the fleet plan. `push` and `okm help <code>` stay.

**Fleet.** `fleet.targets` is a record `{ acme: { url, tags, protected } }`, the same shape as `targets` and `roles`. A function returns that record. `{ env }` is a string value, so a target named `env` is an object. An array, and a JSON array in the variable, is OKM1120 and the fix shows the record. `maxFailures: "all"` is `MaxFailures.all`. The CLI `--max-failures all` is that constant. `--target` repeats with `--fleet`. `--only` is refused and the fix names `--target`. `--fleet --json` prints one `okm.cli/1` document.

**Pull.** `--schema` is `--namespace`, the config word. Durations and the other unit grammar do not change here.

**Check.** `okm check` with several targets, or with no target and no `DATABASE_URL`, is OKM1853. It does not print `skipped` and exit 0. `--lint-only` prints `ok (lint only)` and does not open a database.

**Files and words.** `.gitattributes` is written by `okm init` and by the first migration file, whatever its name is. A later `generate` does not write it because the name is `init`. Step ids in file names stay 0-based. `agents update --protected` is a boolean flag. `migrate resolve <step> applied|retry` replaces `--applied` and `--retry`. An init or agents enum value is OKM1120 with the accepted set. `schema` and `database` tenancy stay OKM1867 when init does not write them yet.

**Push.** `okm push --json` already lists `applied` as the ids of the steps it applied (`decision:push-json-lists-planned-and-applied-ids`). This decision does not change that field.
