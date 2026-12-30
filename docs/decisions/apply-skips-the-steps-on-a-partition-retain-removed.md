# apply-skips-the-steps-on-a-partition-retain-removed — Apply skips the steps on a partition retain removed

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`okm partitions maintain` wrote a `retired:<child>` row to `okm_meta` for `then: "detach"` only (D379). After a drop, `okm check` asked for the partition again, and the first key change stopped at `relation ... does not exist`. After a detach, a key change built the key on the detached table too, and the next change stopped at `already exists`, because `drop constraint` on the parent reaches attached partitions only.

Both actions now write the row before the detach. For a drop the bound in the row starts with `drop: ` until the table is dropped, and the transaction that drops the table removes that mark. A run that stopped after the detach is finished by the next one, and a table that a person creates later under the same name is never dropped.

The migration file does not change, because one file runs on databases that disagree about which partitions are left. Apply reads the statement of each step instead (`keyStepTarget`), so a file 0.12.4 wrote works too. A step is skipped and recorded as done when the one table or index it acts on belongs to a child that has a row and is not attached now. A statement that does anything else on that table, such as `add column`, `rename`, or `drop table`, runs. A child that has a row and is still attached is a partition, and its steps run. A detached table keeps the keys it had when it left.

A database where 0.12.4 dropped partitions has no rows, and looks the same as one where a person dropped them. OKM does not guess: `check`, `push`, `doctor`, and the apply that stops name `okm partitions maintain <table> --record-dropped`, and that flag records the declared partitions that are past `retain`, have no table, and have no row. A missing partition inside `retain` is never recorded.
