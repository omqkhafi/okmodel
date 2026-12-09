# a-partition-has-one-level-of-sub-partitions — A partition has one level of sub-partitions

- **Status:** accepted
- **Area:** dialects, tooling
- **Supersedes:** none

---

An entry of an explicit `partitions` map may carry its own `partition` and `partitions`. The nested value is compiled by the same `partition()` code, so typed bounds, the overlap check, and the early refusals apply at both levels. Grandchildren are named `{table}_{suffix}_{suffix}`. A third level is OKM1932, and so is a managed `every` rule or a hash or external sub-partition. The primary key has to hold the key columns of both levels, or the schema is OKM1932 before any SQL.

The plan creates a sub-partitioned child as a `partition of ... partition by ...` with its grandchildren. Into a live parent, the child is built standalone, its grandchildren are created `partition of` it, and it is attached with no check. A grandchild missing from a live child is a plain create. Any other change inside an existing sub-partition (a plain child declared with sub-partitions, a sub-partition declared plain, another method or key, a grandchild whose bound changed) is OKM1932 with a fix line. No step rewrites a partition in place, and no step drops one.

`okm pull` writes a sub-partitioned table as the nested map. When a sub-partition cannot be written that way, the table's children are written as `children: "external"` and the report names it. `okm partitions maintain` keeps the declared grandchildren when it compares, so the window never plans one.
