/**
 * What `writeSql()` reads in a typed-in text before it sends it (OKM1714).
 *
 * The text becomes the body of a CTE, where PostgreSQL refuses a second command and most statements
 * that are not a write. This refuses the rest, and what could change who the unit runs as.
 * See decision:writesql-runs-one-typed-in-write-as-the-session.
 */

import { OkmError } from "../../contracts/error.js";
import { refuseValue } from "../../contracts/option.js";
import { sqlTokens, type SqlToken } from "../../dialects/sql-scan.js";
import { readText, WRITE_COMMANDS } from "./operator-sql.js";

/** A write `writeSql()` runs. */
export type WriteCommand = "insert" | "update" | "delete" | "merge";

/** Why {@link refuseWrite} refused. */
type Refusal =
  | "command"
  | "statements"
  | "with"
  | "text"
  | "function"
  | "context"
  | "server"
  | "expect";

/** Functions that set a setting, or run a text they are given. */
const REFUSED_CALLS = new Set([
  "set_config",
  "query_to_xml",
  "query_to_xmlschema",
  "query_to_xml_and_xmlschema",
  "cursor_to_xml",
  "cursor_to_xmlschema",
  "ts_stat",
  "xpath_table",
  "connectby",
]);
const REFUSED_PREFIX = /^(?:dblink|crosstab)/;

/** Statements that read, which `readSql()` runs. */
const READS = new Set(["select", "values", "table"]);

/**
 * OKM1714. Nothing was kept: the text was not sent, or its unit was rolled back.
 *
 * @param reason - Which rule refused, which `fields().reason` also holds
 * @param what - What was found, one sentence
 * @param fix - What to do instead
 * @param found - What `fields()` holds beside the reason
 * @param kept - The sentence that ends the summary
 */
export function refuseWrite(
  reason: Refusal,
  what: string,
  fix: string,
  found: Readonly<Record<string, string>> = {},
  kept = "Nothing was changed.",
): never {
  throw new OkmError("OKM1714", `writeSql() refused the statement: ${what} ${kept}`, {
    kind: "forbidden",
    fieldReason: reason,
    fields: { reason, ...found },
    fix: { summary: fix },
  });
}

const ONE_WRITE = "Pass one INSERT, UPDATE, DELETE, or MERGE.";

/**
 * Reads one write out of a typed-in text.
 *
 * @param given - What the caller passed
 * @returns The command, the text without what follows its last token, and whether it has a RETURNING
 * @throws OKM1714 for every text that is not one write, or that could change the unit's context
 */
export function readWrite(given: unknown): {
  readonly command: WriteCommand;
  readonly body: string;
  readonly returning: boolean;
} {
  const text = readText("writeSql()", given);
  if (text.includes("\0")) {
    refuseWrite("text", "it holds a zero byte.", "Remove the zero byte.");
  }
  const tokens = [
    ...(sqlTokens(text) ??
      refuseWrite(
        "text",
        "a quote or a comment is not closed.",
        "Close the quote or the comment.",
      )),
  ];
  while (isSymbol(tokens.at(-1), ";")) tokens.pop();
  const last = tokens.at(-1);
  if (last === undefined) refuseValue("writeSql()", "the statement", given, ONE_WRITE);
  const depths = vet(tokens);
  const main = mainCommand(tokens, depths);
  return {
    command: tokens[main]!.text as WriteCommand,
    body: text.slice(0, last.end),
    returning: tokens.some(
      (token, at) =>
        at > main &&
        depths[at] === 0 &&
        isWord(token, "returning") &&
        // `RETURNING` is reserved, so elsewhere it is a column after a dot or a label after AS.
        !isSymbol(tokens[at - 1], ".") &&
        !isWord(tokens[at - 1], "as"),
    ),
  };
}

