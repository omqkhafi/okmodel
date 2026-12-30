/**
 * Per-command flag table for `okm`.
 *
 * `parseArgs` reads this table. `--help` prints it. Guard-relaxing flags
 * have no short form. `policy` is the operation the command declares.
 */

import type { PolicyOperation } from "../migrate/policy.js";

/** Policy a command declares. `none` does not touch a target. `store` writes the user fingerprint file. */
export type CommandPolicy = PolicyOperation | "none" | "store";

/** One flag a command accepts. `name` is the long form without leading dashes. */
type FlagSpec = {
  /** Long name, without `--`. */
  readonly name: string;
  /** Single-character short form, when the flag has one. */
  readonly short?: string;
  /** `parseArgs` type. */
  readonly type: "boolean" | "string";
  /** The flag may be repeated. */
  readonly multiple?: boolean;
  /** Help text after the flag. */
  readonly hint: string;
};

/** One `okm` command. */
export type CommandSpec = {
  /** Stable id, also the envelope `command` value. */
  readonly id: string;
  /** Leading positionals, in order. */
  readonly words: readonly string[];
  /** One-line summary used by `okm` and `okm <command> --help`. */
  readonly summary: string;
  /** Usage line in the command table. */
  readonly usage: string;
  /** Minimum operands after {@link words}. Ignored for `--help` and `--version`. */
  readonly minOperands: number;
  /** Maximum operands after {@link words}. */
  readonly maxOperands: number;
  /** Message when an operand is missing. */
  readonly missing?: string;
  /** The command may connect, so the envelope can carry `target`. */
  readonly usesDatabase: boolean;
  /**
   * Operation this command declares.
   *
   * A state-changing command uses a write operation or `store`. `drop` and
   * `rollback` are not declared: they are policy refusals, not commands.
   */
  readonly policy: CommandPolicy;
  /**
   * `--out` is this command's own path, not a divert of JSON `data`.
   * `pull` and `import drizzle` take a directory. `catalog export` and
   * `ext scaffold` take a file.
   */
  readonly ownOut: "file" | "directory" | false;
  /**
   * Boolean flag that makes `--out` this command's own file path, even without `--json`.
   * `doctor --bundle` writes the bundle there. Without the flag `--out` diverts JSON `data`.
   */
  readonly ownOutFlag?: string;
  /** Flags besides the globals. */
  readonly flags: readonly FlagSpec[];
  /**
   * Whether this command reads `--config`.
   *
   * Absent means it does. A command that never loads a project file omits the flag,
   * so a missing path is an unknown flag instead of a silent success.
   */
  readonly loadsConfig?: boolean;
};

/** Flags every command accepts. `--out` diverts JSON `data` when the command does not own it. */
export const GLOBAL_FLAGS: readonly FlagSpec[] = [
  { name: "help", short: "h", type: "boolean", hint: "Print this help." },
  { name: "version", short: "V", type: "boolean", hint: "Print the package version." },
  { name: "verbose", short: "v", type: "boolean", hint: "Print the stack on a failure." },
  { name: "json", type: "boolean", hint: "Print one okm.cli/1 document on stdout." },
  {
    name: "config",
    short: "c",
    type: "string",
    hint: "<path> loads that file. Otherwise the nearest okmodel.config.ts is used.",
  },
  {
    name: "out",
    short: "o",
    type: "string",
    hint: "<file> writes a large JSON payload. `-` keeps it on stdout.",
  },
];

const target: FlagSpec = {
  name: "target",
  short: "t",
  type: "string",
  multiple: true,
  hint: "<name>. With --fleet, repeat it to limit the run to those targets.",
};

const allowProtected: FlagSpec = {
  name: "allow-protected",
  type: "boolean",
  hint: "Lift protection on this target for this invocation. No short form.",
};

const allowContractGap: FlagSpec = {
  name: "allow-contract-gap",
  type: "boolean",
  hint: "Apply a contract while a target is missing the previous expand. Does not lift protection. No short form.",
};

const allowPooler: FlagSpec = {
  name: "allow-pooler",
  type: "boolean",
  hint: "This invocation only. No short form.",
};

