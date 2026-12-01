# a-closed-watch-hub-arms-no-heartbeat-and-prints-no-warning — A closed watch hub arms no heartbeat and prints no warning

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`connectHub` checked `hub.closed` only once, after `openSocket`. When `until()` resolved while the hub was still connecting or proving, `forget()` closed the hub and its socket, and `connectHub` went on: it printed "watch is polling" for a hub nobody was using, and it armed the 30 s heartbeat, which nothing clears. A live interval keeps the process open, so the docs program `until.ts` printed its output and did not exit. On main, under 8 CPU burners on 4 cores, 34 of 400 runs hung. The docs loop on Postgres 18 failed on it in CI.

Every await in `connectHub` that can span a teardown now ends in the same check: after `openSocket`, after each `listen`, and after `prove`, an attempt whose hub is closed or whose generation changed closes the socket it opened and returns. It does not warn, arm a heartbeat, or schedule a reconnect. The `catch` block does the same when the hub is closed, and `armHeart` returns on a closed hub. The heartbeat is not unref'd: an armed heartbeat on an open hub is cleared by `forget()`, and `SELF_TEST_MS` and delivery are unchanged. The PGlite socket's `close()` takes its listeners before it stops them, so a second `close()` stops none twice.

The other timers in `watch.ts` and the files it imports were audited. The throttle wait, the `every` interval, and the `until` timeout are created with no await before them and cleared on every exit. `waitUntil`, `withTimeout`, `sleep`, and the reconnect timer can outlive a closed hub, for at most 0.8 s, 10 s, the throttle, and 5.1 s, and each ends by itself and does nothing when it fires. They are not this defect and are unchanged. A `catch` that follows a lost socket (the generation changed, the hub still open) still schedules a second reconnect beside the one `lose()` made. That is separate and unchanged.
