/**
 * `okm` argument parsing.
 *
 * The command word selects a row of {@link COMMANDS}. `node:util` `parseArgs`
 * then parses that row with `strict: true`. A parse error is exit 2.
 */

import { parseArgs, type ParseArgsConfig } from "node:util";

import { nearestName } from "../../contracts/nearest.js";
import { parseDuration } from "../../contracts/option.js";
import { OkmError } from "../../contracts/error.js";
import { tagOutcome } from "./outcome.js";
import type { Casing } from "../../dialects/pg/casing.js";
import { drizzleCasingValue, type DrizzleCasing } from "../migrate/drizzle-casing.js";
import { COMMANDS, flagNames, flagsFor, type CommandSpec } from "./spec.js";

/** One parsed invocation. Guard flags are booleans with no environment variable. */
export type ParsedCli = {
  /** Envelope `command`, or `null` for a bare help or version request. */
  readonly command: string | null;
  /** Matched spec. Absent for bare help, version, or an unknown word. */
  readonly spec: CommandSpec | undefined;
  readonly help: boolean;
  readonly version: boolean;
  readonly verbose: boolean;
  readonly json: boolean;
  readonly config: string | undefined;
  readonly target: string | undefined;
  readonly out: string | undefined;
  readonly allowProtected: boolean;
  /**
   * `--allow-contract-gap` on `okm migrate apply --fleet`.
   *
   * Skips the contract-order gate only. It does not lift per-target protection.
   */
  readonly allowContractGap: boolean;
  readonly allowPooler: boolean;
  /** `--allow-blocking` on apply and push. Not read from the environment. */
  readonly allowBlocking: boolean;
  /** `okm push --allow-data-loss`. Not read from the environment. */
  readonly allowDataLoss: boolean;
  /** `okm push --allow-table-move`. Not read from the environment. */
  readonly allowTableMove: boolean;
  /** `okm partitions maintain --record-dropped`. */
  readonly recordDropped: boolean;
  readonly dryRun: boolean;
  readonly provision: boolean;
  readonly replace: readonly string[];
  /** `--rename table.old=new`, repeated. */
  readonly renames: readonly string[];
  /** `--drop-and-add`. */
  readonly dropAndAdd: boolean;
  /** `--fill table.column=<sql>`, repeated. */
  readonly fills: readonly string[];
  /** `--ack CODE=reason`, repeated. */
  readonly allows: readonly string[];
  /** `okm call --arg name=value`, repeated. */
  readonly args: readonly string[];
  /** `okm call --rollback`. */
  readonly rollback: boolean;
  /** `okm pull --namespace`, repeated. */
  readonly schemas: readonly string[];
  /** `okm pull --import-ext`. `ts` when the flag is absent. */
  readonly importExt: "ts" | "js" | "none";
  /** `okm pull --casing`. Absent keeps database names verbatim. */
  readonly casing: Casing | undefined;
  /** `okm import drizzle --drizzle-casing`. Absent detects casing. */
  readonly drizzleCasing: DrizzleCasing | undefined;
  readonly url: string | undefined;
  readonly lockTimeoutMs: number | undefined;
  /** `okm migrate apply --lock-wait`. */
  readonly lockWaitMs: number | undefined;
  readonly statementTimeoutMs: number | undefined;
  /** `okm migrate resolve --allow-unverified`. Long form only. */
  readonly allowUnverified: boolean;
  /** `okm check --lint-only`. Lint and do not open a database. */
  readonly lintOnly: boolean;
  /** `okm init --yes`. Other commands leave this false. */
  readonly yes: boolean;
  /** `okm init --dialect`. */
  readonly dialect: string | undefined;
  /** `okm init --driver`. */
  readonly driver: string | undefined;
  /** `okm init --dir`. The db directory, not the project operand. */
  readonly dbDir: string | undefined;
  /** `okm init --pm`. */
  readonly pm: string | undefined;
  /** `okm init --tenancy`. */
  readonly tenancy: string | undefined;
  /** `okm init --install`. */
  readonly install: boolean;
  /** `okm init --no-install`. */
  readonly noInstall: boolean;
  /** `okm init --force-file`. */
  readonly forceFile: readonly string[];
  /** `okm doctor --production`. */
  readonly production: boolean;
  /** `okm doctor --bundle`. */
  readonly bundle: boolean;
  /** `okm doctor --bundle --force-file`. A boolean there; `okm init` takes paths. */
  readonly overwrite: boolean;
  /** `okm init --plan-hash`. */
  readonly planHash: string | undefined;
  /** `okm init --workspace`. Repeatable package name or path. */
  readonly workspace: readonly string[];
  /** `okm init --all-workspaces`. */
  readonly allWorkspaces: boolean;
  /** `okm init --shared`. One database package. */
  readonly shared: boolean;
  /** `okm init --agents`. Targets, repeatable or comma-separated. */
  readonly agents: readonly string[];
  /** `okm init --no-agents`. */
  readonly noAgents: boolean;
  /** `okm init --limits`. Adds limits to an unmodified generated client. */
  readonly limits: boolean;
  /** `okm init --time`. `iso`, `date`, or `temporal`. */
  readonly time: string | undefined;
  /** `okm agents update --protected`. */
  readonly protectedFlag: boolean;
  /** `okm roles --admin-env`. A variable name. */
  readonly adminEnv: string | undefined;
  /** `okm roles set-password --plain`. */
  readonly plain: boolean;
  /** `okm roles --allow-weak-password`. */
  readonly allowWeakPassword: boolean;
  /** `okm roles apply --transfer-schema-ownership`. */
  readonly transferSchemaOwnership: boolean;
  /** `okm roles --generate`. */
  readonly generate: boolean;
  /** `okm roles --env-file`. */
  readonly envFile: string | undefined;
  /** `okm migrate --fleet`. */
  readonly fleet: boolean;
  /** `okm migrate status --fleet --drift`. */
  readonly drift: boolean;
  /** `okm migrate apply --fleet --plan-file`. */
  readonly planFile: string | undefined;
  /** `okm migrate apply --fleet --group`. */
  readonly group: string | undefined;
  /** `okm migrate --fleet --target`, repeated. Empty when `--fleet` is absent. */
  readonly only: readonly string[];
  /** `okm migrate apply --fleet --parallel`. */
  readonly parallel: number | undefined;
  /** `okm migrate apply --fleet --max-failures`, still a string (`2%`, `all`). */
  readonly maxFailures: string | undefined;
  /** `okm migrate apply --fleet --report`. */
  readonly report: string | undefined;
  /** Positionals after the command words. */
  readonly operands: readonly string[];
};

