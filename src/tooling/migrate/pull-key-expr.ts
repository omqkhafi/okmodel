/**
 * Reads a partition key expression as `okmodel/expr` code.
 *
 * `pg_get_expr(partexprs)` prints the key the way the server holds it: `lower(name)`,
 * `(a + 1)`, `(name)::text`. This turns the forms `okmodel/expr` can build back into the call
 * that builds them: a column, a literal, `lower`, `upper`, `length`, `coalesce`, `nullif`, a cast
 * to a type it knows, and arithmetic. Anything else is `undefined`, and the caller says the key
 * was not imported. Nothing is guessed: a token this does not read refuses the whole key.
 */

/** The code for one key, the helper names it imports from `okmodel/expr`, and its type if known. */
export type KeyCode = {
  readonly code: string;
  readonly helpers: readonly string[];
  /** The Postgres type the expression has, as far as its nodes say. */
  readonly type: string | undefined;
};

/** What the reader needs from the table: a column's field name and type, by SQL name. */
export type KeyColumns = (
  sql: string,
) => { readonly field: string; readonly type: string } | undefined;

type Token = { readonly kind: "name" | "number" | "text" | "punct"; readonly text: string };

const CASTS: ReadonlyMap<string, string> = new Map([
  ["smallint", "smallint"],
  ["integer", "integer"],
  ["bigint", "bigint"],
  ["numeric", "numeric"],
  ["real", "real"],
  ["double precision", "double precision"],
  ["text", "text"],
  ["boolean", "boolean"],
  ["date", "date"],
  ["timestamp without time zone", "timestamp"],
  ["timestamp with time zone", "timestamptz"],
]);

const ARITHMETIC: ReadonlyMap<string, string> = new Map([
  ["+", "add"],
  ["-", "sub"],
  ["*", "mul"],
  ["/", "div"],
  ["%", "mod"],
]);

const INTEGERS = new Set(["smallint", "integer", "bigint", "int2", "int4", "int8"]);

/**
 * The key as `okmodel/expr` code.
 *
 * @param text - `pg_get_expr(partexprs, partrelid)` of a key that is one expression
 * @param columns - Resolves a column the expression names
 * @returns The code, or `undefined` when the key is not a form `okmodel/expr` builds
 */
export function keyCode(text: string, columns: KeyColumns): KeyCode | undefined {
  const tokens = tokenize(text);
  if (tokens === undefined) return undefined;
  const reader = new Reader(tokens, columns);
  const found = reader.expression();
  if (found === undefined || !reader.done()) return undefined;
  return { code: found.code, helpers: [...reader.used].sort(), type: found.type };
}

function tokenize(text: string): readonly Token[] | undefined {
  const tokens: Token[] = [];
  for (let at = 0; at < text.length;) {
    const char = text.charAt(at);
    if (/\s/.test(char)) {
      at += 1;
    } else if (char === "'" || char === '"') {
      let value = "";
      let next = at + 1;
      for (;;) {
        if (next >= text.length) return undefined;
        if (text.charAt(next) === char) {
          if (text.charAt(next + 1) !== char) break;
          next += 1;
        }
        value += text.charAt(next);
        next += 1;
      }
      // A quoted name is a name, and a quoted string is text.
      tokens.push({ kind: char === '"' ? "name" : "text", text: value });
      at = next + 1;
    } else if (/[0-9]/.test(char)) {
      const match = /^\d+(?:\.\d+)?/.exec(text.slice(at));
      if (match === null) return undefined;
      tokens.push({ kind: "number", text: match[0] });
      at += match[0].length;
    } else if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(at));
      if (match === null) return undefined;
      tokens.push({ kind: "name", text: match[0] });
      at += match[0].length;
    } else if (text.startsWith("::", at)) {
      tokens.push({ kind: "punct", text: "::" });
      at += 2;
    } else if ("(),+-*/%".includes(char)) {
      tokens.push({ kind: "punct", text: char });
      at += 1;
    } else {
      return undefined;
    }
  }
  return tokens;
}

type Node = { readonly code: string; readonly type: string | undefined };

