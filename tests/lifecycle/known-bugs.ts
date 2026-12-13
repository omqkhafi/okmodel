/**
 * Open migration-lifecycle bugs the property test may hit.
 *
 * A failure matches only when its message contains a listed needle and the
 * case carries that bug's feature. Tags alone never skip a case. Entries the
 * grammar cannot produce are omitted. Product bugs stay; generator mistakes
 * are fixed in the grammar instead.
 */

/** One known open bug the lifecycle property may encounter. */
export type KnownBug = {
  /** Stable id. `NEW-*` is a bug found by this property. */
  readonly id: string;
  /** What the case must be doing. */
  readonly feature: string;
  /** Feature tags that must all be present on the case. */
  readonly tags: readonly string[];
  /** Substrings of the failure message. One is enough, and one is required. */
  readonly messages: readonly string[];
  /** Command that failed. */
  readonly channel: string;
  /** Copyable repro, at most 15 lines. */
  readonly repro: string;
};

/**
 * Bugs this property can still reach.
 *
 * N-10, N-11, N-102, N-118, N-119, and N-123 were fixed by #537.
 * NEW-4 (a role with no CREATE on the database cannot open the scratch schema of
 * `okm migrate verify`) is a coded refusal that names the grant. The creator role
 * here holds that privilege, and `creator-scratch-pg.test.ts` pins the refusal.
 * N-35 (varchar picklist / IN check, OKM1520), N-36 (CASE check, OKM1122),
 * N-37 (`picklist().array()`, malformed array literal), N-126 (OKM1531
 * own-column exemption), and N-135 (INVALID index after a killed build) are
 * real bugs this grammar does not generate. NEW-2 (quoted generated
 * expression) is reprinted on a scratch column, so it is not listed.
 * NEW-7 records that apply accepts an edit to SQL that already ran. The
 * grammar does not edit an applied file, so the tag matches no case.
 * NEW-8 and NEW-9 are recorded limits. The grammar never deletes the first
 * file or runs `okm roles apply`, so their tags match no case. They are not fixed.
 * NEW-10 is the same kind of recorded limit: a `-- kind:` header is trusted when
 * the SQL matches its pattern. The grammar writes no `-- kind:` header by hand.
 */
export const KNOWN_BUGS: readonly KnownBug[] = [
  {
    id: "NEW-3",
    feature: "okm check on a hot standby reprints a stored check onto a temporary table",
    tags: ["role-replica"],
    messages: ["OKM1896"],
    channel: "okm check --target replica",
    repro: [
      "// channel: okm check --target replica",
      "// any schema, on any standby okm has applied to:",
      'const tasks = table("tasks", { id: t.identity().primaryKey(), title: t.text() });',
      "export const app = schema({ tables: [tasks] });",
      "// the okm_steps check okm_steps_state is reprinted on a temporary table,",
      "// and a hot standby cannot create one",
      "// OKM1896: a check or picklist is reprinted on a temporary table, and this connection cannot create one",
    ].join("\n"),
  },
  {
    id: "NEW-5",
    feature: "apply does not get past an index that already uses the compiler's name",
    tags: ["clash-index"],
    messages: ["already exists"],
    channel: "okm migrate apply",
    repro: [
      "// channel: okm migrate apply",
      "// index tasks_code_idx already exists in the schema (here, on okm_steps)",
      'const tasks = table("tasks", {',
      "  id: t.identity().primaryKey(),",
      "  code: t.text(),",
      "}, { indexes: (columns) => [index(columns.code).unique()] });",
      "export const app = schema({ tables: [tasks] });",
      '// driver: relation "tasks_code_idx" already exists',
    ].join("\n"),
  },
  {
    id: "NEW-6",
    feature: "okm check seals a view by creating okm_view_seal, which a hot standby rejects",
    tags: ["role-replica", "view"],
    messages: ["cannot execute CREATE SCHEMA in a read-only transaction"],
    channel: "okm check --target replica",
    repro: [
      "// channel: okm check --target replica",
      'const tasks = table("tasks", { id: t.identity().primaryKey(), title: t.text() });',
      'const ids = view("task_ids", { tables: [tasks] }, (q) => q.tasks.find({ select: ["id"] }));',
      "export const app = schema({ tables: [tasks], views: [ids] });",
      "// driver: cannot execute CREATE SCHEMA in a read-only transaction",
      "// check creates schema okm_view_seal to seal the view",
    ].join("\n"),
  },
  {
    id: "NEW-7",
    feature: "apply and status accept an edit to SQL that okm_history already recorded",
    tags: ["edited-applied-ddl"],
    messages: ["edited applied SQL was accepted"],
    channel: "okm migrate apply",
    repro: [
      "// channel: okm migrate apply",
      "// 0001_init.sql was applied, then its statement was edited",
      "// okm_history has no hash of the SQL",
      "// apply exits 0 and does not run the new statement",
      "// status stays current",
      "// okm migrate verify is the command that compares the replay",
    ].join("\n"),
  },
  {
    id: "NEW-8",
    feature: "apply and status do not see that the first migration file was deleted",
    tags: ["deleted-first-migration"],
    messages: ["deleted first migration was accepted"],
    channel: "okm migrate apply",
    repro: [
      "// channel: okm migrate apply",
      "// the target was provisioned from 0001_init: okm_history holds provisioned@0001_init",
      "// 0001_init.sql is deleted from the checkout",
      "// apply exits 0 and status does not name the gap",
      "// the history id is a mark, not a file, so neither command compares it with the directory",
    ].join("\n"),
  },
  {
    id: "NEW-9",
    feature:
      "okm check prints schema USAGE or CREATE grant drift after roles apply and migrate apply",
    tags: ["roles-then-apply"],
    messages: ["schema usage grant drift", "schema create grant drift"],
    channel: "okm check",
    repro: [
      "// channel: okm check",
      "// okm roles apply, then okm migrate apply",
      "// okm check prints a USAGE or CREATE grant on the schema as drift",
      "// the same happens on 0.11.2",
    ].join("\n"),
  },
  {
    id: "NEW-10",
    feature:
      "a -- kind: header that the SQL matches keeps the class of that kind, so a type change under set-enum-column stays expand",
    tags: ["kind-header-trusted"],
    messages: ["OKM1850"],
    channel: "okm migrate apply",
    repro: [
      "// channel: okm migrate apply, protected target",
      "-- class: expand",
      "-- name: retype",
      "",
      "-- class: expand",
      "-- kind: set-enum-column",
      "alter table t alter column b type text using b::text;",
      "// the class apply acts on is expand: the SQL matches the header kind's pattern",
      "// the planner emits that kind for an enum column only, so the header is a claim",
    ].join("\n"),
  },
];

/**
 * The first known bug that matches a failed case, if any.
 *
 * @param tags - Feature tags present on the case
 * @param message - Failure message, including the OKM code when there is one
 * @returns The matching entry, or undefined
 */
export function matchKnownBug(tags: readonly string[], message: string): KnownBug | undefined {
  const present = new Set(tags);
  for (const bug of KNOWN_BUGS) {
    if (bug.messages.length === 0 || bug.tags.length === 0) continue;
    if (!bug.messages.some((needle) => message.includes(needle))) continue;
    if (!bug.tags.every((tag) => present.has(tag))) continue;
    return bug;
  }
  return undefined;
}
