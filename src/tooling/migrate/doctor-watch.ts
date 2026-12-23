/**
 * `okm doctor` delivery self-test.
 *
 * The lines say whether push works on the configured URL and why. They do not
 * include the host. A notification queue at or above half full adds OKM2212.
 * A pooler with a published rule is tested on the session URL `watch` derives.
 */

import { open } from "../../adapters/pg/postgresjs.js";
import { poolerUrlSignal, sessionUrlFor } from "../../dialects/pg/pooler-url.js";
import { armListen } from "../../runtime/client.js";
import { explainDelivery, queueWarning } from "../../runtime/watch.js";
import { driverUrl } from "./driver-url.js";
import { finishQuiet } from "./lost.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let listenPostgresjsModule:
  | Promise<typeof import("../../runtime/listen-postgresjs.js")>
  | undefined;
let watchFeedModule: Promise<typeof import("../../runtime/watch-feed.js")> | undefined;

armListen(1, () =>
  (listenPostgresjsModule ??= import("../../runtime/listen-postgresjs.js")).then(
    (mod) => mod.openPostgresJsListen,
  ),
);

/**
 * Runs the self-test against `url` and returns the doctor lines.
 *
 * @param url - Target URL, or `listen` when the target is pooled
 * @param namespace - Catalog schema, where the feed tables live
 * @param given - `url` is the configured `listen`, so nothing is derived from it
 * @returns Text ending in a newline. Empty when the connection cannot open
 */
export async function watchDoctorText(
  url: string,
  namespace = "public",
  given = false,
): Promise<string> {
  const pool = open({ url: driverUrl(url), max: 1 });
  try {
    const derived = given ? undefined : sessionUrlFor(url);
    const report = await explainDelivery(pool, derived ?? url);
    const through = derived === undefined ? "" : " The session URL derived from it was tested.";
    const fix =
      !report.ok && poolerUrlSignal(url) !== undefined ? " Set `listen` to a session URL." : "";
    const line = report.ok
      ? `watch: push works on this URL (${report.reason}).${through}`
      : `watch: push does not work on this URL (${report.reason}).${through}${fix}`;
    const warning = queueWarning(report.queue);
    const { feedDoctorText } = await (watchFeedModule ??= import("../../runtime/watch-feed.js"));
    const feed = await feedDoctorText(pool, namespace);
    const head = warning === undefined ? `${line}\n` : `${line}\n${warning}\n`;
    return `${head}${feed}`;
  } finally {
    await finishQuiet(() => pool.close());
  }
}