const GROUP_FIX: Readonly<Record<string, string>> = {
  migrate: "Use okm migrate plan, apply, status, resolve, verify, or baseline.",
  ext: "Use okm ext list, okm ext verify, okm ext scaffold, or okm ext test.",
  catalog: "Use okm catalog export.",
  raw: "Use okm raw sync.",
  agents: "Use okm agents status, okm agents update, or okm agents remove.",
  roles: "Use okm roles apply, set-password, status, or generate.",
  import: "Use okm import drizzle <path>.",
  driver: "Use okm driver test <driver>.",
};

const VALUE_SHORTS = new Set(["c", "t", "o"]);
const BOOLEAN_SHORTS = new Set(["h", "V", "v", "n", "y"]);

/**
 * Whether `argv` contains `--json` as a flag, not as another flag's value.
 *
 * A usage error still emits an envelope when this is true.
 *
 * @param argv - Arguments after the program name
 * @returns `true` when `--json` was given
 */
export function argvHasJson(argv: readonly string[]): boolean {
  const valueFlags = valueFlagSet();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--") return false;
    if (arg === "--json") return true;
    if (!arg.startsWith("-") || arg === "-") continue;
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (eq === -1 && consumesNext(arg, valueFlags, argv[index + 1])) index += 1;
    if (flag === "--json") return true;
  }
  return false;
}

/**
 * `okm help OKM1520` as `okm doctor OKM1520`, so both print one page.
 *
 * Any other `help` is left alone and prints the command list as before.
 *
 * @param argv - Arguments after the program name
 * @returns The rewritten arguments, or `undefined`
 */
