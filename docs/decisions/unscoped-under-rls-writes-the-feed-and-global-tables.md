# unscoped-under-rls-writes-the-feed-and-global-tables — Unscoped under RLS writes the feed and global tables

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

The wrapper refused a write on `unscoped()` by the text of the statement, so the lease insert that starts every feed pass was OKM1701, and a named watch on `unscoped()` under `rlsTenancy` never ran. The feed tables hold no tenant rows and have no policy, and a `global()` table has no tenant to protect: the root client writes it under `rlsTenancy` already. The library now says what a statement writes instead of the wrapper guessing. `ownPool` gives a pool without the text check to the feed's own statements, and to a typed write after its tables are vetted; no user text reaches it. A typed write that names a tenant table, nested or by a cascade, is OKM1701 before anything is sent, and an `unscoped: false` table is OKM1703. Raw text that writes stays refused: the client cannot tell which tables it touches, and a policy makes an update of a tenant table change no rows without a word. Allowing the feed by table name in the text was rejected for that reason. A cascade that the database itself runs from a global row is not seen by the client, as for the root client.

A named watch whose pass cannot start, on a refusal of the library or a missing right on a feed table, ends the subscription before the handler runs: `run()` rejects, as for OKM1935, because trying again cannot help.
