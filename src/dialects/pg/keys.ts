/**
 * UUID keys.
 */

import { readClientGenerator, type ClientGenerator } from "../../contracts/generator.js";
import {
  type ColumnBuilder,
  type IdFlags,
  type IdSuppliedFlags,
  type PlainFlags,
  openColumn,
  required,
} from "./column.js";
import { closedKeys } from "../../contracts/option.js";
import { definition, rejected, shown, unreadable } from "./misuse.js";
import { decodeText, encodeText } from "./text.js";

/**
 * Primary key.
 *
 * With no options, the database default is `gen_random_uuid()` unless
 * `schema({ defaults: { id } })` says otherwise. That function is built in
 * from Postgres 13, so a bare call works on every supported major. A client
 * generator (`uuidv4`, `uuidv7`, or `okid(...)` from `okmodel/ids`) is filled
 * on insert and stored with no database default. `uuidv7` is time-ordered.
 * OKID is `text` with collation `C`. `supplied: true` takes the id on insert
 * and omits it from update. A database default is omitted from insert and update.
 *
 * @param options - A client generator, or `{ supplied: true }`. Omitted means the schema default, or `gen_random_uuid()`
 * @returns An id column
 */
export function id(): ColumnBuilder<string, IdFlags>;
export function id(options: { readonly supplied: true }): ColumnBuilder<string, IdSuppliedFlags>;
export function id(options: {
  readonly default: ClientGenerator<string>;
}): ColumnBuilder<string, IdFlags>;
export function id(options?: {
  readonly default?: ClientGenerator<string>;
  readonly supplied?: true;
}): ColumnBuilder<string, IdFlags | IdSuppliedFlags> {
  closedKeys("t.id()", options, ["default", "supplied"]);
  const chosen = options?.default;
  const supplied = options?.supplied === true;
  if (supplied && chosen !== undefined) {
    definition(
      "t.id() takes default or supplied, not both.",
      "Pass { default: uuidv7 } or { supplied: true }.",
    );
  }
  if (supplied) {
    return openColumn<string, IdSuppliedFlags>({
      baseType: "uuid",
      nullable: false,
      hasDefault: false,
      generated: false,
      guarded: false,
      hidden: false,
      omitWrite: false,
      omitUpdate: true,
      idSource: "column",
      primaryKey: true,
      encode: (value: string) => encodeUuid(value),
      decode: decodeUuid,
      named: namedUuid,
      sqlForm: "quote",
    });
  }
  const client = typeof chosen === "function" ? readClientGenerator(chosen) : undefined;
  if (chosen !== undefined && client === undefined) {
    const word = typeof chosen === "string" ? chosen : String(chosen);
    const none = word === "none" ? "t.id({ supplied: true }). " : "";
    definition(
      `t.id() default ${word} is not a client generator.`,
      `${none}Pass uuidv7, uuidv4, or okid(...) from "okmodel/ids".`,
    );
  }
  const okid = client?.name === "okid";
  return openColumn<string, IdFlags>({
    baseType: okid ? "text" : "uuid",
    nullable: false,
    hasDefault: true,
    generated: false,
    guarded: true,
    hidden: false,
    omitWrite: true,
    omitUpdate: true,
    ...(client !== undefined ? { clientDefault: client } : {}),
    ...(okid ? { collation: "C" } : {}),
    idSource: chosen === undefined ? "implicit" : "column",
    ...(client === undefined ? { defaultSql: "gen_random_uuid()" } : {}),
    primaryKey: true,
    encode: okid ? encodeText : (value: string) => encodeUuid(value),
    decode: okid ? decodeText : decodeUuid,
    ...(okid ? {} : { named: namedUuid }),
    sqlForm: "quote",
  });
}

/**
 * UUID text, with no default.
 *
 * @returns A uuid column
 */
export function uuid(): ColumnBuilder<string, PlainFlags> {
  return required({
    baseType: "uuid",
    encode: (value: string) => encodeUuid(value),
    decode: decodeUuid,
    named: namedUuid,
    sqlForm: "quote",
  });
}

/**
 * Encodes a UUID as lowercase hex with hyphens.
 *
 * @param value - UUID text
 * @param label - `table.field`, for the message
 * @returns Canonical UUID
 */
export function encodeUuid(value: string, label?: string): string {
  if (typeof value !== "string") {
    rejected(
      `${label === undefined ? "uuid" : `Field ${label}`} takes uuid text such as 01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d, not ${shown(value)}.`,
    );
  }
  const text = value.toLowerCase();
  if (!uuidText().test(text)) {
    rejected(
      label === undefined
        ? `uuid ${value} must be 8-4-4-4-12 hexadecimal digits, for example 01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d.`
        : `Field ${label} takes uuid text of 8-4-4-4-12 hexadecimal digits, such as 01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d, not ${shown(value)}.`,
    );
  }
  return text;
}

/**
 * Decodes UUID text from the server.
 *
 * The text is stored data, so a miss never repeats it. The column's name comes from
 * `labelDecode`. Text that is already lowercase skips `toLowerCase`.
 *
 * @param wire - UUID text
 * @returns Canonical UUID
 */
export function decodeUuid(wire: string): string {
  if (uuidText().test(wire)) return wire;
  const text = wire.toLowerCase();
  if (text === wire || !uuidText().test(text)) {
    unreadable("uuid", "must be 8-4-4-4-12 hexadecimal digits");
  }
  return text;
}

function namedUuid(label: string): (value: string) => string {
  return (value) => encodeUuid(value, label);
}

function uuidText(): RegExp {
  uuidPattern ??= /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  return uuidPattern;
}

let uuidPattern: RegExp | undefined;