function helpAsDoctor(argv: readonly string[]): readonly string[] | undefined {
  const words = commandWords(argv);
  const code = words[1];
  if (words[0] !== "help" || words.length !== 2 || code === undefined) return undefined;
  if (!/^okm\d+$/i.test(code)) return undefined;
  const at = argv.indexOf("help");
  const rewritten = [...argv];
  rewritten[at] = "doctor";
  const place = argv.indexOf(code, at + 1);
  rewritten[place] = code.toUpperCase();
  return rewritten;
}

/**
 * Command id named by `argv`, when the words match a command.
 *
 * Flag errors still name that command. An unknown command is `null`.
 *
 * @param argv - Arguments after the program name
 * @returns The command id, or `null`
 */
export function commandId(argv: readonly string[]): string | null {
  const words = commandWords(argv);
  if (words.length === 0 || words[0] === "help") return null;
  return matchCommand(words)?.spec.id ?? null;
}

/**
 * Parses one invocation.
 *
 * `--allow-protected`, `--allow-pooler`, `--allow-data-loss`,
 * `--allow-table-move`, and `--replace`
 * are not read from the environment. `-f` is not a short form.
 *
 * @param argv - Arguments after the program name
 * @returns The invocation
 * @throws OkmError tagged `usage` when the arguments are not accepted
 */
