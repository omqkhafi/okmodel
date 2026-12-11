# planner-apply-and-catalog-rules-from-the-second-qa-round — Planner, apply, and catalog rules from the second QA round

- **Status:** accepted
- **Area:** tooling, dialects, runtime
- **Supersedes:** none

---

The second QA round found twelve defects that the closed loop missed, because it only ran `generate init` on an empty database. The loop now has an evolution mode: v1 applied with rows in it, then v2, `generate`, `migrate apply`, `check`, `migrate verify`, `pull` into an empty directory, and `check` on the pulled project. Each rule below is proved that way.

An exclusion constraint has no `NOT VALID` form, so it is added by one blocking statement behind the OKM1922 overlap pre-check. The probe projects each element and applies the predicate inside its own subquery and rewrites no SQL. A partitioned parent has relkind `p`, so every catalog read that must see a table reads `r` and `p`; children carry no RLS and the docs say so. A change that only the stored catalog holds, a partition rule or an array rank, writes a migration with no SQL steps; apply runs it as one recorded marker step so `okm_meta` follows the schema, and the replay treats the children a rule declares as present. The window pass and `okm partitions maintain` never run on a table that is not partitioned in the database; they stop with OKM1520 that names `okm generate`. Every ledger statement, read and write, names the catalog schema, `public` included, and the old placement gets no migration. The view scratch schema is dropped in a `finally`, skips routines a type owns, and a leftover is removed only when it carries okm's schema comment. An enum label removal or reorder drops the default, changes the type, and sets the default again in one `ALTER TABLE`. A column type change that PostgreSQL makes without a rewrite (varchar widening, varchar to text, numeric precision at one scale, timestamp and time precision) is a plain `ALTER COLUMN TYPE` that keeps plain indexes and unique keys and needs no allow. An array compares by element type and ignores the rank. A column default is compared as the server prints it, reprinted on a temporary table like checks and index predicates.
