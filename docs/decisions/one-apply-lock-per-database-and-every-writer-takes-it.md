# one-apply-lock-per-database-and-every-writer-takes-it — One apply lock per database and every writer takes it

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

This narrows the per-target advisory lock sentence of D103 and leaves the rest of that decision standing. D103 says apply holds a session advisory lock per target and a second apply fails OKM1522. Advisory locks are already per database, so two target names for one database were two keys and two applies could run together. The key is now `okm` for the database, with no target name in it. Apply, push, baseline, and resolve take that key. Seed, roles apply, and partitions maintain take it too and refuse with OKM1522 while it is held. The message names the holder when `application_name` is an okm command. The session name stays `okm apply` (D337); the sentence says `okm migrate apply`, which is also what push reports, because push uses that session name. A name that is empty or does not start with `okm` is "Another command holds the apply lock for this database." The lock is a session lock, so it drops when the holder disconnects. A command that refuses does not keep the lock. No command that takes the lock calls another one that takes it on a second connection: push's introspect connection does not lock, and `ensurePartitionWindow` runs after apply has released the lock, so it does not lock again. D336 is the lock-wait of a step, not this key, and is unchanged.