export function parseCli(argv: readonly string[]): ParsedCli {
  const asDoctor = helpAsDoctor(argv);
  if (asDoctor !== undefined) return parseCli(asDoctor);
  if (argv.length === 0 || argv[0] === "help") {
    return blank({ help: true, json: argvHasJson(argv) });
  }
  const words = commandWords(argv);
  if (words[0] === "help") return blank({ help: true, json: argvHasJson(argv) });
  const matched = matchCommand(words);
  if (matched === undefined && words[0] === "migrate" && words[1] === "check") {
    throw usage("okm migrate check was renamed.", "Use okm migrate verify.");
  }
  if (matched === undefined && words[0] === "ext" && words[1] === "check") {
    throw usage("okm ext check was renamed.", "Use okm ext verify.");
  }
  if (matched === undefined && words[0] === "migrate" && DOWN_WORDS.has(words[1] ?? "")) {
    // Same exit code as an unknown command, with the sentence the docs promise.
    throw usage(
      "There is no down migration.",
      "Recovery is a new forward migration: change schema.ts, run okm generate, then okm migrate apply. A contract step cannot be undone; an expand step is undone by deploying the previous release.",
    );
  }
  if (matched === undefined && words.length > 0) {
    const group = GROUP_FIX[words[0] ?? ""];
    if (group !== undefined) throw usage(`Unknown command ${words.join(" ")}.`, group);
    const hint = nearestName(words[0] ?? "", commandHeads());
    const name = words.join(" ");
    throw usage(
      `Unknown command ${name}.`,
      hint === undefined
        ? "Run okm --help for the command list."
        : `Run okm --help for the command list. Did you mean ${hint}?`,
      hint,
    );
  }
  const spec = matched?.spec;
  if (spec !== undefined) refuseOldProtected(argv, spec);
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(parseConfig(argv, spec));
  } catch (error) {
    throw fromParseError(error, spec);
  }
  const values = parsed.values;
  if (repeatedConfig(parsed.tokens) !== undefined) {
    throw usage("--config was passed more than once.", "Pass --config once.");
  }
  const help = values.help === true;
  const version = values.version === true;
  const operands = spec === undefined ? words : words.slice(spec.words.length);
  const fleet = values.fleet === true;
  if (!help && !version && spec !== undefined) {
    const minOperands = spec.id === "migrate plan" && fleet ? 0 : spec.minOperands;
    if (operands.length < minOperands) {
      throw usage(spec.missing ?? `okm ${spec.id} needs an argument.`, `Pass ${spec.usage}.`);
    }
    if (operands.length > spec.maxOperands) {
      throw usage(
        `Unexpected argument ${operands[spec.maxOperands] ?? ""}.`,
        `Pass ${spec.usage}.`,
      );
    }
  }
  const config = stringValue(values.config);
  const out = stringValue(values.out);
  if (
    out !== undefined &&
    spec !== undefined &&
    spec.ownOut === false &&
    values.json !== true &&
    !(spec.ownOutFlag !== undefined && values[spec.ownOutFlag] === true) &&
    !help &&
    !version
  ) {
    throw usage("--out needs --json for this command.", "Pass --json --out <file>, or drop --out.");
  }
  if (!help && !version) refuseOldProtected(argv, spec);
  if (!help && !version) refuseDoctorMix(spec, values, operands);
  if (!help && !version) refuseFleetMix(spec, values, fleet, operands);
  const targets = stringList(values.target);
  if (!help && !version && !fleet && targets.length > 1) {
    throw usage(
      "--target was passed more than once.",
      "Pass --target once, or --fleet --target <name> for each database.",
    );
  }
  const renames = stringList(values.rename);
  const fills = stringList(values.fill);
  const allows = stringList(values.ack);
  if (!help && !version) {
    for (const flag of renames) {
      if (!/^[A-Za-z_][\w$]*\.[A-Za-z_][\w$]*=[A-Za-z_][\w$]*$/.test(flag)) {
        throw usage("--rename needs table.old=new.", "Pass --rename <table>.<old>=<new>.");
      }
    }
    for (const flag of fills) {
      if (!/^[A-Za-z_][\w$]*\.[A-Za-z_][\w$]*=\S[\s\S]*$/.test(flag)) {
        throw usage(
          "--fill needs table.column=<sql expression>.",
          "Pass --fill <table>.<column>=<sql expression>.",
        );
      }
    }
  }
  if (!help && !version) {
    for (const flag of allows) {
      if (!/^OKM\d{4}=[^\r\n]*\S[^\r\n]*$/.test(flag)) {
        throw usage(
          "--ack needs CODE=reason, and the reason must not be empty.",
          'Pass --ack <CODE>="<reason>", for example --ack OKM1528="emails are unique already".',
        );
      }
    }
  }
  return {
    command: spec?.id ?? null,
    spec,
    help,
    version,
    verbose: values.verbose === true,
    json: values.json === true,
    ...(config === undefined ? { config: undefined } : { config }),
    ...(targets.length === 0 ? { target: undefined } : { target: targets[targets.length - 1] }),
    ...(out === undefined ? { out: undefined } : { out }),
    allowProtected: values["allow-protected"] === true,
    allowContractGap: values["allow-contract-gap"] === true,
    allowPooler: values["allow-pooler"] === true,
    allowBlocking: values["allow-blocking"] === true,
    allowDataLoss: values["allow-data-loss"] === true,
    allowTableMove: values["allow-table-move"] === true,
    recordDropped: values["record-dropped"] === true,
    dryRun: values["dry-run"] === true,
    provision: values.provision === true,
    replace: stringList(values.replace),
    renames,
    dropAndAdd: values["drop-and-add"] === true,
    fills,
    allows,
    args: stringList(values.arg),
    rollback: values.rollback === true,
    schemas: schemasOf(values.namespace),
    importExt: importExtOf(stringValue(values["import-ext"])),
    casing: casingOf(stringValue(values.casing)),
    drizzleCasing: drizzleCasingOf(stringValue(values["drizzle-casing"])),
    url: stringValue(values.url),
    lockTimeoutMs: duration(values["lock-timeout"], "--lock-timeout"),
    lockWaitMs: duration(values["lock-wait"], "--lock-wait"),
    statementTimeoutMs: duration(values["statement-timeout"], "--statement-timeout"),
    allowUnverified: values["allow-unverified"] === true,
    lintOnly: values["lint-only"] === true,
    yes: values.yes === true,
    dialect: stringValue(values.dialect),
    driver: stringValue(values.driver),
    dbDir: stringValue(values.dir),
    pm: stringValue(values.pm),
    tenancy: stringValue(values.tenancy),
    install: values.install === true,
    noInstall: values["no-install"] === true,
    forceFile: stringList(values["force-file"]),
    production: values.production === true,
    bundle: values.bundle === true,
    overwrite: spec?.id === "doctor" && values["force-file"] === true,
    planHash: stringValue(values["plan-hash"]),
    workspace: stringList(values.workspace),
    allWorkspaces: values["all-workspaces"] === true,
    shared: values.shared === true,
    agents: stringList(values.agents),
    noAgents: values["no-agents"] === true,
    limits: values.limits === true,
    time: stringValue(values.time),
    protectedFlag: values.protected === true,
    adminEnv: stringValue(values["admin-env"]),
    plain: values.plain === true,
    allowWeakPassword: values["allow-weak-password"] === true,
    transferSchemaOwnership: values["transfer-schema-ownership"] === true,
    generate: values.generate === true,
    envFile: stringValue(values["env-file"]),
    fleet,
    drift: values.drift === true,
    planFile: stringValue(values["plan-file"]),
    group: stringValue(values.group),
    only: fleet ? targets : [],
    parallel: parallelOf(values.parallel),
    maxFailures: stringValue(values["max-failures"]),
    report: stringValue(values.report),
    operands,
  };
}

