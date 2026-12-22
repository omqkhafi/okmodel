# a-pass-writes-the-lease-row-only-near-expiry — A pass writes the lease row only near expiry

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Amends `decision:feed-lease-is-a-fenced-row` on what a pass writes.

**The problem.** Every pass upserted and committed the lease row, although its holder had almost the whole lease left. An idle pass wrote about 171 bytes of WAL and waited for it to flush, and was slower than in 0.12.2.

**Read while fresh.** A process that wrote the row less than a third of the lease ago starts a pass with one `select`, which returns the cursor when the row still names this holder with more than two thirds left. It writes nothing. Otherwise, and when that returns no row, the pass runs the upsert, with the take, takeover, and epoch rules unchanged.

**Why two statements and not one.** A single statement with both branches was built and measured. Unnamed statements are planned on every call, and it cost about 450 µs against 250 µs for the plain read. The holding pass still sends one statement. The process's own clock only picks which statement goes first; the server's `until` decides.

**Unchanged.** The cursor moves only under the fence, and that statement still extends `until`, so a pass that delivers writes the lease row in the same commit as the cursor. The renewal timer is unchanged.
