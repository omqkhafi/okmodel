/**
 * The guard for a statement that grants or revokes PUBLIC.
 *
 * Such a statement needs `--allow-protected`, except for the revokes a
 * migration writes about what it makes itself: nothing could have been granted
 * or taken away there before the migration ran.
 */

import { OkmError } from "../../contracts/error.js";
import { closingParen, qualifiedNameAt, splitTop } from "../../dialects/sql-scan.js";
import type { PlanStep } from "./plan.js";
import { sqlStatements } from "./sql-lex.js";

type MigrationStep = { readonly index: number; readonly step: PlanStep };

const NAME = String.raw`(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)`;
const QUALIFIED = String.raw`(${NAME}(?:\.${NAME})?)`;
const CREATE_TABLE = new RegExp(
  String.raw`^\s*create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?${QUALIFIED}`,
  "i",
);
const REVOKE_ON_TABLE = new RegExp(
  String.raw`^revoke\s+[^;]*?\bon\s+(?:table\s+)?${QUALIFIED}\s+from\s+public$`,
  "i",
);
const CREATE_ROUTINE = /^create\s+(?:or\s+replace\s+)?(function|procedure)\s+/i;
const REVOKE_ON_ROUTINE =
  /^revoke\s+(?:execute|all(?:\s+privileges)?)\s+on\s+(function|procedure)\s+/i;
/** A default privilege covers only the functions made after it. */
const REVOKE_DEFAULT_EXECUTE = new RegExp(
  String.raw`^alter\s+default\s+privileges\s+(?:for\s+(?:role|user)\s+${NAME}\s+)?(?:in\s+schema\s+${NAME}\s+)?revoke\s+(?:execute|all(?:\s+privileges)?)\s+on\s+(?:functions|routines)\s+from\s+public$`,
  "i",
);
const PUBLIC_CHANGE = /\b(to|from)\s+public\b/i;

/** A table name as one comparable string, without quotes or case. */
function tableKey(name: string): string {
  return name.replaceAll('"', "").toLowerCase();
}

/** What earlier steps of one migration made. */
export type Made = {
  readonly tables: ReadonlySet<string>;
  readonly routines: readonly Routine[];
};

/**
 * Tables and routines that steps earlier in the same migration created.
 *
 * A routine counts when the step created or replaced it.
 *
 * @param steps - Every step of the migration, including the ones already applied
 * @param index - The step about to run
 */
export function madeBefore(steps: readonly MigrationStep[], index: number): Made {
  const tables = new Set<string>();
  const routines: Routine[] = [];
  for (const earlier of steps) {
    if (earlier.index >= index) continue;
    for (const statement of sqlStatements(earlier.step.sql)) {
      const table = CREATE_TABLE.exec(statement)?.[1];
      if (table !== undefined) tables.add(tableKey(table));
      const routine = readRoutine(statement, CREATE_ROUTINE)?.routine;
      if (routine !== undefined) routines.push(routine);
    }
  }
  return { tables, routines };
}

/**
 * Refuses a statement that grants or revokes PUBLIC unless the run allows protected changes.
 *
 * @param sql - One plan statement
 * @param allowProtected - `--allow-protected` was passed
 * @param made - What earlier steps of the same migration created
 * @throws OkmError OKM1850
 */
export function assertPublicGrant(
  sql: string,
  allowProtected: boolean,
  made: Made = { tables: new Set(), routines: [] },
): void {
  if (allowProtected) return;
  if (!/\b(grant|revoke)\b/i.test(sql)) return;
  if (!PUBLIC_CHANGE.test(sql)) return;
  // CONNECT on a table is not a privilege. The server rejects it, and that
  // error text contains CONNECT, which must stay a database error.
  if (/\bgrant\s+connect\s+on\s+table\b/i.test(sql)) return;
  const statements = sqlStatements(sql);
  const only = statements.length === 1 ? statements[0] : undefined;
  if (only !== undefined && revokesOnlyWhatIsNew(only, made)) return;
  const statement = statements.find((item) => PUBLIC_CHANGE.test(item)) ?? sql;
  const grant = /\bto\s+public\b/i.test(statement) && /\bgrant\b/i.test(statement);
  const object = objectName(statement);
  throw new OkmError(
    "OKM1850",
    `This statement ${grant ? `grants a privilege on ${object} to PUBLIC` : `revokes a privilege on ${object} from PUBLIC`}. It needs --allow-protected.`,
    {
      fix: {
        summary: `Pass --allow-protected, or remove the ${grant ? "grant to" : "revoke from"} PUBLIC.`,
      },
    },
  );
}