function refuseDoctorMix(
  spec: CommandSpec | undefined,
  values: Record<string, unknown>,
  operands: readonly string[],
): void {
  if (spec?.id !== "doctor") return;
  if (values.production === true) {
    if (values.bundle === true) {
      throw usage(
        "--production connects and --bundle does not.",
        "Run okm doctor --production and okm doctor --bundle separately.",
      );
    }
    if (operands.length > 0) {
      throw usage(
        "--production does not take an error code.",
        "Run okm doctor --production on its own.",
      );
    }
  } else if (values["allow-pooler"] === true) {
    throw usage(
      "--allow-pooler needs --production.",
      "Pass okm doctor --production --allow-pooler.",
    );
  }
  if (values.bundle !== true) {
    if (values["force-file"] === true) {
      throw usage("--force-file needs --bundle.", "Pass okm doctor --bundle --force-file.");
    }
    return;
  }
  if (operands.length > 0) {
    throw usage("--bundle does not take an error code.", "Run okm doctor --bundle on its own.");
  }
  if (values.target !== undefined) {
    throw usage(
      "--bundle does not connect, so it has no target.",
      "Drop --target, or run okm doctor without --bundle.",
    );
  }
}

function blank(flags: { readonly help: boolean; readonly json: boolean }): ParsedCli {
  return {
    command: null,
    spec: undefined,
    help: flags.help,
    version: false,
    verbose: false,
    json: flags.json,
    config: undefined,
    target: undefined,
    out: undefined,
    allowProtected: false,
    allowContractGap: false,
    allowPooler: false,
    allowBlocking: false,
    allowDataLoss: false,
    allowTableMove: false,
    recordDropped: false,
    dryRun: false,
    provision: false,
    replace: [],
    renames: [],
    dropAndAdd: false,
    fills: [],
    allows: [],
    args: [],
    rollback: false,
    schemas: [],
    importExt: "ts",
    casing: undefined,
    drizzleCasing: undefined,
    url: undefined,
    lockTimeoutMs: undefined,
    lockWaitMs: undefined,
    statementTimeoutMs: undefined,
    allowUnverified: false,
    lintOnly: false,
    yes: false,
    dialect: undefined,
    driver: undefined,
    dbDir: undefined,
    pm: undefined,
    tenancy: undefined,
    install: false,
    noInstall: false,
    forceFile: [],
    production: false,
    bundle: false,
    overwrite: false,
    planHash: undefined,
    workspace: [],
    allWorkspaces: false,
    shared: false,
    agents: [],
    noAgents: false,
    limits: false,
    time: undefined,
    protectedFlag: false,
    adminEnv: undefined,
    plain: false,
    allowWeakPassword: false,
    transferSchemaOwnership: false,
    generate: false,
    envFile: undefined,
    fleet: false,
    drift: false,
    planFile: undefined,
    group: undefined,
    only: [],
    parallel: undefined,
    maxFailures: undefined,
    report: undefined,
    operands: [],
  };
}

