/**
 * Connection URL helpers for migrate commands.
 *
 * Pooler client hints in the query string are not Postgres startup parameters.
 * Every migrate path that opens a driver must strip those hints first. The
 * URL guard still reads `pgbouncer=true` on the original URL before this runs.
 * TLS parameters stay in the URL after they pass the closed list: postgres.js
 * reads `sslmode`, `channel_binding`, and `sslrootcert=system` itself.
 */

import { rewriteDriverUrl } from "../../runtime/connection-url.js";

/**
 * Removes the `pgbouncer` query parameter before a driver opens a connection.
 *
 * Other pooler hints in the URL are left alone: this version does not
 * interpret them.
 *
 * `application` names the connection in `pg_stat_activity` when the URL does
 * not name one already.
 *
 * @param url - A `postgres://` or `postgresql://` URL
 * @param application - `application_name` to add, unless the URL has one
 * @returns The same URL without `pgbouncer` in the query string
 */
export function driverUrl(url: string, application?: string): string {
  return rewriteDriverUrl(url, application);
}
