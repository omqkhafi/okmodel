/**
 * Event-trigger presets.
 *
 * Each one returns a declaration `schema({ triggers })` stores. The compiler
 * that builds the function and the trigger loads with this module.
 */

import { eventTriggerObject } from "../../../contracts/catalog/event-trigger.js";
import { OkmError } from "../../../contracts/error.js";
import { closedKeys, readTag, refuseValue } from "../../../contracts/option.js";
import { functionObject } from "../../../contracts/catalog/routine.js";
import { staticNamespace } from "../../../contracts/catalog/identity.js";
import type {
  CatalogObject,
  FunctionObject,
  Namespace,
  ObjectIdentity,
  Provenance,
} from "../../../contracts/catalog/types.js";
import { table, type AnyTable } from "../table.js";
import * as t from "../namespace.js";
import type { Names } from "../casing.js";
import { quoteLiteral, quoteIdent } from "../quote.js";
import type { EventCommandTag } from "./tags.js";
import { roleToken } from "./tags.js";

/**
 * What {@link guardDdl} blocks.
 *
 * `roles` is a role boundary: membership is checked and a session cannot turn it off.
 * `drops` and `rewrites` are a GUC belt. Any session can set `okm.allow_drop` or
 * `okm.allow_rewrite`, so they are not a privilege boundary.
 */
export const Guard = {
  /**
   * Role boundary. The session user must be a member of an `allow` role.
   *
   * The triggers are named `okm_guard_manual*`. A session cannot switch this off.
   * PostgreSQL fires no event trigger for `REASSIGN OWNED`, for
   * `EXPLAIN ANALYZE CREATE TABLE AS`, or for a statement on a role, a
   * database, or a tablespace, so the boundary does not reach those.
   */
  roles: Object.freeze({ "~guard": "manual" as const }),
  /**
   * GUC belt. Blocks `DROP` unless the session has set `okm.allow_drop`.
   *
   * Any session can set that, so this is not a privilege boundary.
   */
  drops: Object.freeze({ "~guard": "drops" as const }),
  /**
   * GUC belt. Blocks a table rewrite unless the session has set `okm.allow_rewrite`.
   *
   * Any session can set that, so this is not a privilege boundary.
   */
  rewrites: Object.freeze({ "~guard": "rewrites" as const }),
};
Object.freeze(Guard);

/** One member of {@link Guard}. */
export type GuardSetting = (typeof Guard)[keyof typeof Guard];

/** The word stored in the trigger name. `roles` stays `manual`. */
type GuardWord = "manual" | "drops" | "rewrites";

const GUARD_FIX = 'Pass Guard.roles, Guard.drops, or Guard.rewrites from "okmodel/event".';

function guardWord(value: unknown): GuardWord {
  const found = readTag(value, "~guard", ["manual", "drops", "rewrites"] as const);
  if (found !== undefined) return found;
  return refuseValue("guardDdl()", "block", value, GUARD_FIX);
}

const PROVENANCE = (name: string): Provenance => ({ origin: "trait", name });

/**
 * The block a DDL guard installs.
 *
 * @deprecated Use {@link GuardSetting}.
 */
export type GuardBlock = GuardSetting;

/** Options for {@link guardDdl}. */
export type GuardDdlOptions = {
  /** `Guard.roles` is a role boundary. `Guard.drops` and `Guard.rewrites` are a GUC belt. */
  readonly block: GuardSetting | readonly GuardSetting[];
  /**
   * Role keys allowed to run DDL when `block` is `manual`.
   *
   * Each key is a `roles` key, such as `migration`. Membership is
   * `pg_has_role(session_user, role, 'usage' | 'set')` on PostgreSQL 16 and
   * later, and `'member'` on 15. `SET ROLE` does not bypass it. A superuser passes.
   */
  readonly allow?: readonly string[];
  /**
   * Schemas the manual guard watches. Without a list it refuses every command.
   *
   * With a list, a non-member runs a command only when PostgreSQL names a schema
   * for every object it touches and none is in the list. A command with no
   * schema, such as `GRANT` or `DROP EXTENSION`, is refused.
   */
  readonly schemas?: readonly string[];
};