class Reader {
  readonly used = new Set<string>();
  #at = 0;

  readonly #tokens: readonly Token[];
  readonly #columns: KeyColumns;

  constructor(tokens: readonly Token[], columns: KeyColumns) {
    this.#tokens = tokens;
    this.#columns = columns;
  }

  done(): boolean {
    return this.#at >= this.#tokens.length;
  }

  /** One operand, or `(left op right)` read left to right, which the server only prints in parentheses. */
  expression(): Node | undefined {
    const left = this.cast();
    const operator = this.#peek();
    const helper = operator?.kind === "punct" ? ARITHMETIC.get(operator.text) : undefined;
    if (left === undefined || helper === undefined) return left;
    this.#at += 1;
    const right = this.cast();
    if (right === undefined) return undefined;
    this.used.add(helper);
    return { code: `${helper}(${left.code}, ${right.code})`, type: left.type ?? right.type };
  }

  /** An operand with any `::type` after it. */
  cast(): Node | undefined {
    let found = this.#operand();
    while (found !== undefined && this.#peek()?.text === "::") {
      this.#at += 1;
      const to = this.#typeName();
      if (to === undefined) return undefined;
      // A string the server prints as `'x'::text` is the string.
      if (to === "text" && found.type === "text" && found.code.startsWith('"')) continue;
      this.used.add("cast");
      found = { code: `cast(${found.code}, ${JSON.stringify(to)})`, type: to };
    }
    return found;
  }

  #operand(): Node | undefined {
    const token = this.#tokens[this.#at];
    if (token === undefined) return undefined;
    this.#at += 1;
    if (token.kind === "number") {
      return { code: token.text, type: /^\d+$/.test(token.text) ? "integer" : "numeric" };
    }
    if (token.kind === "text") return { code: JSON.stringify(token.text), type: "text" };
    if (token.text === "(") {
      const inner = this.expression();
      return inner !== undefined && this.#take(")") ? inner : undefined;
    }
    if (token.kind !== "name") return undefined;
    if (this.#peek()?.text === "(") return this.#call(token.text.toLowerCase());
    const column = this.#columns(token.text);
    if (column === undefined) return undefined;
    this.used.add("col");
    const kind = typeParameter(column.type);
    return {
      code: `col${kind === "" ? "" : `<${kind}>`}(${JSON.stringify(column.field)})`,
      type: column.type,
    };
  }

  #call(name: string): Node | undefined {
    this.#at += 1;
    const args: Node[] = [];
    for (;;) {
      const arg = this.expression();
      if (arg === undefined) return undefined;
      args.push(arg);
      if (this.#take(")")) break;
      if (!this.#take(",")) return undefined;
    }
    const arity = name === "coalesce" || name === "nullif" ? 2 : 1;
    if (args.length !== arity) return undefined;
    if (!["lower", "upper", "length", "coalesce", "nullif"].includes(name)) return undefined;
    this.used.add(name);
    const type =
      name === "lower" || name === "upper" ? "text" : name === "length" ? "integer" : args[0]?.type;
    return { code: `${name}(${args.map((arg) => arg.code).join(", ")})`, type };
  }

  #typeName(): string | undefined {
    const words: string[] = [];
    while (this.#peek()?.kind === "name") {
      const word = this.#tokens[this.#at]?.text.toLowerCase();
      if (word === undefined) break;
      words.push(word);
      this.#at += 1;
    }
    return CASTS.get(words.join(" "));
  }

  #peek(): Token | undefined {
    return this.#tokens[this.#at];
  }

  #take(punct: string): boolean {
    const token = this.#peek();
    if (token?.kind !== "punct" || token.text !== punct) return false;
    this.#at += 1;
    return true;
  }
}

/** The type argument of `col<T>()` that lets a text or numeric helper take the column. */
function typeParameter(type: string): string {
  if (type === "text" || type.startsWith("character") || type === "citext") return "string";
  return INTEGERS.has(type) || type === "numeric" || type === "real" || type === "double precision"
    ? "number"
    : "";
}
