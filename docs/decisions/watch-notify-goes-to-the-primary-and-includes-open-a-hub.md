# watch-notify-goes-to-the-primary-and-includes-open-a-hub — Watch notify goes to the primary and includes open a hub

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

The delivery self-test and `explainDelivery` send `select pg_notify($1, '')` with `{ route: "primary" }`. The router classes that text as a read, so it went to a standby, failed with 25006, ran again on the primary, and raised the session watermark. With `Fallback.error` on a topology, watch stayed in poll for good.

`db.statements()` on a topology sums the counters of every endpoint, with `mode` `named` when any endpoint names and the worst `breaker`. The routed pool exposes `report` only. It does not expose `feature`, so Bun.sql with a topology and `named()` is still refused.

A view over an unlogged table is marked `unlogged` when it installs, directly or through another view, so a topology reads it on the primary with `fallback:unlogged`. A view made by hand is unknown to the schema: the router sends it to a standby once, and a `0A000` refusal puts its statement text in a set of 256, oldest dropped first, so the next read goes to the primary.

This replaces the last paragraph of decision:a-live-read-listens-on-every-table-it-reads. A live read whose own table has `notify: false` opens its hub late, when an included table pushes, and listens on that channel. The own table stays in the polled list, so `state` is `"poll"`. With no pushing table, no hub opens.