const allowBlocking: FlagSpec = {
  name: "allow-blocking",
  type: "boolean",
  hint: "Run a blocking or rewrite step on a table of over 100,000 rows. A flag, not a reason. This invocation only. No short form.",
};

const allowDataLoss: FlagSpec = {
  name: "allow-data-loss",
  type: "boolean",
  hint: "Drop columns and tables that hold rows. This invocation only. No short form.",
};

const allowTableMove: FlagSpec = {
  name: "allow-table-move",
  type: "boolean",
  hint: "Move a table that nothing shows OKModel declared into the schema a namespace names. This invocation only. No short form.",
};

const recordDropped: FlagSpec = {
  name: "record-dropped",
  type: "boolean",
  hint: "Record each partition that is past retain and gone from the database as removed by retain. For drops 0.12.4 did not record.",
};

const adminEnv: FlagSpec = {
  name: "admin-env",
  type: "string",
  hint: "<NAME> reads the admin URL from that variable. The URL is not an argument.",
};
const plain: FlagSpec = {
  name: "plain",
  type: "boolean",
  hint: "Send the password as plaintext. Required when the server refuses a client SCRAM verifier.",
};
const allowWeak: FlagSpec = {
  name: "allow-weak-password",
  type: "boolean",
  hint: "Accept a password under 16 characters or a duplicated password. This invocation only. No short form.",
};
const transferSchemaOwnership: FlagSpec = {
  name: "transfer-schema-ownership",
  type: "boolean",
  hint: "Make the migration role the owner of the schema. Only when the admin role or pg_database_owner owns it. Without it a terminal is asked and a script is told what remains.",
};
const generateFlag: FlagSpec = {
  name: "generate",
  type: "boolean",
  hint: "Replace a weak password with a random one. With --env-file, write it there.",
};
const envFile: FlagSpec = {
  name: "env-file",
  type: "string",
  hint: "<path> writes role URLs. The file must be git-ignored and is mode 0600.",
};

const replace: FlagSpec = {
  name: "replace",
  type: "string",
  multiple: true,
  hint: "<table>.<column>.<old>=<new>. No short form.",
};

const rename: FlagSpec = {
  name: "rename",
  type: "string",
  multiple: true,
  hint: "<table>.<old>=<new>. No short form.",
};

const dropAndAdd: FlagSpec = {
  name: "drop-and-add",
  type: "boolean",
  hint: "Drop the removed column and add the new one. No short form.",
};

const fill: FlagSpec = {
  name: "fill",
  type: "string",
  multiple: true,
  hint: "<table>.<column>=<sql expression>. No short form.",
};

const ack: FlagSpec = {
  name: "ack",
  type: "string",
  multiple: true,
  hint: '<CODE>="<reason>" writes an -- okm-allow line for that code on the step that triggers it. Repeat for each code. No short form.',
};

const yes: FlagSpec = {
  name: "yes",
  short: "y",
  type: "boolean",
  hint: "Accept defaults and do not prompt.",
};

const dryRun: FlagSpec = {
  name: "dry-run",
  short: "n",
  type: "boolean",
  hint: "Print the plan and write nothing.",
};

const planHash: FlagSpec = {
  name: "plan-hash",
  type: "string",
  hint: "<hash> from a previous plan. Apply refuses a different plan.",
};

const lockTimeout: FlagSpec = {
  name: "lock-timeout",
  type: "string",
  hint: "<duration> one attempt waits for a lock. Default 1s.",
};

const lockWait: FlagSpec = {
  name: "lock-wait",
  type: "string",
  hint: "<duration> to keep retrying a blocked step. Default 2m. 0 tries once.",
};

const statementTimeout: FlagSpec = {
  name: "statement-timeout",
  type: "string",
  hint: "<duration> one statement may run. Default 30s.",
};

const fleetFlag: FlagSpec = {
  name: "fleet",
  type: "boolean",
  hint: "Run every database from fleet.targets. No short form.",
};

const fleetDrift: FlagSpec = {
  name: "drift",
  type: "boolean",
  hint: "Compare each database with the catalog its history names. No short form.",
};