/** Refuses what no token may be, and returns how many parentheses each token is in. */
function vet(tokens: readonly SqlToken[]): readonly number[] {
  const depths: number[] = [];
  let depth = 0;
  for (const [at, token] of tokens.entries()) {
    if (isSymbol(token, ")")) depth -= 1;
    if (depth < 0) {
      refuseWrite("text", "a parenthesis closes that was not opened.", "Balance the parentheses.");
    }
    depths.push(depth);
    if (token.kind === "unicode") {
      refuseWrite("text", 'it holds a U&"..." name.', "Write the name in plain characters.");
    }
    if (isSymbol(token, ";")) {
      refuseWrite(
        "statements",
        "it holds more than one statement.",
        "Send one statement per call.",
      );
    }
    if (isSymbol(token, "$")) {
      refuseWrite("text", "it holds a parameter or a lone $.", "Write the value in the statement.");
    }
    if (!isSymbol(token, "(")) continue;
    depth += 1;
    const before = tokens[at - 1];
    const next = tokens[at + 1];
    if (
      (isWord(before, "as") || isWord(before, "materialized")) &&
      next?.kind === "word" &&
      WRITE_COMMANDS.has(next.text)
    ) {
      refuseWrite(
        "with",
        `its WITH holds ${next.text.toUpperCase()}.`,
        "Only the statement itself may write. Run the other write in a call of its own.",
      );
    }
    vetCall(tokens, at);
  }
  if (depth !== 0) {
    refuseWrite("text", "a parenthesis is not closed.", "Balance the parentheses.");
  }
  return depths;
}

/** Refuses the call whose `(` is at `open`, when it could change the context or run a text. */
function vetCall(tokens: readonly SqlToken[], open: number): void {
  const name = tokens[open - 1];
  if (name?.kind !== "word" && name?.kind !== "ident") return;
  const refused =
    REFUSED_CALLS.has(name.text) ||
    REFUSED_PREFIX.test(name.text) ||
    // With three arguments `ts_rewrite` takes queries. With two, the second is a text it runs.
    (name.text === "ts_rewrite" && commas(tokens, open) !== 2);
  if (!refused) return;
  // `insert into dblink_log (id)` names a table.
  let first = open - 1;
  while (isSymbol(tokens[first - 1], ".")) first -= 2;
  if (isWord(tokens[first - 1], "into")) return;
  refuseWrite(
    "function",
    `it calls ${name.text}(), which could change the role or the tenant it runs as.`,
    "Write the statement without that function.",
  );
}

/** Commas between the arguments of the call whose `(` is at `open`. */
function commas(tokens: readonly SqlToken[], open: number): number {
  let depth = 0;
  let count = 0;
  for (let at = open; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (isSymbol(token, "(") || isSymbol(token, "[")) depth += 1;
    else if (isSymbol(token, ")") || isSymbol(token, "]")) depth -= 1;
    else if (depth === 1 && isSymbol(token, ",")) count += 1;
    if (depth === 0) break;
  }
  return count;
}

/** Index of the statement's own command, after a `WITH` that may stand in front. */
function mainCommand(tokens: readonly SqlToken[], depths: readonly number[]): number {
  let at = 0;
  if (isWord(tokens[0], "with")) {
    at = tokens.findIndex(
      (token, index) =>
        depths[index] === 0 &&
        token.kind === "word" &&
        (WRITE_COMMANDS.has(token.text) || READS.has(token.text)) &&
        // `with update as (...)` names a CTE.
        !isWord(tokens[index - 1], "with") &&
        !isWord(tokens[index - 1], "recursive") &&
        !isSymbol(tokens[index - 1], ","),
    );
  }
  const found = tokens[at];
  if (found?.kind === "word" && WRITE_COMMANDS.has(found.text)) return at;
  const name = found?.kind === "word" ? found.text : undefined;
  return refuseWrite(
    "command",
    name === undefined
      ? "it does not start with a command."
      : READS.has(name)
        ? `${name.toUpperCase()} only reads.`
        : `${name.toUpperCase()} is not a write it runs.`,
    name !== undefined && READS.has(name)
      ? "Run it with readSql() on a read-only client."
      : ONE_WRITE,
  );
}

function isSymbol(token: SqlToken | undefined, text: string): boolean {
  return token?.kind === "symbol" && token.text === text;
}

function isWord(token: SqlToken | undefined, text: string): boolean {
  return token?.kind === "word" && token.text === text;
}
