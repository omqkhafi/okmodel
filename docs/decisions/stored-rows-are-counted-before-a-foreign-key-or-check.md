# stored-rows-are-counted-before-a-foreign-key-or-check — Stored rows are counted before a foreign key or check validates

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

A foreign key or check that validates stored rows (a constraint added without `NOT VALID`, or a `VALIDATE CONSTRAINT`) is counted the way a required column is (D333, D334). `okm migrate plan`, `okm generate`, and `okm migrate apply` read the target once, read only, with `statement_timeout` 2s, and ask for the rows the constraint would reject: for a foreign key the rows whose non-null key has no row in the parent, for a check the rows where the expression is false. The count is bounded at 10,000. Up to 20 sample keys come with it: the foreign key's own columns with a row count each, or the primary key of the table for a check. No other column value is read or printed.

- **Plan** prints the count and the keys on the validating step's lock line.
- **Generate** refuses a constraint with rows that fail it as OKM1560, lists the keys, and writes nothing. `--ack CODE=reason` still passes it (the reason is the person's promise to clean the rows before apply), and on a terminal the question carries the count. A constraint no stored row fails needs no promise: generate writes `-- okm-allow CODE: checked at okm generate: no stored row fails it`, so a file that lint would flag applies, and the line says what was counted rather than what was promised.
- **Apply** counts again before the first step and stops with OKM1560 and `Nothing was changed.` while any pending constraint has failing rows, listing every constraint and key. An existing `-- okm-allow` line does not skip it: `VALIDATE` would fail on those rows.
- **A count that does not finish** is `unknown`. Nothing refuses on it. The plan says the count is unknown and the acknowledgement is asked for as before.

A constraint is left uncounted when an earlier step of the same run writes one of its tables (the rows are not the ones stored now), when a table or parent it needs does not exist yet, for `MATCH FULL` and `PERIOD` keys, and for the planner's temporary `col IS NOT NULL` check (OKM1525 counts those rows).

The temporary NOT NULL check has its own step kind, `add-not-null-check`, class contract. Once it exists the running version's insert of a NULL fails, which is the definition of contract. Every other `add-constraint` keeps `expand`.

The foreign key add step's lock line names both tables: `SHARE ROW EXCLUSIVE on "public"."orders"; SHARE ROW EXCLUSIVE on "public"."customers"`. The `--fill` refusal for a column that does not become required says the migration does not make it required, because the answer depends on the catalog diff and not on rows.

Reason: a promise written into the file forever, and a failure late at `VALIDATE` naming one key, told the person nothing the database could not have counted first. The probe is advisory where it cannot answer and a refusal where it can.