/** Options for {@link enableRls}. */
export type EnableRlsOptions = {
  /** Schemas whose new tables get `ENABLE ROW LEVEL SECURITY`. */
  readonly schemas: readonly string[];
};

/** Options for {@link auditDdl}. `keep` is a docs recipe, not an option. */
export type AuditDdlOptions = {
  /** Schema that holds the two tables. The default is `audit`. */
  readonly into?: string;
};

/** Options for {@link notifyDdl}. */
export type NotifyDdlOptions = {
  /** `pg_notify` channel. An identifier. */
  readonly channel: string;
  /** Command tags. Absent means every `ddl_command_end` tag. */
  readonly tags?: readonly EventCommandTag[];
  /**
   * Payload shape.
   *
   * The only shape is the command tag and the object identity, cut at 8000
   * bytes. Pass `"tag"` or omit it.
   */
  readonly payload?: "tag";
};

/** A preset declaration, plus the tables `auditDdl` exposes. */
type PresetDeclaration = {
  readonly name: string;
  readonly rlsSchemas?: readonly string[];
  contribute(peers: unknown, built: CatalogObject[], names?: Names): readonly CatalogObject[];
};

/**
 * Refuses DDL that the session is not allowed to run.
 *
 * `manual` is the boundary: the session user must be a member of an `allow`
 * role. `drops` and `rewrites` are a belt. They pass when `okm migrate apply` has set
 * `okm.allow_drop` or `okm.allow_rewrite` for that step. Any session can set
 * those, so they are not a privilege boundary. `DROP EVENT TRIGGER` is never
 * refused, so a bad guard can still be removed.
 *
 * @param options - What to block, and the roles a manual guard allows
 * @returns A trigger declaration
 */
export function guardDdl(options: GuardDdlOptions): PresetDeclaration {
  closedKeys("guardDdl()", options, ["block", "allow", "schemas"]);
  const blocks = (Array.isArray(options.block) ? [...options.block] : [options.block]).map(
    guardWord,
  );
  if (blocks.length === 0) {
    throw new OkmError("OKM1931", "guardDdl needs a block.", {
      fix: { summary: GUARD_FIX },
    });
  }
  if (!blocks.includes("manual") && options.allow !== undefined) {
    refuseValue(
      "guardDdl()",
      "the option `allow`",
      options.allow,
      'allow is only for block: "manual".',
    );
  }
  if (blocks.includes("manual") && (options.allow === undefined || options.allow.length === 0)) {
    throw new OkmError("OKM1931", "guardDdl Guard.roles needs allow.", {
      fix: { summary: 'Pass allow: ["migration"] or another roles key.' },
    });
  }
  const name = blocks.length === 1 ? `okm_guard_${blocks[0]}` : "okm_guard";
  return {
    name,
    contribute() {
      const out: CatalogObject[] = [];
      for (const block of blocks) {
        out.push(...guardPair(block, options));
      }
      return out;
    },
  };
}

/**
 * Enables row security on tables that appear in the named schemas.
 *
 * The triggers cover `CREATE TABLE`, `CREATE TABLE AS`, `SELECT INTO`, the
 * tables inside `CREATE SCHEMA`, `ALTER TABLE ... SET SCHEMA` into a named
 * schema, and a schema renamed to one. PostgreSQL fires no event trigger for
 * `EXPLAIN ANALYZE CREATE TABLE AS`, so that table is not covered, and a
 * foreign table has no row security. Row security is not forced. Extension
 * objects and temporary tables are skipped. Tables in those schemas default
 * `rls` to true, and `rls: false` there is OKM1931.
 *
 * @param options - Schemas to cover
 * @returns A trigger declaration
 */
