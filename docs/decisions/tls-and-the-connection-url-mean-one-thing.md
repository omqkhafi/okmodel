# tls-and-the-connection-url-mean-one-thing — TLS and the connection URL mean one thing

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`ssl` and the TLS parameters in a connection URL mean one thing on every driver. okmodel does not impose a connection type. With no `ssl` and no `sslmode`, nothing changes.

**`ssl`.** An `Ssl` member (`disable`, `require`, `verifyCa`, `verifyFull`) or `{ mode, ca, cert, key, passphrase }`. PEM is text or bytes. A path is OKM1120. `ca` belongs with `verifyCa` or `verifyFull`. `cert` and `key` are a pair. `passphrase` belongs with `key`. A string or `true` is OKM1120. The same option is on `connect`, `open`, `replicas[i]`, and `listen`.

**Precedence.** The target's own `ssl`, then `connect`'s `ssl`, then that target's URL, then the driver and its environment. okmodel reads the URL and passes native options, so the URL does not win on node-postgres. The `LISTEN` socket gets the same value. The original URL is kept for pooler detection. The driver opens the URL with the TLS parameters removed.

**`listen`.** A URL, or `{ url, ssl }`. `listenUrl` is OKM1120 and the fix names `listen`. The config key is `listen` as well. `connect(pool, { ssl })` is OKM1120. A pool from another driver entry is OKM1120 with the same message as any other foreign target.

**The URL is a closed list.** `sslmode` is `disable`, `require`, `verify-ca`, or `verify-full`. `allow`, `prefer`, and `no-verify` are OKM1120. `sslrootcert` is only `system`, alone or with verify-full. `sslcert`, `sslkey`, and `sslpassword` are OKM1120. `channel_binding` is `disable`, `prefer`, or `require`. postgres.js and Bun.sql pass it as their native option. node-postgres refuses `require`, and also `prefer`: a local TLS server did not log `SCRAM-SHA-256-PLUS`, so `enableChannelBinding` is not used. `application_name` and `options` pass through. `host` may be a Unix socket. A comma in the host, a keyword string, and any other key are OKM1120. `pgbouncer` is removed before the driver and is not refused: pooler detection still reads it, and postgres.js would otherwise send it as a startup parameter.

**Neon.** `sslmode` `require`, `verify-ca`, and `verify-full`, and a valid `channel_binding`, are accepted and have no effect. `sslmode=disable`, any `sslrootcert`, and `ssl` are OKM1120. `application_name` and `options` pass on `Neon.ws` and are OKM1120 on `Neon.http`.

**Environment.** `PGSSLMODE`, `PGSSLROOTCERT`, `PGCHANNELBINDING`, and `PGREQUIREAUTH` stay with the driver. okmodel does not read them.

## Cost

`connect` of a string stays synchronous. A query URL, an `ssl` object, or `listen` returns a client whose pool waits for the parser, so that shell is in the eager graph. The URL parser, the refusal texts, and the mapping tables load with the dynamic import. A constant `Ssl` and a URL with no query stay on `sslFor`. A missing chunk is OKM1120.

The cap is this measured value, not a design target. A later change reduces it. Stubbed startup graph against main `a442406`, minified bytes / gzip:

| graph | main | branch | delta |
| --- | --- | --- | --- |
| `scripts/app-startup.ts` | 120,838 / 39,922 | 124,501 / 41,025 | +3,663 / +1,103 |
| `src/runtime/pg/postgresjs.ts` | 61,914 / 21,365 | 65,574 / 22,522 | +3,660 / +1,157 |
| `src/runtime/pg/pg.ts` | 61,856 / 21,293 | 65,430 / 22,390 | +3,574 / +1,097 |
| `src/runtime/pg/bun.ts` | 61,282 / 21,010 | 65,226 / 22,173 | +3,944 / +1,163 |
| `src/runtime/pg/neon.ts` | 61,604 / 21,067 | 62,983 / 21,491 | +1,379 / +424 |
| `src/runtime/pg/pglite.ts` | 59,074 / 20,311 | 59,535 / 20,477 | +461 / +166 |

The single-file bundle inlines the lazy module: 440,579 / 137,804 becomes 454,795 / 142,035 (+14,216 / +4,231). Cold import of the full `app-startup.ts` build, median of 10: main 14.7 ms, branch 14.3 ms.
