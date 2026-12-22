# listen-url-is-derived-for-known-poolers — Listen URL is derived for known poolers

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A transaction pooler cannot keep `LISTEN`, so a watch behind one polled every `maxLag`. When `listen` is absent and the target URL matches a published rule, `watch` opens the listen socket on the session URL and runs the delivery self-test there. There are two rules. On a `*.neon.tech` host whose endpoint id ends in `-pooler`, the direct host is the same host without it (https://neon.com/docs/connect/connection-pooling.md). On a `*.pooler.supabase.com` host, port 6543 is transaction mode and 5432 is session mode (https://supabase.com/docs/guides/troubleshooting/supavisor-faq-YyP5tI.md). User, password, database, query, and TLS settings are unchanged.

No other pooler is guessed. A generic PgBouncer, a `pgbouncer=true` parameter, and an unknown host say nothing about where the session is, and a wrong guess would open a connection, with the password, to a host the caller did not name. An explicit `listen` is always used as written.

The derivation is one pure function (`sessionUrlFor`), runs once per hub, and is not on a query path. When the self-test fails on a pooler, the polling warning names `listen`. For a derived URL it prints that URL with `***` for the password. This is the one place a warning shows a host, because the fix is that URL. `okm doctor` tests the derived URL too, and prints no host.