export function enableRls(options: EnableRlsOptions): PresetDeclaration {
  closedKeys("enableRls()", options, ["schemas"]);
  if (options.schemas.length === 0) {
    throw new OkmError("OKM1931", "enableRls needs schemas.", {
      fix: { summary: 'Pass schemas: ["public"].' },
    });
  }
  return {
    name: "okm_enable_rls",
    rlsSchemas: options.schemas,
    contribute() {
      return eventObjects("okm_enable_rls", "enableRls", enableBody(options.schemas), [
        {
          name: "okm_enable_rls",
          event: "ddl_command_end",
          tags: [
            "ALTER SCHEMA",
            "ALTER TABLE",
            "CREATE SCHEMA",
            "CREATE TABLE",
            "CREATE TABLE AS",
            "SELECT INTO",
          ],
        },
        // Which tables a schema held before an ALTER, so one that moves in is told apart.
        {
          name: "okm_enable_rls_start",
          event: "ddl_command_start",
          tags: ["ALTER SCHEMA", "ALTER TABLE"],
        },
      ]);
    },
  };
}

/**
 * Records successful DDL in two tables.
 *
 * `transactions` is one row per transaction. `commands` is one row per
 * command. Put both in `schema({ tables })`. They are owned by the migration
 * role, and only the security-definer function writes them. `reporting`
 * receives `SELECT`. There is no scheduler: keep rows with the recipe in
 * the event-trigger docs.
 *
 * The client may set `okm.application_user`. That value is whatever the
 * client sends. It is not a proof of who ran the command.
 *
 * @param options - Schema name. The default is `audit`
 * @returns The declaration and the two tables
 */
export function auditDdl(options: AuditDdlOptions = {}): PresetDeclaration & {
  readonly transactions: AnyTable;
  readonly commands: AnyTable;
} {
  closedKeys("auditDdl()", options, ["into"]);
  const schemaName = options.into ?? "audit";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schemaName)) {
    throw new OkmError("OKM1931", `auditDdl schema ${schemaName} is not an identifier.`, {
      fix: { summary: "Pass an identifier, or omit into." },
    });
  }
  const transactions = table(
    "ddl_tx",
    {
      txid: t.text().primaryKey(),
      at: t.timestamptz(),
      actor: t.text(),
      app_name: t.text(),
      client_addr: t.inet().nullable(),
      query_text: t.text(),
      app_user: t.text().nullable(),
    },
    { grants: { reporting: "read" } },
  );
  const commands = table(
    "ddl_command",
    {
      id: t.identity(),
      txid: t.text(),
      command_tag: t.text(),
      object_type: t.text(),
      // Null for GRANT, REVOKE, and ALTER DEFAULT PRIVILEGES: Postgres names no object for them.
      object_identity: t.text().nullable(),
      schema_name: t.text().nullable(),
      cascade: t.boolean(),
    },
    { grants: { reporting: "read" } },
  );
  return {
    name: "okm_audit_ddl",
    transactions,
    commands,
    contribute(_peers, built, names) {
      const tx = names?.table(transactions) ?? "ddl_tx";
      const cmd = names?.table(commands) ?? "ddl_command";
      pin(built, tx, schemaName);
      pin(built, cmd, schemaName);
      const col = (item: AnyTable, field: string): string =>
        quoteIdent(names?.column(item, field) ?? field);
      const body = auditBody(schemaName, tx, cmd, transactions, commands, col);
      return [
        auditFunction(schemaName, body),
        eventTriggerObject({
          name: "okm_audit_end",
          event: "ddl_command_end",
          calls: { namespace: staticNamespace(schemaName), name: "okm_audit_ddl", argTypes: [] },
          provenance: PROVENANCE("auditDdl"),
        }),
        eventTriggerObject({
          name: "okm_audit_drop",
          event: "sql_drop",
          calls: { namespace: staticNamespace(schemaName), name: "okm_audit_ddl", argTypes: [] },
          provenance: PROVENANCE("auditDdl"),
        }),
      ];
    },
  };
}