const fleetPlanFile: FlagSpec = {
  name: "plan-file",
  type: "string",
  hint: "<file> from plan --fleet --out. Apply refuses a database whose head moved.",
};

const fleetGroup: FlagSpec = {
  name: "group",
  type: "string",
  hint: "<name> runs one stage: canary, rest, or a fleet group.",
};

const fleetParallel: FlagSpec = {
  name: "parallel",
  type: "string",
  hint: "<n> targets in flight. Default 4.",
};

const fleetMaxFailures: FlagSpec = {
  name: "max-failures",
  type: "string",
  hint: "<n>, <n>%, or all. Default 0, which stops at the first failure.",
};

const fleetReport: FlagSpec = {
  name: "report",
  type: "string",
  hint: "<file> writes the summary. Names and codes only.",
};

/** Every command, longest word list first so `migrate plan` wins over a prefix. */
export const COMMANDS: readonly CommandSpec[] = [
  spec({
    id: "migrate plan",
    policy: "plan",
    words: ["migrate", "plan"],
    summary: "Print the plan and its lock estimates. --json prints a document.",
    usage: "migrate plan [name]",
    minOperands: 0,
    maxOperands: 1,
    usesDatabase: true,
    ownOut: false,
    ownOutFlag: "fleet",
    flags: [target, replace, rename, dropAndAdd, fill, fleetFlag],
  }),
  spec({
    id: "migrate apply",
    policy: "contract",
    words: ["migrate", "apply"],
    summary: "Apply pending migrations.",
    usage: "migrate apply",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [
      target,
      allowProtected,
      allowContractGap,
      allowPooler,
      allowBlocking,
      lockTimeout,
      lockWait,
      statementTimeout,
      fleetFlag,
      planHash,
      fleetPlanFile,
      fleetGroup,
      fleetParallel,
      fleetMaxFailures,
      fleetReport,
    ],
  }),
  spec({
    id: "migrate status",
    policy: "status",
    words: ["migrate", "status"],
    summary: "Print whether the target is current.",
    usage: "migrate status",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [target, fleetFlag, fleetDrift],
  }),
  spec({
    id: "migrate resolve",
    policy: "history-repair",
    words: ["migrate", "resolve"],
    summary: "Record a committed step, or mark it to run again. There is no skip.",
    usage: "migrate resolve <step> applied|retry",
    minOperands: 2,
    maxOperands: 2,
    missing: "okm migrate resolve needs a step id and applied or retry.",
    usesDatabase: true,
    ownOut: false,
    flags: [
      target,
      allowProtected,
      allowPooler,
      {
        name: "allow-unverified",
        type: "boolean",
        hint: "Record a step whose kind has no probe. This invocation only. No short form.",
      },
    ],
  }),
  spec({
    id: "migrate verify",
    policy: "check",
    words: ["migrate", "verify"],
    summary: "Replay migration history in a scratch schema.",
    usage: "migrate verify",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [
      target,
      allowPooler,
      {
        name: "provision",
        type: "boolean",
        hint: "Compare a snapshot install with a full replay.",
      },
      lockTimeout,
      statementTimeout,
    ],
  }),
  spec({
    id: "migrate baseline",
    policy: "history-repair",
    words: ["migrate", "baseline"],
    summary: "Record the head snapshot as applied on an existing database. No schema changes.",
    usage: "migrate baseline",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [
      target,
      allowProtected,
      allowPooler,
      {
        name: "dry-run",
        short: "n",
        type: "boolean",
        hint: "Print what would be recorded and write nothing.",
      },
    ],
  }),
  spec({
    id: "catalog export",
    policy: "catalog-export",
    words: ["catalog", "export"],
    summary: "Write the catalog snapshot.",
    usage: "catalog export",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: false,
    ownOut: "file",
    flags: [],
  }),
  spec({
    id: "import drizzle",
    policy: "none",
    words: ["import", "drizzle"],
    summary:
      "Import a Drizzle schema. This runs that file. Writes table files and needs no database.",
    usage: "import drizzle <path>",
    minOperands: 1,
    maxOperands: 1,
    missing: "okm import drizzle needs a path.",
    usesDatabase: false,
    ownOut: "directory",
    flags: [
      {
        name: "drizzle-casing",
        type: "string",
        hint: "snake_case, camelCase, or none. Overrides detection. The default detects casing, then uses none.",
      },
    ],
  }),
  spec({
    id: "driver test",
    policy: "seed",
    words: ["driver", "test"],
    summary: "Run conformance against one driver.",
    usage: "driver test <driver>",
    minOperands: 1,
    maxOperands: 1,
    missing: "okm driver test needs a driver: pglite, postgresjs, pg, bun, neon, or a module path.",
    usesDatabase: false,
    ownOut: false,
    loadsConfig: false,
    flags: [{ name: "url", type: "string", hint: "<postgres-url>" }],
  }),
  spec({
    id: "ext scaffold",
    policy: "check",
    words: ["ext", "scaffold"],
    summary: "Print a starting extension() definition.",
    usage: "ext scaffold <name>",
    minOperands: 1,
    maxOperands: 1,
    missing: "okm ext scaffold <name> needs a name.",
    usesDatabase: true,
    ownOut: "file",
    flags: [target, allowPooler],
  }),
  spec({
    id: "ext verify",
    policy: "check",
    words: ["ext", "verify"],
    summary: "Compare declared extensions with the server.",
    usage: "ext verify",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [target, allowPooler],
  }),
  spec({
    id: "ext list",
    policy: "check",
    words: ["ext", "list"],
    summary: "List extensions the server can install.",
    usage: "ext list",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [target, allowPooler],
  }),
  spec({
    id: "ext test",
    policy: "check",
    words: ["ext", "test"],
    summary: "Check an extension() definition against the server.",
    usage: "ext test <file>",
    minOperands: 1,
    maxOperands: 1,
    missing: "okm ext test <file> needs a name.",
    usesDatabase: true,
    ownOut: false,
    flags: [target, allowPooler],
  }),
  spec({
    id: "build",
    policy: "none",
    words: ["build"],
    summary: "Write the schema build.",
    usage: "build",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: false,
    ownOut: false,
    flags: [],
  }),
  spec({
    id: "check",
    policy: "check",
    words: ["check"],
    summary: "Lint the schema and compare it with one target.",
    usage: "check",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [
      target,
      allowPooler,
      {
        name: "lint-only",
        type: "boolean",
        hint: "Lint the schema and do not open a database. Prints ok (lint only).",
      },
    ],
  }),
  spec({
    id: "dev",
    policy: "none",
    words: ["dev"],
    summary: "Open a PGlite database in .okm/dev-db, or name a target called dev.",
    usage: "dev",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [],
  }),
  spec({
    id: "doctor",
    policy: "check",
    words: ["doctor"],
    summary:
      "Print a target report, or one error code. --production checks one target for misuse and reads it only. --bundle writes a local diagnostics file and needs no database.",
    usage: "doctor [code]",
    minOperands: 0,
    maxOperands: 1,
    usesDatabase: true,
    ownOut: false,
    ownOutFlag: "bundle",
    flags: [
      target,
      allowPooler,
      {
        name: "production",
        type: "boolean",
        hint: "Check one target for production misuse: protection, pooler, okm_meta, role, timeouts, server. Read-only, exits 1 on a fail finding. Needs --target when several are configured. No short form.",
      },
      {
        name: "bundle",
        type: "boolean",
        hint: "Write one JSON diagnostics file (bundleFormat 1) for a person to send by hand. No network, no database, no values. --out <file> sets the path; the default is .okm/doctor-bundle.json.",
      },
      {
        name: "force-file",
        type: "boolean",
        hint: "With --bundle, replace an existing file. No short form.",
      },
    ],
  }),
  spec({
    id: "generate",
    policy: "none",
    words: ["generate"],
    summary: "Write the next migration.",
    usage: "generate [name]",
    minOperands: 0,
    maxOperands: 1,
    usesDatabase: true,
    ownOut: false,
    flags: [target, replace, rename, dropAndAdd, fill, ack],
  }),
  spec({
    id: "push",
    policy: "push",
    words: ["push"],
    summary: "Apply the schema diff to one target.",
    usage: "push",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [
      target,
      dryRun,
      allowProtected,
      allowPooler,
      allowBlocking,
      allowDataLoss,
      allowTableMove,
    ],
  }),
  spec({
    id: "pull",
    policy: "pull",
    words: ["pull"],
    summary: "Write table files and a schema from one database.",
    usage: "pull",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: "directory",
    flags: [
      target,
      allowPooler,
      {
        name: "namespace",
        type: "string",
        multiple: true,
        hint: "<name> selects a Postgres schema. The config word is namespace. Repeat it, or separate names with a comma.",
      },
      {
        name: "import-ext",
        type: "string",
        hint: "ts, js, or none. Extension on relative imports. The default is ts.",
      },
      {
        name: "casing",
        type: "string",
        hint: "snake or camel. Opt-in. The default keeps each database name as the TypeScript key.",
      },
    ],
  }),
  spec({
    id: "seed",
    policy: "seed",
    words: ["seed"],
    summary: "Run a seed file on one target.",
    usage: "seed <file>",
    minOperands: 1,
    maxOperands: 1,
    missing: "okm seed needs a file.",
    usesDatabase: true,
    ownOut: false,
    flags: [target, allowProtected, allowPooler],
  }),
  spec({
    id: "protect add",
    policy: "store",
    words: ["protect", "add"],
    summary: "Record this target's fingerprint in the user protection store.",
    usage: "protect add",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [target],
  }),
  spec({
    id: "protect remove",
    policy: "store",
    words: ["protect", "remove"],
    summary:
      "Remove this target's fingerprint from the user protection store. A terminal is required.",
    usage: "protect remove",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [target],
  }),
  spec({
    id: "protect list",
    policy: "none",
    words: ["protect", "list"],
    summary: "Print fingerprints in the user protection store.",
    usage: "protect list",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: false,
    ownOut: false,
    loadsConfig: false,
    flags: [],
  }),
  spec({
    id: "raw sync",
    policy: "check",
    words: ["raw", "sync"],
    summary: "Describe static raw() calls and write the typed SQL lock.",
    usage: "raw sync",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [
      target,
      allowPooler,
      lockTimeout,
      statementTimeout,
      {
        name: "dry-run",
        short: "n",
        type: "boolean",
        hint: "Do not write. Exit 1 when the lock would change.",
      },
    ],
  }),
  spec({
    id: "schema",
    policy: "none",
    words: ["schema"],
    summary: "Print the JSON Schema for that command's --json data.",
    usage: "schema <command>",
    minOperands: 1,
    maxOperands: 4,
    missing: "okm schema needs a command.",
    usesDatabase: false,
    ownOut: false,
    loadsConfig: false,
    flags: [],
  }),
  spec({
    id: "init",
    policy: "none",
    words: ["init"],
    summary:
      "Write starter files for a package or selected workspace packages. Does not connect. This is not generate init.",
    usage: "init [dir]",
    minOperands: 0,
    maxOperands: 1,
    usesDatabase: false,
    ownOut: false,
    loadsConfig: false,
    flags: [
      yes,
      dryRun,
      { name: "dialect", type: "string", hint: "<postgres>." },
      {
        name: "driver",
        type: "string",
        hint: "<postgresjs|pg|bun-sql|pglite|neon>.",
      },
      { name: "dir", type: "string", hint: "<path> base directory for db files. Default db." },
      { name: "pm", type: "string", hint: "<bun|npm|pnpm|yarn>." },
      {
        name: "tenancy",
        type: "string",
        hint: "<none|column|schema|database>. Default none.",
      },
      { name: "install", type: "boolean", hint: "Install dependencies." },
      { name: "no-install", type: "boolean", hint: "Do not install dependencies." },
      {
        name: "force-file",
        type: "string",
        multiple: true,
        hint: "<path> replaces that one user-modified file. No short form.",
      },
      planHash,
      {
        name: "workspace",
        type: "string",
        multiple: true,
        hint: "<name|path> initialises that workspace. Repeat for more than one.",
      },
      {
        name: "all-workspaces",
        type: "boolean",
        hint: "Initialise every workspace package.",
      },
      {
        name: "shared",
        type: "boolean",
        hint: "One config in the shared database package. Apps are not given a config.",
      },
      {
        name: "agents",
        type: "string",
        multiple: true,
        hint: "<block|claude|agents|all> writes the AGENTS.md block and the CLAUDE.md import, and with claude or agents the okmodel skill. Repeat or separate with commas.",
      },
      {
        name: "no-agents",
        type: "boolean",
        hint: "Record that this project has no agent files. init does not ask again.",
      },
      {
        name: "limits",
        type: "boolean",
        hint: "Add limits to an unmodified generated client.ts. Otherwise print the snippet.",
      },
      {
        name: "time",
        type: "string",
        hint: "<iso|date|temporal> sets defaults.time in the schema. An initialised project gets it only in an unmodified generated schema.ts.",
      },
    ],
  }),
  spec({
    id: "agents status",
    policy: "none",
    words: ["agents", "status"],
    summary:
      "Report whether the AGENTS.md block, the CLAUDE.md import, and the skill are current. Exits 1 on drift.",
    usage: "agents status [dir]",
    minOperands: 0,
    maxOperands: 1,
    usesDatabase: false,
    ownOut: false,
    loadsConfig: false,
    flags: [],
  }),
  spec({
    id: "agents update",
    policy: "none",
    words: ["agents", "update"],
    summary:
      "Rewrite the AGENTS.md block and any unmodified skill from this package. Prints the diff first.",
    usage: "agents update [dir]",
    minOperands: 0,
    maxOperands: 1,
    usesDatabase: false,
    ownOut: false,
    loadsConfig: false,
    flags: [
      yes,
      dryRun,
      planHash,
      { name: "tenancy", type: "string", hint: "<none|column|schema|database> the block prints." },
      {
        name: "protected",
        type: "boolean",
        hint: "The block says protected targets are configured. No short form.",
      },
    ],
  }),
  spec({
    id: "agents remove",
    policy: "none",
    words: ["agents", "remove"],
    summary:
      "Delete the AGENTS.md block and the agent files whose hash still matches. Prints the diff first.",
    usage: "agents remove [dir]",
    minOperands: 0,
    maxOperands: 1,
    usesDatabase: false,
    ownOut: false,
    loadsConfig: false,
    flags: [yes, dryRun, planHash],
  }),
  spec({
    id: "roles apply",
    policy: "none",
    words: ["roles", "apply"],
    summary:
      "Create missing roles, align connection limits, and give the migration and app roles access to the schema. Does not change an existing password.",
    usage: "roles apply --admin-env <NAME>",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: false,
    ownOut: false,
    flags: [adminEnv, plain, allowWeak, generateFlag, envFile, transferSchemaOwnership],
  }),
  spec({
    id: "roles set-password",
    policy: "none",
    words: ["roles", "set-password"],
    summary:
      "Set one role password from its URL. The password is a client SCRAM verifier unless --plain is set.",
    usage: "roles set-password <role> --admin-env <NAME>",
    minOperands: 1,
    maxOperands: 1,
    missing: "roles set-password needs the role key.",
    usesDatabase: false,
    ownOut: false,
    flags: [adminEnv, plain, allowWeak, generateFlag, envFile],
  }),
  spec({
    id: "roles status",
    policy: "status",
    words: ["roles", "status"],
    summary: "Read role attributes, one login each, and unmanaged roles. JSON has no secrets.",
    usage: "roles status",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: true,
    ownOut: false,
    flags: [target],
  }),
  spec({
    id: "roles generate",
    policy: "none",
    words: ["roles", "generate"],
    summary: "Print random role URLs once, or write them to a git-ignored file.",
    usage: "roles generate",
    minOperands: 0,
    maxOperands: 0,
    usesDatabase: false,
    ownOut: false,
    flags: [envFile],
  }),
  spec({
    id: "call",
    policy: "seed",
    words: ["call"],
    summary: "Call a procedure. JSON output. --rollback runs it and rolls the transaction back.",
    usage: "call <routine> --arg name=value",
    minOperands: 1,
    maxOperands: 1,
    missing: "call needs a routine name.",
    usesDatabase: true,
    ownOut: false,
    flags: [
      target,
      allowProtected,
      {
        name: "arg",
        type: "string",
        multiple: true,
        hint: "name=value. Repeat for each argument. Types come from the declaration.",
      },
      {
        name: "rollback",
        type: "boolean",
        hint: "Run the call inside a transaction and roll it back. Refused when the procedure commits.",
      },
    ],
  }),
  spec({
    id: "partitions",
    policy: "status",
    words: ["partitions"],
    summary: "Read partition bounds, estimates, gaps, and days left in the last partition.",
    usage: "partitions <table>",
    minOperands: 1,
    maxOperands: 1,
    missing: "partitions needs a table name.",
    usesDatabase: true,
    ownOut: false,
    flags: [target],
  }),
  spec({
    id: "partitions maintain",
    policy: "contract",
    words: ["partitions", "maintain"],
    summary:
      "Create partitions up to ahead and apply keep. detach concurrently runs outside a transaction.",
    usage: "partitions maintain <table>",
    minOperands: 1,
    maxOperands: 1,
    missing: "partitions maintain needs a table name.",
    usesDatabase: true,
    ownOut: false,
    flags: [target, dryRun, allowProtected, recordDropped, lockTimeout, lockWait],
  }),
  spec({
    id: "access",
    policy: "status",
    words: ["access"],
    summary: "Read grants, grantors, and memberships for a table or a role.",
    usage: "access <table|role>",
    minOperands: 1,
    maxOperands: 1,
    missing: "access needs a table or a role.",
    usesDatabase: true,
    ownOut: false,
    flags: [target],
  }),
];