function refuseFleetMix(
  spec: CommandSpec | undefined,
  values: Record<string, unknown>,
  fleet: boolean,
  operands: readonly string[],
): void {
  const fleetOnly =
    values.drift === true ||
    values["plan-file"] !== undefined ||
    values.group !== undefined ||
    values.parallel !== undefined ||
    values["max-failures"] !== undefined ||
    values.report !== undefined;
  if (!fleet && fleetOnly) {
    throw usage("That flag needs --fleet.", "Pass --fleet, or drop the flag.");
  }
  if (!fleet) return;
  if (values["plan-hash"] !== undefined) {
    throw usage(
      "--plan-hash is for one target.",
      "Pass --plan-file <file> with --fleet, or drop --fleet and pass --plan-hash <hash>.",
    );
  }
  if (spec?.id === "migrate plan" && operands.length > 0) {
    throw usage("okm migrate plan --fleet does not take a name.", "Drop the plan name.");
  }
  if (values.drift === true && spec?.id !== "migrate status") {
    throw usage("--drift is for okm migrate status --fleet.", "Drop --drift on this command.");
  }
}

/** `--protected yes` was a value. The flag is now boolean. */
function refuseOldProtected(argv: readonly string[], spec: CommandSpec | undefined): void {
  if (spec?.id !== "agents update") return;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--protected=yes" || arg === "--protected=no") {
      throw usage("--protected takes no value.", "Pass --protected. It is a boolean flag.");
    }
    if (arg === "--protected") {
      const next = argv[index + 1];
      if (next === "yes" || next === "no") {
        throw usage("--protected takes no value.", "Pass --protected. It is a boolean flag.");
      }
    }
  }
}

function parallelOf(value: unknown): number | undefined {
  const text = stringValue(value);
  if (text === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(text)) {
    throw usage("--parallel needs an integer of 1 or more.", "Pass --parallel 4.");
  }
  return Number(text);
}

function parseConfig(argv: readonly string[], spec: CommandSpec | undefined): ParseArgsConfig {
  const options: NonNullable<ParseArgsConfig["options"]> = {};
  for (const flag of flagsFor(spec)) {
    options[flag.name] = {
      type: flag.type,
      ...(flag.short === undefined ? {} : { short: flag.short }),
      ...(flag.multiple === true ? { multiple: true } : {}),
    };
  }
  return {
    args: [...argv],
    options,
    strict: true,
    allowPositionals: true,
    tokens: true,
  };
}

function commandHeads(): readonly string[] {
  const heads = new Set<string>();
  for (const command of COMMANDS) {
    const head = command.words[0];
    if (head !== undefined) heads.add(head);
  }
  return [...heads];
}

function matchCommand(words: readonly string[]): { readonly spec: CommandSpec } | undefined {
  let found: CommandSpec | undefined;
  let length = 0;
  for (const command of COMMANDS) {
    if (command.words.length > words.length) continue;
    if (command.words.length <= length) continue;
    if (command.words.every((word, index) => words[index] === word)) {
      found = command;
      length = command.words.length;
    }
  }
  return found === undefined ? undefined : { spec: found };
}

function commandWords(argv: readonly string[]): readonly string[] {
  const valueFlags = valueFlagSet();
  const words: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--") {
      words.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("-") && arg !== "-") {
      const eq = arg.indexOf("=");
      if (eq === -1 && consumesNext(arg, valueFlags, argv[index + 1])) index += 1;
      continue;
    }
    words.push(arg);
  }
  return words;
}

function valueFlagSet(): ReadonlySet<string> {
  const names = new Set<string>();
  for (const command of COMMANDS) {
    for (const flag of flagsFor(command)) {
      if (flag.type !== "string") continue;
      names.add(`--${flag.name}`);
      if (flag.short !== undefined) names.add(`-${flag.short}`);
    }
  }
  return names;
}

/**
 * Whether `arg` takes the next argument as its value.
 *
 * A flag name can be a string flag for one command and a boolean for another
 * (`--force-file`). A next argument that is itself a flag is never a value,
 * so the boolean spelling does not swallow `--out`.
 */
function consumesNext(
  arg: string,
  valueFlags: ReadonlySet<string>,
  next: string | undefined,
): boolean {
  if (next !== undefined && next.startsWith("-") && next.length > 1) return false;
  if (arg.startsWith("--")) return valueFlags.has(arg);
  const body = arg.slice(1);
  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index] ?? "";
    if (VALUE_SHORTS.has(ch)) return index === body.length - 1;
    if (!BOOLEAN_SHORTS.has(ch)) return false;
  }
  return false;
}