/** Whether one statement only takes PUBLIC off what could not have held a grant before. */
function revokesOnlyWhatIsNew(statement: string, made: Made): boolean {
  if (REVOKE_DEFAULT_EXECUTE.test(statement)) return true;
  const table = REVOKE_ON_TABLE.exec(statement)?.[1];
  if (table !== undefined) return made.tables.has(tableKey(table));
  const revoked = readRoutine(statement, REVOKE_ON_ROUTINE);
  if (revoked === undefined || !/^\s*from\s+public$/i.test(revoked.rest)) return false;
  return made.routines.some((routine) => sameRoutine(routine, revoked.routine));
}

/** The object a grant or revoke names, as the statement writes it. */
function objectName(statement: string): string {
  const defaults = /^alter\s+default\s+privileges\b[\s\S]*?\bon\s+(\w+)/i.exec(statement)?.[1];
  if (defaults !== undefined) return `default privileges on ${defaults.toLowerCase()}`;
  return (
    /\bon\s+([\s\S]+?)\s+(?:to|from)\s+public\b/i.exec(statement)?.[1]?.replace(/\s+/g, " ") ??
    "an object"
  );
}

/**
 * One word or sign of a name or an argument. A bare word is folded and quoted,
 * so `public.Up` and `"public"."up"` read the same.
 */
type Token = { readonly text: string; readonly bare?: string };

type Routine = {
  readonly kind: string;
  readonly name: string;
  /** One entry per argument that is part of the signature. */
  readonly args: readonly (readonly Token[])[];
};

function tokens(text: string): Token[] {
  const found: Token[] = [];
  const pattern = /\s+|("(?:[^"]|"")*"|'(?:[^']|'')*')|([\p{L}_][\p{L}\p{N}_$]*)|[\s\S]/gu;
  for (const match of text.matchAll(pattern)) {
    const [all, quoted, word] = match;
    if (quoted !== undefined) found.push({ text: quoted });
    else if (word !== undefined) {
      found.push({ text: `"${word.toLowerCase()}"`, bare: word.toLowerCase() });
    } else if (all.trim().length > 0) found.push({ text: all });
  }
  return found;
}

/**
 * The routine a `CREATE` or `REVOKE` statement names, when it names a schema
 * and an argument list. Without the schema the `search_path` picks the routine,
 * so the statement text does not say which one it is.
 */
function readRoutine(
  statement: string,
  head: RegExp,
): { readonly routine: Routine; readonly rest: string } | undefined {
  const match = head.exec(statement);
  if (match === null) return undefined;
  const name = qualifiedNameAt(statement, match[0].length);
  if (name === undefined || statement[name.end] !== "(") return undefined;
  const parts = tokens(name.text);
  if (!parts.some((token) => token.text === ".")) return undefined;
  const close = closingParen(statement, name.end);
  const args: Token[][] = [];
  for (const argument of splitTop(statement.slice(name.end + 1, close))) {
    const read = signatureArgument(tokens(argument));
    if (read !== undefined) args.push(read);
  }
  return {
    routine: {
      kind: (match[1] ?? "").toLowerCase(),
      name: parts.map((token) => token.text).join(""),
      args,
    },
    rest: statement.slice(close + 1),
  };
}

const MODES = new Set(["in", "out", "inout", "variadic"]);

/** One argument without its mode and default. An `out` argument is not in the signature. */
function signatureArgument(argument: Token[]): Token[] | undefined {
  const end = argument.findIndex((token) => token.bare === "default" || token.text === "=");
  const words = end < 0 ? argument : argument.slice(0, end);
  // The mode stands before the name or right after it.
  const at = words.findIndex((token, index) => index < 2 && MODES.has(token.bare ?? ""));
  if (at < 0) return words;
  return words[at]?.bare === "out" ? undefined : words.filter((_, index) => index !== at);
}

function sameRoutine(made: Routine, revoked: Routine): boolean {
  return (
    made.kind === revoked.kind &&
    made.name === revoked.name &&
    made.args.length === revoked.args.length &&
    made.args.every((argument, index) => {
      const want = revoked.args[index] ?? [];
      // `text`, or a name and then `text`. A name is one word and no part of a qualified type.
      return (
        sameTokens(argument, want) ||
        (argument[1]?.text !== "." && sameTokens(argument.slice(1), want))
      );
    })
  );
}

function sameTokens(left: readonly Token[], right: readonly Token[]): boolean {
  return left.length === right.length && left.every((token, i) => token.text === right[i]?.text);
}
