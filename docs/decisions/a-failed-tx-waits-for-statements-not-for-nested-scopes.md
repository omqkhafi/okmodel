# a-failed-tx-waits-for-statements-not-for-nested-scopes — A failed tx waits for statements, not for nested scopes

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Since #893 a failed `tx()` kept its connection and every row lock until a sibling nested `tx()` callback finished. `nested()` held the enclosing gate for the whole `savepoint()` call, and the failure path (`ROLLBACK`, `ROLLBACK TO SAVEPOINT`) waited for the gate to be idle, which counted that hold. `Promise.all([rejectAfter(10), tx.tx(async (t) => { await t.items.find(); await sleep(2000); })])` rejected after about 2,005 ms on postgres.js, node-postgres, Bun.sql, and PGlite. v0.12.0 took 11 to 37 ms. A plain sibling without a nested `tx()` took 12 ms.

What was chosen. The gate counts statements handed to the driver apart from the nested scopes still open under it (`Gate.begin` and `end` against `nest` and `unnest`).

- The failure path waits for statements only (`gate.idle(false)`). A statement in flight is waited for as before, so `ROLLBACK` cannot pass one the driver has not written yet. A nested callback that has no statement running is not waited for.
- The success path (`settleScope`, before `COMMIT` and `RELEASE SAVEPOINT`) waits for both (`gate.idle(true)`), as before.
- A scope's failure path sets `over` on its gate before it waits. A nested scope under an `over` gate, or a scope whose transaction is done, sends neither `RELEASE SAVEPOINT` nor `ROLLBACK TO SAVEPOINT`. The connection may serve another caller by then, and a stray `RELEASE` there would abort that caller's transaction. A callback that returns after that rejects with the finished refusal that was already there. A callback that throws rejects with its own error. A statement on its client is refused by the closed gate, as before. A new savepoint checks the same condition again after its waits, before it sends `SAVEPOINT`.

No option, key, or error kind is new. Proved on postgres.js, node-postgres, Bun.sql, and PGlite in `tests/tx-nested-ending-pg.test.ts`: the probe rejects in under 100 ms, a statement the nested callback issues afterwards is refused, and no savepoint statement reaches a connection a following `tx()` holds on a pool of one.
