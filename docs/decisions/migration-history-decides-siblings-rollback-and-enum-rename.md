# migration-history-decides-siblings-rollback-and-enum-rename — Migration history decides siblings, rollback, and enum rename

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`okm_history` is read in apply order everywhere, and what it says decides every question about which migration file ran. A rename of one enum label is a catalog change, not a type swap. Both rest on the same rule: a plan or a refusal states what the target holds, read from the target, and does not guess from file names.

**One order.** `src/runtime/history-order.ts` holds the one `ORDER BY` for `okm_history`: the migration id with a `provisioned@` or `baselined@` prefix removed, then `step_index`, then the full id. The app's connect check and `okm migrate status` both use it. Ordering by the raw id put `provisioned@0001_init` after `0002_add_display_name`, so release 1 read a database that release 2 had expanded as behind it and threw OKM1520. The mark now sorts where the file it stands for sorts. The `okm_history` columns and the migration file format are unchanged.

**Siblings.** Two files with one number are OKM1548. The file to keep is the one the target's history shows as run, and the message says on which target. With no history it is the first by name. When each file ran on a different target, the message says so and deletes neither: those targets need one history, by a forward migration written by hand. A database provisioned from one sibling's head never ran the other, so apply refuses it with OKM1548, names both files, and applies nothing. A `provisioned@<id>` or `baselined@<id>` whose id is no file is OKM1951 when a pending file has that number or an earlier one, so apply never replays `0001` on a database that already has its objects. A pending file with a later number is the next migration after the mark, and apply runs it. After merging two generate branches the author makes `schema.ts` declare both changes and runs `okm build`.

**Enum labels.** A one-for-one `--replace table.column.old=new` with every other label in place plans `ALTER TYPE ... RENAME VALUE`. It takes no table lock, rewrites no row, and keeps the rows under the new name. A replace into a label that already exists keeps the type swap, and its cast maps the removed label to the existing one while the column changes type, because the old type cannot hold the new label and no update can run first. The OKM1513 text on a replace plan says the plan already moves the columns and that the drop is acknowledged with `--allow OKM1513=<reason>`.

**Lock labels.** `create-enum` is `AccessShareLock on the new type, no table lock` and `add-enum-value` and the rename are `ExclusiveLock on the type, no table lock`. `tests/enum-rename-pg.test.ts` reads `pg_locks` during each step and compares. Twenty-eight plan goldens changed only in that label.

**Required column.** A new NOT NULL column on an empty table, or on a target that did not answer, writes the safe plan (add nullable, check `NOT VALID`, validate, set not null, drop the check) without a fill, so the file also works on a shared target that has rows. Apply stops before changing anything while a row is left empty. The `--fill` plan labels its last step `kind: set-not-null`, class contract, the same as the manual path. OKM1525 names `--fill` and a constant `.default()`, and `okm generate` no longer suggests `--allow OKM1525` for an added column; the override stays valid.

**Messages.** `okm migrate rollback`, `down`, and `undo` print `There is no down migration.` and the recovery, and exit as an unknown command does. A step that fails on rows (23505, 23514, 23502, 23503) says to repair the rows and apply again. A statement timeout names `--statement-timeout`. `okm_steps.error_code` stores the mapped kind, such as `unique`. The apply lock give-up has its own code, OKM1952, and keeps `retryable: true`, the holder lines, and its category.

Not changed: catalog hashes, generated SQL other than the enum rename and the empty-target add-column plan, the `okm_history` format, the migration file format, and any `okmodel/*` export.

Proved on real PostgreSQL 17 in `tests/migration-history-order-pg.test.ts`, `tests/sibling-state-pg.test.ts`, `tests/enum-rename-pg.test.ts`, `tests/required-column-empty-target-pg.test.ts`, `tests/step-failure-pg.test.ts`, and `tests/lock-wait-pg.test.ts`. Majors 15, 16, and 19 were not run here.
