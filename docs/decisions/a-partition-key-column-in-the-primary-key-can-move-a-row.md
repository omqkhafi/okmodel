# a-partition-key-column-in-the-primary-key-can-move-a-row — A partition-key column in the primary key can move a row

- **Status:** accepted
- **Area:** runtime, dialects
- **Supersedes:** none

---

`update` refused every primary-key column with OKM1190, so a row could not change the partition it lives in even though PostgreSQL moves it (a delete in the old child and an insert in the new one). `update` now allows a column that is in the primary key and in the partition key, when `where` pins that column's current value by equality or a bare value. Without it the call is OKM1190 `Moving a row needs its current occurredAt in where.` Another primary-key column stays OKM1190 and the message names the reason. A table with no primary key, or a partition column outside it, is unchanged. `onConflict.update` that names a partition-key column stays refused before any SQL, because the server answers `0A000`. There is no `move()` verb.

The runtime must not import the partition feature, so the fact travels as data: the compiled column carries `move: true` when it is in both keys, and `primaryKeyReason` in `src/dialects/pg/misuse.ts`, a module the featureless startup already loads, words the refusal from the table's `partitionKey` and that flag. `guardUpdate` stays true for such a column. The move rule runs only in the branch that threw OKM1190 before, so the hot write path and the featureless startup graph gain no work and no import.

The server does the move, so a concurrent writer on the same row can get `40001`. That is the existing `serialization` kind, and `tx({ retry })` runs the callback again. A foreign key without `ON UPDATE CASCADE` is the server's refusal and is not re-worded. A row that fits no partition is 23514 `no_partition`: the summary names the key and the value, and the fix names `okm partitions maintain`. The change feed shows the move as a delete of the old key and an update of the new key.