/**
 * Sends `pg_notify` after DDL.
 *
 * The payload is JSON `{ "tag", "object" }`, cut at 8000 bytes. PostgREST's
 * `NOTIFY pgrst, 'reload schema'` is a different payload. The docs show it
 * as its own function.
 *
 * @param options - Channel and optional tags
 * @returns A trigger declaration
 */
export function notifyDdl(options: NotifyDdlOptions): PresetDeclaration {
  closedKeys("notifyDdl()", options, ["channel", "tags", "payload"]);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.channel)) {
    throw new OkmError("OKM1931", `notifyDdl channel ${options.channel} is not an identifier.`, {
      fix: { summary: "Pass a channel name such as schema_changed." },
    });
  }
  if (options.payload !== undefined && options.payload !== "tag") {
    throw new OkmError("OKM1931", "notifyDdl payload is the command tag and the object identity.", {
      fix: { summary: 'Omit payload, or pass payload: "tag".' },
    });
  }
  const tags = options.tags?.map((tag) => tag.trim().replace(/\s+/g, " ").toUpperCase());
  return {
    name: "okm_notify_ddl",
    contribute() {
      const body = [
        "declare cmd record;",
        "begin",
        "  for cmd in select * from pg_event_trigger_ddl_commands() loop",
        "    if cmd.in_extension then continue; end if;",
        `    perform pg_notify(${quoteLiteral(options.channel)}, left(json_build_object('tag', cmd.command_tag, 'object', cmd.object_identity)::text, 8000));`,
        "  end loop;",
        "end",
      ].join("\n");
      return pair("okm_notify_ddl", "notifyDdl", "ddl_command_end", tags, body);
    },
  };
}

function guardPair(block: GuardWord, options: GuardDdlOptions): readonly CatalogObject[] {
  const fn = `okm_guard_${block}`;
  if (block === "rewrites") {
    return pair(fn, "guardDdl", "table_rewrite", undefined, rewriteBody());
  }
  if (block === "drops") {
    return pair(fn, "guardDdl", "ddl_command_start", undefined, dropBody());
  }
  const allow = options.allow ?? [];
  const schemas = options.schemas;
  if (schemas === undefined || schemas.length === 0) {
    return pair(fn, "guardDdl", "ddl_command_start", undefined, manualBody(allow));
  }
  return eventObjects(fn, "guardDdl", scopedBody(allow, schemas), [
    { name: fn, event: "ddl_command_end" },
    { name: `${fn}_drop`, event: "sql_drop" },
    { name: `${fn}_start`, event: "ddl_command_start" },
  ]);
}

/** One event trigger of a preset. */
type Firing = {
  readonly name: string;
  readonly event: "ddl_command_start" | "ddl_command_end" | "sql_drop" | "table_rewrite";
  readonly tags?: readonly string[] | undefined;
};

/** A function in `public` and the event triggers that call it. */
function eventObjects(
  fn: string,
  preset: string,
  body: string,
  firings: readonly Firing[],
): readonly CatalogObject[] {
  const namespace = staticNamespace("public");
  return [
    eventFunction(fn, preset, namespace, body),
    ...firings.map(({ name, event, tags }) =>
      eventTriggerObject({
        name,
        event,
        ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
        calls: { namespace, name: fn, argTypes: [] },
        provenance: PROVENANCE(preset),
      }),
    ),
  ];
}

/** {@link eventObjects} for a preset whose one trigger has the function's name. */
function pair(
  name: string,
  preset: string,
  event: Firing["event"],
  tags: readonly string[] | undefined,
  body: string,
): readonly CatalogObject[] {
  return eventObjects(name, preset, body, [{ name, event, tags }]);
}

function eventFunction(
  name: string,
  preset: string,
  namespace: Namespace,
  body: string,
): FunctionObject {
  return functionObject({
    namespace,
    name,
    arguments: [],
    returns: "event_trigger",
    language: "plpgsql",
    volatility: "volatile",
    security: "invoker",
    searchPath: "pg_catalog, pg_temp",
    body,
    provenance: PROVENANCE(preset),
    dependencies: [],
  });
}