function fromParseError(error: unknown, spec: CommandSpec | undefined): OkmError {
  const message = error instanceof Error ? error.message : String(error);
  const unknown = /Unknown option '([^']+)'/.exec(message);
  if (unknown !== null) {
    const flag = unknown[1] ?? "";
    const bare = flag.replace(/^-+/, "");
    const retired = spec === undefined ? undefined : RETIRED[spec.id]?.[bare];
    if (retired !== undefined) return usage(`Unknown flag ${flag}.`, retired);
    const names = flagNames(spec);
    const hint = nearestName(
      bare,
      names.map((item) => item.replace(/^-+/, "")),
    );
    const spelled =
      hint === undefined ? undefined : names.find((item) => item.replace(/^-+/, "") === hint);
    const fix =
      spelled === undefined
        ? `Use okm ${spec?.id ?? ""} --help for the flags this command accepts.`.replace("  ", " ")
        : `Did you mean ${spelled}?`;
    return usage(`Unknown flag ${flag}.`, fix, spelled);
  }
  const missing = /Option '([^']+)'/.exec(message);
  if (missing !== null && message.includes("argument missing")) {
    const raw = missing[1] ?? "";
    const long = /--([a-z0-9-]+)/.exec(raw);
    const name = long?.[1] ?? raw;
    return missingValue(name);
  }
  return usage(message.split("\n")[0] ?? "Could not parse arguments.", "Run okm --help.");
}

function missingValue(name: string): OkmError {
  if (name === "target") {
    return usageCode("OKM1853", "--target needs a name.", "Pass --target <name>.");
  }
  if (name === "replace") {
    return usageCode(
      "OKM1541",
      "--replace needs table.column.old=new.",
      "Pass --replace <table>.<column>.<old>=<new>.",
    );
  }
  if (name === "rename") {
    return usage("--rename needs table.old=new.", "Pass --rename <table>.<old>=<new>.");
  }
  if (name === "fill") {
    return usage(
      "--fill needs table.column=<sql expression>.",
      "Pass --fill <table>.<column>=<sql expression>.",
    );
  }
  if (name === "ack") {
    return usage(
      "--ack needs CODE=reason, and the reason must not be empty.",
      'Pass --ack <CODE>="<reason>", for example --ack OKM1528="emails are unique already".',
    );
  }
  if (name === "config") {
    return usage("--config needs a path.", "Pass --config <path> to okmodel.config.ts.");
  }
  if (name === "out") return usage("--out needs a file.", "Pass --out <file>.");
  if (name === "url")
    return usage("okm driver test --url needs a postgres URL.", "Pass --url <postgres-url>.");
  if (name === "namespace") return usage("--namespace needs a name.", "Pass --namespace <name>.");
  if (name === "lock-timeout" || name === "lock-wait" || name === "statement-timeout") {
    return usage(
      `--${name} needs a duration.`,
      `Pass --${name} <duration>, such as 500, 30s, or 2m.`,
    );
  }
  if (name === "dialect") return usage("--dialect needs a name.", "Pass --dialect postgres.");
  if (name === "driver") {
    return usage(
      "--driver needs a name.",
      "Pass --driver postgresjs, pg, bun-sql, pglite, or neon.",
    );
  }
  if (name === "dir") return usage("--dir needs a path.", "Pass --dir <path>.");
  if (name === "pm") return usage("--pm needs a name.", "Pass --pm bun, npm, pnpm, or yarn.");
  if (name === "tenancy") {
    return usage("--tenancy needs a mode.", "Pass --tenancy none, column, schema, or database.");
  }
  if (name === "force-file")
    return usage("--force-file needs a path.", "Pass --force-file <path>.");
  if (name === "plan-hash") return usage("--plan-hash needs a hash.", "Pass --plan-hash <hash>.");
  if (name === "workspace") {
    return usage("--workspace needs a name or path.", "Pass --workspace <name>.");
  }
  return usage(`--${name} needs a value.`, `Pass --${name} <value>.`);
}

