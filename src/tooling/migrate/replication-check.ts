/**
 * Replication guards for `okm check`.
 *
 * Read-only: three catalog reads, no write, no catalog field. They run in
 * `okm check` and never at runtime, so a client pays nothing for them.
 *
 * - A publication that lists an `okm_*` table is a failure (OKM1807). The feed
 *   and the bookkeeping tables are the database's own, and a subscriber that
 *   receives them replays the wrong feed.
 * - A table of this schema that a subscription feeds is a warning (OKM1808).
 *   A logical subscriber applies rows without firing statement triggers, so
 *   `watch` there falls back to polling.
 * - An `okm_watch_*` trigger left disabled is reported. It is how a restore
 *   with `--disable-triggers` leaves a table, and the table then writes no feed.
 */

import { OkmError } from "../../contracts/error.js";
import type { Finding } from "./lint.js";

/** The read a guard needs. A pool, or a stub in a test. */
export type ReplicationReader = {
  readonly execute: (
    text: string,
    params?: readonly (string | null)[],
  ) => Promise<{ readonly rows: readonly (readonly unknown[])[] }>;
};

/** Failure code for a publication that includes an `okm_*` table. */
export const PUBLICATION_CODE = "OKM1807";
/** Warning code for a table that a subscription feeds. */
export const SUBSCRIPTION_CODE = "OKM1808";

/** What the guards found in one schema. */
export type ReplicationReport = {
  /** Warnings for `okm check`. */
  readonly findings: readonly Finding[];
  /** Lines for the information block. */
  readonly information: readonly string[];
};

const publicationQuery = `select pt.pubname, pt.tablename
from pg_publication_tables pt
where pt.schemaname = $1 and pt.tablename like 'okm\\_%'
order by pt.pubname, pt.tablename`;

const subscriptionQuery = `select s.subname, c.relname
from pg_subscription_rel r
join pg_subscription s on s.oid = r.srsubid
join pg_class c on c.oid = r.srrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = $1
order by s.subname, c.relname`;

const triggerQuery = `select c.relname, t.tgname
from pg_trigger t
join pg_class c on c.oid = t.tgrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = $1 and (t.tgname like 'okm\\_watch\\_%' or t.tgname in ('okm_via_mark', 'okm_via_move')) and t.tgenabled = 'D' and not t.tgisinternal
order by c.relname, t.tgname`;

/**
 * Reads the replication state of one schema.
 *
 * @param reader - Connection to the target
 * @param namespace - The catalog schema (`defineConfig({ namespace })`, or `public`)
 * @returns Warnings and information lines
 * @throws OkmError OKM1807 when a publication includes an `okm_*` table of the schema
 */
export async function replicationReport(
  reader: ReplicationReader,
  namespace: string,
): Promise<ReplicationReport> {
  const published = await reader.execute(publicationQuery, [namespace]);
  if (published.rows.length > 0) {
    const names = published.rows
      .map((row) => `${String(row[1])} in publication ${String(row[0])}`)
      .join(", ");
    throw new OkmError(
      PUBLICATION_CODE,
      `A publication includes an OKM table of schema ${namespace}: ${names}. A subscriber would receive the feed and the bookkeeping rows.`,
      {
        fix: {
          summary:
            "Remove the okm_* tables from the publication (alter publication <name> drop table <schema>.<table>), and list the application tables instead of FOR ALL TABLES.",
        },
      },
    );
  }
  const findings: Finding[] = [];
  const fed = await reader.execute(subscriptionQuery, [namespace]);
  const bySubscription = new Map<string, string[]>();
  for (const row of fed.rows) {
    const list = bySubscription.get(String(row[0])) ?? [];
    list.push(String(row[1]));
    bySubscription.set(String(row[0]), list);
  }
  for (const [name, tables] of bySubscription) {
    findings.push({
      severity: "warning",
      code: SUBSCRIPTION_CODE,
      place: `subscription ${name}`,
      reason: `Subscription ${name} feeds ${tables.join(", ")} in schema ${namespace}. A logical subscriber does not fire statement triggers, so watch and the change feed see no change there.`,
      fix: "Read watch on the publisher, or let watch poll on the subscriber. Do not rely on a push or a feed row from a table a subscription writes.",
    });
  }
  const disabled = await reader.execute(triggerQuery, [namespace]);
  const information = disabled.rows.map(
    (row) =>
      `watch trigger ${String(row[1])} on ${String(row[0])} is disabled. The table writes no wake and no feed row until it is enabled: alter table ${namespace}.${String(row[0])} enable trigger ${String(row[1])}.`,
  );
  return { findings, information };
}