/** The lines that let a superuser or a member of an `allow` role through. */
function allowedLines(allow: readonly string[]): readonly string[] {
  const role = (key: string, privilege: string): string =>
    `pg_has_role(session_user, '${roleToken(key)}', '${privilege}')`;
  const modern = allow.map((key) => `${role(key, "usage")} or ${role(key, "set")}`).join(" or ");
  const legacy = allow.map((key) => role(key, "member")).join(" or ");
  const checks = `current_setting('server_version_num')::int >= 160000 and (${modern}) or current_setting('server_version_num')::int < 160000 and (${legacy})`;
  return [
    "  if exists (select 1 from pg_roles where rolname = session_user and rolsuper) then return; end if;",
    `  if ${checks} then return; end if;`,
  ];
}

const REFUSE =
  "raise exception 'okm_guard_manual refuses % for %', tg_tag, session_user using errcode = '42501';";

/** The guard without `schemas`: every command of a non-member, at `ddl_command_start`. */
function manualBody(allow: readonly string[]): string {
  return [
    "begin",
    "  if tg_tag = 'DROP EVENT TRIGGER' then return; end if;",
    ...allowedLines(allow),
    `  ${REFUSE}`,
    "end",
  ].join("\n");
}

/**
 * The guard with `schemas`, on three events.
 *
 * A non-member passes only what PostgreSQL places outside the list. `sql_drop`
 * sees the dropped objects, which `ddl_command_end` does not. `ALTER ... SET
 * SCHEMA` and a schema rename report the new name alone, so the start of an
 * `ALTER` records what the listed schemas hold.
 */
function scopedBody(allow: readonly string[], schemas: readonly string[]): string {
  // A trigger, a policy, a rule, and a schema have no schema of their own. Their address does.
  const addressed = (type: string, names: string): string =>
    `case when ${type} in ('policy', 'publication namespace', 'publication relation', 'rule', 'schema', 'trigger') then ${names} end`;
  const identified = addressed(
    "c.object_type",
    "(pg_identify_object_as_address(c.classid, c.objid, c.objsubid)).object_names[1]",
  );
  return [
    "declare",
    `  listed constant text[] := ${textArray(schemas)};`,
    "  held text[] := coalesce(nullif(current_setting('okm.guard_held', true), ''), '{}')::text[];",
    "begin",
    "  if tg_tag = 'DROP EVENT TRIGGER' then return; end if;",
    ...allowedLines(allow),
    "  if tg_event = 'ddl_command_start' then",
    "    if tg_tag like 'ALTER %' then",
    // Added to what an outer command recorded: enableRls runs an ALTER TABLE inside one.
    "      perform set_config('okm.guard_held', array(",
    "        select unnest(held)",
    "        union select d.classid::text || ' ' || d.objid::text from pg_depend d join pg_namespace n on n.oid = d.refobjid",
    "          where d.refclassid = 'pg_namespace'::regclass and n.nspname = any (listed)",
    "        union select 'pg_namespace'::regclass::oid::text || ' ' || n.oid::text from pg_namespace n where n.nspname = any (listed)",
    "      )::text, true);",
    "    end if;",
    "    return;",
    "  end if;",
    "  if tg_event = 'sql_drop' then",
    "    if not exists (select 1 from pg_event_trigger_dropped_objects() d where not d.is_temporary",
    `      and coalesce(coalesce(d.schema_name, ${addressed("d.object_type", "d.address_names[1]")}) = any (listed), true))`,
    "    then return; end if;",
    // DROP OWNED revokes without reporting. A CREATE or DROP with no command row changed nothing
    // here; any other command with no row names nothing.
    "  elsif tg_tag <> 'DROP OWNED'",
    "    and (tg_tag like 'CREATE %' or tg_tag like 'DROP %' or tg_tag = 'SELECT INTO' or exists (select 1 from pg_event_trigger_ddl_commands()))",
    "    and not exists (select 1 from pg_event_trigger_ddl_commands() c",
    "      where c.classid::text || ' ' || c.objid::text = any (held)",
    `        or coalesce(coalesce(c.schema_name, ${identified}) = any (listed), true))`,
    "  then return; end if;",
    `  ${REFUSE}`,
    "end",
  ].join("\n");
}