/** Command ids that have a JSON Schema for `data`. */
export const COMMAND_IDS: readonly string[] = commandOrder();

function commandOrder(): readonly string[] {
  return [...COMMANDS].map((command) => command.id).sort();
}

function spec(command: CommandSpec): CommandSpec {
  return command;
}

/**
 * Flags `parseArgs` should accept for one command, globals included.
 *
 * @param command - Matched command, or `undefined` when the word is unknown
 * @returns Flag specs
 */
export function flagsFor(command: CommandSpec | undefined): readonly FlagSpec[] {
  if (command === undefined) return GLOBAL_FLAGS;
  const globals =
    command.loadsConfig === false
      ? GLOBAL_FLAGS.filter((flag) => flag.name !== "config")
      : GLOBAL_FLAGS;
  return [...globals, ...command.flags];
}

/**
 * Long and short spellings a did-you-mean hint may offer.
 *
 * @param command - Matched command, or `undefined` for the global set
 * @returns Spellings including the leading dashes
 */
export function flagNames(command: CommandSpec | undefined): readonly string[] {
  const names: string[] = [];
  for (const flag of flagsFor(command)) {
    names.push(`--${flag.name}`);
    if (flag.short !== undefined) names.push(`-${flag.short}`);
  }
  return names;
}

/**
 * Help for one command, or the full table when `command` is omitted.
 *
 * @param command - Matched command
 * @returns Text including the trailing newline
 */
