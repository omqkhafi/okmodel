# pin-datestyle-iso-and-check-the-other-decode-settings — Pin DateStyle ISO and check the other decode settings

- **Status:** accepted
- **Area:** adapters, runtime
- **Supersedes:** none

---

## Decision

OKM pins `DateStyle=ISO` as a startup key on postgres.js, node-postgres, and Neon WebSocket. It never sends `SET` and never uses `options` for it. It does not pin `IntervalStyle` or `extra_float_digits`. The startup query reads all three with `current_setting`, and `connect()` refuses with OKM1806 when `DateStyle` is not ISO and the schema has a date or time column, `IntervalStyle` is not `postgres` and it has an interval column, or `extra_float_digits` is below 1 and it has a real or double precision column. The refusal names the setting and the fix (`alter database|role ... reset ...`).

## Why

Measured with OKM's own clients on PostgreSQL 15, 17, and 18, identically. A `DateStyle` of `'SQL, DMY'` or `'German'` made postgres.js and node-postgres return non-ISO text in `iso` mode, swap day and month in `date` mode with no error, and refuse `temporal` mode. Bun.sql sends `ISO, MDY` itself and was unaffected.

`DateStyle` is accepted by PgBouncer as a startup key (1.18 and 1.26). `IntervalStyle` is refused by 1.18, and the `extra_float_digits` key and `options=-c ...` are refused with 08P01. A `SET` behind transaction pooling leaks to other clients. So only `DateStyle` can be pinned everywhere, and the other two are checked.

## Consequences

- The three reads ride in the existing startup query: no extra round trip and no new frame.
- A replica runs no startup query of its own (only health probes), so it needs no check. Its sessions pin `DateStyle` the same way.
- Neon over HTTP takes no startup settings, so only the check covers it.
- node-postgres and Neon WebSocket merge a URL `options` with `searchPath` instead of letting the URL replace it.