function textArray(values: readonly string[]): string {
  return `array[${values.map((item) => quoteLiteral(item)).join(", ")}]::text[]`;
}

function dropBody(): string {
  return [
    "begin",
    "  if tg_tag = 'DROP EVENT TRIGGER' then return; end if;",
    "  if tg_tag not like 'DROP %' then return; end if;",
    "  if current_setting('okm.allow_drop', true) = 'true' then return; end if;",
    "  raise exception 'okm_guard_drops refuses %', tg_tag using errcode = 'P0001';",
    "end",
  ].join("\n");
}

function rewriteBody(): string {
  return [
    "begin",
    "  if current_setting('okm.allow_rewrite', true) = 'true' then return; end if;",
    "  raise exception 'okm_guard_rewrites refuses a table rewrite' using errcode = 'P0001';",
    "end",
  ].join("\n");
}

function enableBody(schemas: readonly string[]): string {
  const tables =
    "from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = any (listed) and c.relkind in ('r', 'p')";
  return [
    "declare",
    `  listed constant text[] := ${textArray(schemas)};`,
    "  held oid[];",
    "  cmd record;",
    "begin",
    "  if tg_event = 'ddl_command_start' then",
    `    perform set_config('okm.rls_held', array(select c.oid ${tables})::text, true);`,
    "    return;",
    "  end if;",
    "  if tg_tag in ('ALTER SCHEMA', 'ALTER TABLE') then",
    "    held := coalesce(nullif(current_setting('okm.rls_held', true), ''), '{}')::oid[];",
    // The altered table, or the altered schema's tables, when new to the list: moved or renamed in.
    `    for cmd in select format('%I.%I', n.nspname, c.relname) as name ${tables}`,
    "      and not c.relrowsecurity and c.oid <> all (held)",
    "      and exists (select 1 from pg_event_trigger_ddl_commands() a where a.objid in (c.oid, c.relnamespace))",
    "      and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')",
    "    loop",
    "      execute format('alter table %s enable row level security', cmd.name);",
    "    end loop;",
    "    return;",
    "  end if;",
    "  for cmd in select * from pg_event_trigger_ddl_commands() loop",
    "    if cmd.in_extension then continue; end if;",
    "    if cmd.command_tag not in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') then continue; end if;",
    "    if cmd.schema_name = any (listed) then",
    "      execute format('alter table %s enable row level security', cmd.object_identity);",
    "    end if;",
    "  end loop;",
    "end",
  ].join("\n");
}

function auditFunction(schemaName: string, body: string): FunctionObject {
  return functionObject({
    namespace: staticNamespace(schemaName),
    name: "okm_audit_ddl",
    arguments: [],
    returns: "event_trigger",
    language: "plpgsql",
    volatility: "volatile",
    security: "definer",
    searchPath: `${schemaName}, pg_temp`,
    ownedBy: "okm_role:migration",
    body,
    provenance: PROVENANCE("auditDdl"),
    dependencies: [],
  });
}