function repeatedConfig(
  tokens:
    | readonly { readonly kind: string; readonly name?: string; readonly value?: unknown }[]
    | undefined,
): string | undefined {
  if (tokens === undefined) return undefined;
  let seen: string | undefined;
  for (const token of tokens) {
    if (token.kind !== "option" || token.name !== "config") continue;
    const value = typeof token.value === "string" ? token.value : "";
    if (seen === undefined) {
      seen = value;
      continue;
    }
    if (seen !== value) return value;
  }
  return undefined;
}

/**
 * `--lock-timeout`, `--statement-timeout`, and `--lock-wait`.
 *
 * A bare integer is milliseconds. Digits and `ms`, `s`, `m`, `h`, or `d` are the string form.
 */
function duration(value: unknown, flag: string): number | undefined {
  const text = stringValue(value);
  if (text === undefined) return undefined;
  const parsed = /^\d+$/.test(text) ? parseDuration(Number(text)) : parseDuration(text);
  if (parsed === undefined) {
    throw usage(
      `${flag} needs a duration.`,
      `Pass ${flag} <duration>, such as 500, 30s, 2m, 1h, or 1d.`,
    );
  }
  return parsed;
}

function casingOf(value: string | undefined): Casing | undefined {
  if (value === undefined) return undefined;
  if (value === "snake" || value === "camel") return value;
  throw usage("--casing accepts snake or camel.", "Pass --casing snake or --casing camel.");
}

function drizzleCasingOf(value: string | undefined): DrizzleCasing | undefined {
  if (value === undefined) return undefined;
  const casing = drizzleCasingValue(value);
  if (casing !== undefined) return casing;
  throw usage(
    "--drizzle-casing accepts snake_case, camelCase, or none.",
    "Pass --drizzle-casing snake_case, --drizzle-casing camelCase, or --drizzle-casing none.",
  );
}

function importExtOf(value: string | undefined): "ts" | "js" | "none" {
  if (value === undefined || value === "ts") return "ts";
  if (value === "js" || value === "none") return value;
  throw usage(
    "--import-ext accepts ts, js, or none.",
    "Pass --import-ext ts, --import-ext js, or --import-ext none.",
  );
}

function schemasOf(value: unknown): readonly string[] {
  const items = stringList(value);
  const names: string[] = [];
  for (const item of items)
    names.push(
      ...item
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    );
  return names;
}

function stringList(value: unknown): readonly string[] {
  if (typeof value === "string") return value.length === 0 ? [] : [value];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value)) {
    const last = value[value.length - 1];
    if (typeof last === "string" && last.length > 0) return last;
  }
  return undefined;
}

/** Words people type for a down migration. None exists (D104). */
const DOWN_WORDS: ReadonlySet<string> = new Set(["rollback", "down", "undo"]);

/**
 * A flag that was renamed. The fix names the new form. OKM1895, same as any unknown flag.
 *
 * `decision:one-target-shape-one-cli-vocabulary`
 */
const RETIRED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "migrate resolve": {
    "accept-unverified": "Use --allow-unverified.",
    applied: "Pass applied after the step: okm migrate resolve <step> applied.",
    retry: "Pass retry after the step: okm migrate resolve <step> retry.",
  },
  "roles apply": {
    "accept-weak-password": "Use --allow-weak-password.",
  },
  "roles set-password": {
    "accept-weak-password": "Use --allow-weak-password.",
  },
  generate: {
    allow: 'Use --ack <CODE>="<reason>".',
  },
  "raw sync": {
    check: "Use --dry-run.",
  },
  pull: {
    schema: "Use --namespace <name>.",
  },
  "migrate apply": {
    plan: "Use --plan-file <file> with --fleet, or --plan-hash <hash> for one target.",
    only: "Use --target <name>. Repeat --target with --fleet.",
  },
  "migrate plan": {
    only: "Use --target <name> with --fleet.",
  },
  "migrate status": {
    only: "Use --target <name> with --fleet.",
  },
};

function usage(message: string, fix: string, suggestion?: string): OkmError {
  return tagOutcome(
    new OkmError("OKM1895", message, {
      fix: suggestion === undefined ? { summary: fix } : { summary: fix, suggestion },
    }),
    "usage",
  );
}

function usageCode(code: string, message: string, fix: string): OkmError {
  return tagOutcome(new OkmError(code, message, { fix: { summary: fix } }), "usage");
}
