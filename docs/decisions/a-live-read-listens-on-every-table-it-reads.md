# a-live-read-listens-on-every-table-it-reads — A live read listens on every table it reads

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A live read, `db.<table>.watch({ query }, handler)` and `until`, registers on the channel of every table its statement reads: its own table, every include at every depth, morph targets, `has`, `none`, and `every` filter targets, and computed subqueries. Before, it listened on its own table only, so a change on an included table waited for `maxLag` while `state` said `"push"`.

The tables come from the compiled statement, not from a second parser of the options. The subscription calls the read's own `.sql()`, which goes through the plan cache with scope, policies, and limits applied, and `statementTables` (`src/runtime/watch-tables.ts`) reads the `from`, `join`, and `, "name" alias` positions, the only places the planner writes a table. A table the planner learns to emit later is in the list with no change here. Both `watch` and `until` open the same subscription, so they share the one function.

Every channel of a subscription calls one wake. The notifications of one commit reach the socket together, so they are coalesced to one wake and one run. A scoped read keeps its token rule per table: each registration carries the tenant token of its own table.

A table with no push, no `watch()` or `watch({ notify: false })`, does not refuse the read. The read polls for that part: `state` is `"poll"`, and one warning per subscription names the table and the fix, `watch: watch()` on it. The read's own table with `notify: false` is the caller's explicit choice and does not warn.

Not covered: a read whose own table has `notify: false` opens no listen connection, so its included tables with push are not listened on either.