function auditBody(
  schemaName: string,
  tx: string,
  cmd: string,
  transactions: AnyTable,
  commands: AnyTable,
  col: (item: AnyTable, field: string) => string,
): string {
  const txid = col(transactions, "txid");
  const at = col(transactions, "at");
  const session = col(transactions, "actor");
  const app = col(transactions, "app_name");
  const addr = col(transactions, "client_addr");
  const query = col(transactions, "query_text");
  const appUser = col(transactions, "app_user");
  const commandTag = col(commands, "command_tag");
  const objectType = col(commands, "object_type");
  const objectIdentity = col(commands, "object_identity");
  const schemaCol = col(commands, "schema_name");
  const cascade = col(commands, "cascade");
  const cmdTx = col(commands, "txid");
  const qualifiedTx = `${quoteIdent(schemaName)}.${quoteIdent(tx)}`;
  const qualifiedCmd = `${quoteIdent(schemaName)}.${quoteIdent(cmd)}`;
  return [
    "declare cmd record; obj record;",
    "begin",
    `  insert into ${qualifiedTx} (${txid}, ${at}, ${session}, ${app}, ${addr}, ${query}, ${appUser})`,
    "  values (txid_current()::text, now(), session_user, current_setting('application_name', true), inet_client_addr(), current_query(), nullif(current_setting('okm.application_user', true), ''))",
    `  on conflict (${txid}) do nothing;`,
    "  if tg_event = 'sql_drop' then",
    "    for obj in select * from pg_event_trigger_dropped_objects() loop",
    "      if obj.is_temporary then continue; end if;",
    `      insert into ${qualifiedCmd} (${cmdTx}, ${commandTag}, ${objectType}, ${objectIdentity}, ${schemaCol}, ${cascade})`,
    "      values (txid_current()::text, tg_tag, obj.object_type, obj.object_identity, obj.schema_name, not obj.original);",
    "    end loop;",
    "    return;",
    "  end if;",
    "  for cmd in select * from pg_event_trigger_ddl_commands() loop",
    "    if cmd.in_extension then continue; end if;",
    "    if cmd.schema_name like 'pg_temp%' then continue; end if;",
    `    insert into ${qualifiedCmd} (${cmdTx}, ${commandTag}, ${objectType}, ${objectIdentity}, ${schemaCol}, ${cascade})`,
    "    values (txid_current()::text, cmd.command_tag, cmd.object_type, cmd.object_identity, cmd.schema_name, false);",
    "  end loop;",
    "end",
  ].join("\n");
}

function pin(built: CatalogObject[], tableName: string, schemaName: string): void {
  const namespace = staticNamespace(schemaName);
  const provenance: Provenance = { origin: "trait", name: "auditDdl" };
  const move = (target: ObjectIdentity): ObjectIdentity => {
    if (
      (target.kind === "table" && target.name === tableName) ||
      (target.kind === "sequence" && target.name.startsWith(`${tableName}_`))
    ) {
      return { ...target, namespace };
    }
    if ("parent" in target && target.parent.name === tableName) {
      return { ...target, parent: { ...target.parent, namespace } };
    }
    return target;
  };
  let found = false;
  for (let index = 0; index < built.length; index += 1) {
    const object = built[index];
    if (object === undefined) continue;
    const dependencies = object.dependencies.map((edge) => ({
      ...edge,
      target: move(edge.target),
    }));
    const owned =
      (object.kind === "table" && object.identity.name === tableName) ||
      (object.kind === "sequence" && object.identity.name.startsWith(`${tableName}_`)) ||
      ("parent" in object.identity && object.identity.parent.name === tableName);
    if (!owned) {
      if (dependencies.some((edge, at) => edge.target !== object.dependencies[at]?.target)) {
        built[index] = { ...object, dependencies };
      }
      continue;
    }
    if (object.kind === "table") found = true;
    if ("parent" in object.identity) {
      built[index] = {
        ...object,
        identity: {
          ...object.identity,
          parent: { ...object.identity.parent, namespace },
        },
        provenance,
        dependencies,
      } as CatalogObject;
      continue;
    }
    if (object.kind === "table") {
      built[index] = {
        ...object,
        identity: { ...object.identity, namespace },
        provenance,
        dependencies,
      };
      continue;
    }
    if (object.kind === "sequence") {
      built[index] = {
        ...object,
        identity: { ...object.identity, namespace },
        provenance,
        dependencies,
      };
    }
  }
  if (!found) {
    throw new OkmError(
      "OKM1931",
      `auditDdl table ${tableName} is not in the schema. Pass the tables auditDdl() returns in schema({ tables }).`,
      { fix: { summary: "Add audit.transactions and audit.commands to schema({ tables })." } },
    );
  }
}