export function helpText(command: CommandSpec | undefined): string {
  if (command === undefined) return commandsTable();
  const lines = [command.usage, command.summary, "", "Flags:"];
  for (const flag of flagsFor(command)) lines.push(`  ${flagLine(flag)}`);
  return `${lines.join("\n")}\n`;
}

/**
 * The `okm` command table.
 *
 * @returns Text including the trailing newline
 */
export function commandsTable(): string {
  const lines = ["okm <command>", ""];
  const ordered = [...COMMANDS].sort((left, right) => (left.usage < right.usage ? -1 : 1));
  for (const command of ordered) lines.push(`  ${command.usage.padEnd(24)} ${command.summary}`);
  lines.push(
    "",
    "okm <command> --help prints that command.",
    "--config <path> loads that file on a command that reads a config. Otherwise the nearest okmodel.config.ts is used.",
    "--json prints one okm.cli/1 document.",
    "",
  );
  return `${lines.join("\n")}\n`;
}

function flagLine(flag: FlagSpec): string {
  const short = flag.short === undefined ? "" : `-${flag.short}, `;
  const value = flag.type === "string" ? " <value>" : "";
  const repeated = flag.multiple === true ? " (repeatable)" : "";
  return `${short}--${flag.name}${value}${repeated}  ${flag.hint}`;
}

