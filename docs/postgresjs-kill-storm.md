# postgres.js kill storm (B-02)

**Fixed upstream in postgres.js 4.** postgres.js 3.4.9 raised an uncaught
`TypeError` when a backend was terminated while queries ran: `connection.js`
`nextWrite` called `socket.write` after `closed()` had set `socket` to `null`.
The adapter could not stop that write, and it kept a process-level
`uncaughtException` listener for it (D294). okmodel now requires postgres.js
`^4.2.0`, which does not do this, and the listener is gone.

| Field         | Value                                                                          |
| ------------- | ------------------------------------------------------------------------------ |
| Issue         | [#363](https://github.com/omqkhafi/okmodel/issues/363) (B-02)                  |
| Driver        | [postgres.js](https://github.com/porsager/postgres) **4.2.0**                  |
| Symptom (3.x) | Uncaught `TypeError` from `nextWrite`; unhandled `CONNECTION_CLOSED` / 57P01   |
| OKModel path  | `okmodel/pg/postgresjs`                                                        |

## What the script does

`docs/postgresjs-kill-storm.mjs` uses postgres.js alone (no OKModel). Concurrent
queries run as a role, and `pg_terminate_backend` closes that role's backends
in a loop. The script counts every `uncaughtException` and `unhandledRejection`
and prints one JSON line (`crashes`, `socket`, `samples`). It exits 0 when it
saw none and 1 otherwise.

## Evidence

postgres.js 4.2.0 alone, Postgres 18 topology:

| Runtime      | Runs | Total crash events | Clean runs |
| ------------ | ---- | ------------------ | ---------- |
| Bun 1.4.4    | 5    | 0                  | 5 / 5      |
| Node 22.23.5 | 3    | 0                  | 3 / 3      |

`tests/postgresjs-upstream-storm-pg.test.ts` runs the script on Bun and on Node
and fails on any event. `tests/postgres-kill-storm-pg.test.ts` and
`tests/connection-lost-pg.test.ts` run the adapter under the same storm.

## Reproduction

Needs a reachable Postgres URL (the local topology is fine:
`postgres://okm:okm@127.0.0.1:55432/okm` after `bun run db:up`).

```bash
DATABASE_URL=postgres://okm:okm@127.0.0.1:55432/okm bun docs/postgresjs-kill-storm.mjs
DATABASE_URL=postgres://okm:okm@127.0.0.1:55432/okm node docs/postgresjs-kill-storm.mjs
```
