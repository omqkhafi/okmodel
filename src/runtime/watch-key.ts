import { isOperator, operatorName, operatorValue } from "../dialects/pg/operators.js";

const identities = new WeakMap<object, number>();
let identitySeq = 1;
const HEX: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

/**
 * Turns a value into text that is equal for two values only when they mean the same.
 *
 * A live read shares one in-flight query by this text, and a live read skips a delivery when the
 * text of its rows has not changed. So two different filters must never give the same text.
 *
 * - An operator is `@name(value)`, so `gte(2)` and `lt(2)` differ.
 * - A Date is `D<ms>`, a bigint `<n>n`, bytes are hex.
 * - A value with `toJSON()` (Temporal, decimal types) is its `toJSON()` result.
 * - Any other class instance is a number from a WeakMap. Two instances never share one, so the
 *   text can cost a shared read but is never wrong.
 *
 * @param value - A query, a settings list, or result rows
 * @returns The text
 */
export function keyOf(value: unknown): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
    case "boolean":
      return String(value);
    case "bigint":
      return `${value}n`;
    case "undefined":
      return "u";
    case "object":
      break;
    default:
      return identity(value);
  }
  if (value === null) return "null";
  if (Array.isArray(value)) {
    let text = "[";
    for (let i = 0; i < value.length; i += 1) text += (i === 0 ? "" : ",") + keyOf(value[i]);
    return `${text}]`;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto === Object.prototype || proto === null) {
    if (isOperator(value)) return `@${operatorName(value)}(${keyOf(operatorValue(value))})`;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    let text = "{";
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i] as string;
      text += `${i === 0 ? "" : ","}${JSON.stringify(key)}:${keyOf(record[key])}`;
    }
    return `${text}}`;
  }
  if (value instanceof Date) return `D${value.getTime()}`;
  if (ArrayBuffer.isView(value)) return `x${hex(value)}`;
  const json = (value as { toJSON?: unknown }).toJSON;
  if (typeof json === "function") return `j${keyOf((json as () => unknown).call(value))}`;
  return identity(value);
}

function identity(value: unknown): string {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return `i${String(value)}`;
  }
  let id = identities.get(value);
  if (id === undefined) {
    id = identitySeq;
    identitySeq += 1;
    identities.set(value, id);
  }
  return `#${id}`;
}

function hex(view: ArrayBufferView): string {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) text += HEX[bytes[i] as number];
  return text;
}
