/**
 * `watch()`: a table's change wake, declared by importing it.
 *
 * `watch: watch()` on a table installs statement-level triggers and gives the
 * table `db.<table>.watch` and `db.<table>.until`. `watch({ notify: false })`
 * keeps the methods and installs nothing. `watch({ feed: { keep } })` also
 * stores a durable change feed, which `db.<table>.watch(name, ...)` reads. `From` says where a
 * new named subscription starts. The value carries the trigger compiler and the
 * subscription runner, so the core calls it and never imports this module: an
 * app that does not call `watch()` loads none of it.
 */

import type { WatchFeature } from "../../contracts/feature.js";
import { refuseValue } from "../../contracts/option.js";
import { definition } from "../../dialects/pg/misuse.js";
import { watchObjects } from "../../dialects/pg/watch-ddl.js";
import type { CatalogCompileInput } from "../../dialects/pg/catalog-draft.js";
import type { Session } from "../client.js";
import { startWatch, tableUntil } from "../watch.js";

export { From, Resync, type ResyncMode, type WatchFrom } from "../watch-from.js";

/**
 * What `watch()` takes.
 *
 * `notify: false` keeps the methods and installs no trigger. `feed.keep` is a
 * duration (`"7d"`, `"12h"`) or a number of milliseconds.
 */
export type WatchSetup = {
  readonly notify?: false;
  readonly feed?: { readonly keep: number | string };
};

/**
 * Declares a watched table.
 *
 * @param options - Nothing, `{ notify: false }`, or `{ feed: { keep } }`
 * @returns The value for the table option `watch`
 */
export function watch(options?: WatchSetup): WatchFeature {
  if ((options as unknown) === true) {
    return refuseValue(
      "watch()",
      "its argument",
      true,
      "Call watch() with no argument. watch({ notify: false }) installs nothing. watch({ feed: { keep } }) stores a change feed.",
    );
  }
  const setup = read(options);
  return {
    "~feature": "watch",
    push: setup.push,
    ...(setup.feed !== undefined ? { feed: setup.feed } : {}),
    objects,
    start,
    until,
  };
}

// One function each, shared by every value: the core calls `objects` once per
// distinct function, and it compiles every watched table in a single pass.
const objects: WatchFeature["objects"] = (input) => watchObjects(input as CatalogCompileInput);
const start: WatchFeature["start"] = (session, table, args) =>
  startWatch(session as Session, table, args);
const until: WatchFeature["until"] = (session, table, args) =>
  tableUntil(session as Session, table, args);

function read(options: WatchSetup | undefined): {
  readonly push: boolean;
  readonly feed?: { readonly keep: number | string };
} {
  if (options === undefined) return { push: true };
  const refuse = (): never =>
    definition(
      "watch() accepts no argument, { notify: false }, or { feed: { keep } }.",
      "notify: false installs nothing. push was this option; a subscription uses requirePush: true.",
    );
  if (typeof options !== "object" || options === null || Array.isArray(options)) return refuse();
  const record = options as Record<string, unknown>;
  if ("push" in record) {
    definition(
      "watch() does not take push.",
      "Pass notify: false to install nothing. A subscription uses requirePush: true.",
    );
  }
  for (const key of Object.keys(record)) {
    if (key !== "notify" && key !== "feed") refuse();
  }
  if (record.notify !== undefined && record.notify !== false) {
    definition("watch({ notify }) accepts false.", "Omit notify to install the triggers.");
  }
  if (record.feed === undefined && record.notify !== false) refuse();
  const push = record.notify !== false;
  if (record.feed === undefined) return { push };
  const feed = record.feed;
  if (typeof feed !== "object" || feed === null || Array.isArray(feed)) {
    return definition("watch({ feed }) accepts { keep }.");
  }
  for (const key of Object.keys(feed)) {
    if (key !== "keep") definition("watch({ feed }) accepts { keep }.");
  }
  return { push, feed: { keep: (feed as { keep: number | string }).keep } };
}