/** Start of the flag table in `site/content/docs/reference/cli/index.mdx`. */
export const CLI_FLAG_TABLE_BEGIN = "{/* okm-cli-flags:begin */}";

/** End of the flag table in `site/content/docs/reference/cli/index.mdx`. */
export const CLI_FLAG_TABLE_END = "{/* okm-cli-flags:end */}";

/**
 * Markdown table of every flag a command parses.
 *
 * The handbook page between {@link CLI_FLAG_TABLE_BEGIN} and {@link CLI_FLAG_TABLE_END}
 * is this text. A flag that is not in the table is not a flag.
 *
 * `decision:a-parsed-flag-is-read-or-it-is-unknown`
 *
 * @returns The table, with no trailing newline
 */
export function renderCliFlagTable(): string {
  const rows: { readonly spelling: string; readonly commands: string }[] = [];
  const seen = new Set<string>();
  const push = (flag: FlagSpec, commands: string): void => {
    if (seen.has(flag.name)) return;
    seen.add(flag.name);
    rows.push({ spelling: flagSpelling(flag), commands });
  };
  for (const flag of GLOBAL_FLAGS) {
    if (flag.name !== "config") {
      push(flag, "every command");
      continue;
    }
    const readers = COMMANDS.filter((command) => command.loadsConfig !== false)
      .map((command) => command.id)
      .sort();
    push(flag, readers.map((id) => `\`${id}\``).join(", "));
  }
  const byName = new Map<string, { id: string; flag: FlagSpec }[]>();
  for (const command of COMMANDS) {
    for (const flag of command.flags) {
      const row = byName.get(flag.name) ?? [];
      row.push({ id: command.id, flag });
      byName.set(flag.name, row);
    }
  }
  for (const name of [...byName.keys()].sort()) {
    const pairs = byName.get(name) ?? [];
    const ids = pairs.map((pair) => pair.id).sort();
    const sameShort = pairs.every((pair) => pair.flag.short === pairs[0]?.flag.short);
    const sameType = pairs.every((pair) => pair.flag.type === pairs[0]?.flag.type);
    const sample = pairs[0]?.flag;
    if (sample === undefined) continue;
    const shown: FlagSpec =
      sameShort && sameType ? sample : { name: sample.name, hint: sample.hint, type: "boolean" };
    let commands = ids.map((id) => `\`${id}\``).join(", ");
    if (!sameShort) {
      const noted = pairs
        .filter((pair) => pair.flag.short !== undefined)
        .map((pair) => `\`-${pair.flag.short ?? ""}\` on \`${pair.id}\``);
      if (noted.length > 0) commands = `${commands}. Short form: ${noted.join(", ")}`;
    }
    if (!sameType) {
      const valued = pairs
        .filter((pair) => pair.flag.type === "string")
        .map((pair) => `\`${pair.id}\``);
      if (valued.length > 0) commands = `${commands}. Takes a value on ${valued.join(", ")}`;
    }
    push(shown, commands);
  }
  const lines = ["| Flag | Commands |", "| --- | --- |"];
  for (const row of rows) lines.push(`| ${row.spelling} | ${row.commands} |`);
  return lines.join("\n");
}

function flagSpelling(flag: FlagSpec): string {
  const value = flag.type === "string" ? " <value>" : "";
  const long = `\`--${flag.name}${value}\``;
  if (flag.short === undefined) return long;
  return `${long}, \`-${flag.short}${value}\``;
}
