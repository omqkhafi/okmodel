/**
 * The text Postgres would have sent for a cell Bun.sql reads in binary.
 *
 * A named statement on Bun.sql asks for eleven result types in binary: `bool`, `bytea`, `int4`,
 * `float4`, `float8`, `time`, `timestamp`, `timestamptz`, `numeric`, `int4[]`, and `float4[]`.
 * Everything else in OKModel reads wire text, so these cells are converted before they are read. A
 * domain reports its base type's OID, so keying on the result OID covers domains.
 *
 * The text is what a server with the default output settings sends: `DateStyle` ISO,
 * `bytea_output` hex, and shortest round-trip floats (`extra_float_digits` 1 or more). A
 * `timestamptz` is printed at `+00`, which the date codecs read the same as the session's zone.
 *
 * Only the named module imports this.
 *
 * `decision:raw-statements-run-named-under-named-on-bun`
 */

type Decode = (cell: Uint8Array) => string;

/**
 * Converts one binary cell.
 *
 * @param oid - Result column type
 * @param cell - The bytes Bun delivered
 * @returns The wire text, or `undefined` when `oid` is not one Bun reads in binary
 */
export function textOf(oid: number, cell: Uint8Array): string | undefined {
  return DECODERS.get(oid)?.(cell);
}

/**
 * Converts the binary cells of a raw result where they are.
 *
 * @param rows - Rows of cells, as `.raw()` returns them
 * @param columns - The result's column types, in order
 */
export function toText(rows: unknown, columns: unknown): void {
  const list = (columns ?? []) as readonly { readonly type: number }[];
  for (let column = 0; column < list.length; column += 1) {
    const decode = DECODERS.get((list[column] as { type: number }).type);
    if (decode === undefined) continue;
    for (const row of rows as unknown[][]) {
      const cell = row[column];
      if (cell !== null && cell !== undefined) row[column] = decode(cell as Uint8Array);
    }
  }
}

const viewOf = (cell: Uint8Array): DataView =>
  new DataView(cell.buffer, cell.byteOffset, cell.byteLength);

const bool: Decode = (cell) => (cell[0] === 0 ? "f" : "t");

const bytea: Decode = (cell) =>
  `\\x${Buffer.from(cell.buffer, cell.byteOffset, cell.byteLength).toString("hex")}`;

const int4: Decode = (cell) => String(viewOf(cell).getInt32(0));

// ---- floats -------------------------------------------------------------------

/**
 * The shortest decimal that reads back as `m * 2^e`, found in exact arithmetic.
 *
 * A candidate has to be strictly inside the rounding interval, so a bound is never printed.
 * Among the candidates of one length the closest wins, and a tie goes to the even digit.
 *
 * @param m - Significand
 * @param e - Binary exponent
 * @param below - Quarter steps to the lower bound: 1 at a power of two, else 2
 * @param near - The value as a JS number, for the first decimal exponent to try
 * @returns The digits and the decimal exponent of the last one
 */
function shortest(
  m: bigint,
  e: number,
  below: bigint,
  near: number,
): { readonly digits: string; readonly q: number } {
  const quarter = e - 2;
  const value = 4n * m;
  for (let q = Math.floor(Math.log10(near)) + 1; ; q -= 1) {
    // value * A and candidate * B are the same scale.
    let a = 1n;
    let b = 1n;
    if (quarter >= 0) a <<= BigInt(quarter);
    else b <<= BigInt(-quarter);
    if (q >= 0) b *= 10n ** BigInt(q);
    else a *= 10n ** BigInt(-q);
    const low = ((value - below) * a) / b + 1n;
    const high = ((value + 2n) * a - 1n) / b;
    if (low > high) continue;
    const exact = value * a;
    let best = exact / b;
    const twice = (exact % b) * 2n;
    if (twice > b || (twice === b && (best & 1n) === 1n)) best += 1n;
    if (best < low) best = low;
    if (best > high) best = high;
    return { digits: best.toString(), q };
  }
}

/** Postgres float text: fixed for `-4 <= exponent < limit`, else `d.ddde+XX`. */
function printed(sign: string, digits: string, exponent: number, limit: number): string {
  if (exponent < -4 || exponent >= limit) {
    const rest = digits.length > 1 ? `.${digits.slice(1)}` : "";
    const size = String(Math.abs(exponent)).padStart(2, "0");
    return `${sign}${digits[0] as string}${rest}e${exponent < 0 ? "-" : "+"}${size}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  if (digits.length <= exponent + 1) {
    return `${sign}${digits}${"0".repeat(exponent + 1 - digits.length)}`;
  }
  return `${sign}${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
}

function special(value: number): string | undefined {
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "Infinity";
  if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
  if (value === 0) return Object.is(value, -0) ? "-0" : "0";
  return undefined;
}

function float4Text(view: DataView, at: number): string {
  const value = view.getFloat32(at);
  const word = special(value);
  if (word !== undefined) return word;
  const bits = view.getUint32(at);
  const field = (bits >>> 23) & 0xff;
  const fraction = bits & 0x7fffff;
  const found = shortest(
    BigInt(field === 0 ? fraction : fraction + 0x800000),
    field === 0 ? -149 : field - 150,
    fraction === 0 && field > 1 ? 1n : 2n,
    Math.abs(value),
  );
  return trimmed(value < 0 ? "-" : "", found.digits, found.q, 6);
}

/**
 * Below 2^52 no short decimal can sit on a rounding bound (a midpoint of two doubles there has
 * more than 17 digits), so the engine's own shortest digits are the server's. Above it the
 * bounds are short decimals and the exact search decides.
 */
const EXACT_FROM = 2 ** 52;

function float8Text(view: DataView): string {
  const value = view.getFloat64(0);
  const word = special(value);
  if (word !== undefined) return word;
  const sign = value < 0 ? "-" : "";
  const near = Math.abs(value);
  if (near < EXACT_FROM) {
    const scientific = near.toExponential();
    const at = scientific.indexOf("e");
    return printed(
      sign,
      scientific.slice(0, at).replace(".", ""),
      Number(scientific.slice(at + 1)),
      15,
    );
  }
  const bits = view.getBigUint64(0);
  const field = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & 0xfffffffffffffn;
  const found = shortest(fraction + (1n << 52n), field - 1075, fraction === 0n ? 1n : 2n, near);
  return trimmed(sign, found.digits, found.q, 15);
}

function trimmed(sign: string, digits: string, q: number, limit: number): string {
  let end = digits.length;
  while (end > 1 && digits[end - 1] === "0") end -= 1;
  return printed(sign, digits.slice(0, end), q + digits.length - 1, limit);
}

const float4: Decode = (cell) => float4Text(viewOf(cell), 0);
const float8: Decode = (cell) => float8Text(viewOf(cell));

// ---- dates and times ------------------------------------------------------------

const DAY = 86_400_000_000n;
/** Days from 1970-01-01 to 2000-01-01, where Postgres counts from. */
const EPOCH_DAYS = 10_957;

const two = (value: number): string => (value < 10 ? `0${String(value)}` : String(value));

/** `HH:MM:SS`, with the fraction trimmed of trailing zeros. `micros` is at most one day. */
function clock(micros: number): string {
  const fraction = micros % 1_000_000;
  const seconds = (micros - fraction) / 1_000_000;
  const text = `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
  if (fraction === 0) return text;
  return `${text}.${String(fraction + 1_000_000)
    .slice(1)
    .replace(/0+$/, "")}`;
}

/** Proleptic Gregorian date of a day count from 1970-01-01. */
function civil(days: number): { readonly date: string; readonly era: string } {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  // Astronomical year 0 is 1 BC.
  const shown = year > 0 ? year : 1 - year;
  return {
    date: `${String(shown).padStart(4, "0")}-${two(month)}-${two(day)}`,
    era: year > 0 ? "" : " BC",
  };
}

function stamp(cell: Uint8Array, zone: string): string {
  const micros = viewOf(cell).getBigInt64(0);
  if (micros === 0x7fffffffffffffffn) return "infinity";
  if (micros === -0x8000000000000000n) return "-infinity";
  let days = micros / DAY;
  let rest = micros - days * DAY;
  if (rest < 0n) {
    days -= 1n;
    rest += DAY;
  }
  const found = civil(Number(days) + EPOCH_DAYS);
  return `${found.date} ${clock(Number(rest))}${zone}${found.era}`;
}

const time: Decode = (cell) => clock(Number(viewOf(cell).getBigInt64(0)));
const timestamp: Decode = (cell) => stamp(cell, "");
const timestamptz: Decode = (cell) => stamp(cell, "+00");

// ---- numeric ----------------------------------------------------------------------

const NEGATIVE = 0x4000;
const NOT_A_NUMBER = 0xc000;
const PLUS_INFINITY = 0xd000;
const MINUS_INFINITY = 0xf000;

const numeric: Decode = (cell) => {
  const view = viewOf(cell);
  const count = view.getUint16(0);
  const weight = view.getInt16(2);
  const sign = view.getUint16(4);
  const scale = view.getUint16(6);
  if (sign === NOT_A_NUMBER) return "NaN";
  if (sign === PLUS_INFINITY) return "Infinity";
  if (sign === MINUS_INFINITY) return "-Infinity";
  // Base 10000 digits. A position outside the ones sent is zero.
  const group = (index: number): number =>
    index >= 0 && index < count ? view.getUint16(8 + index * 2) : 0;
  const four = (value: number): string => String(value + 10_000).slice(1);
  let text = sign === NEGATIVE ? "-" : "";
  if (weight < 0) text += "0";
  else {
    text += String(group(0));
    for (let index = 1; index <= weight; index += 1) text += four(group(index));
  }
  if (scale === 0) return text;
  let fraction = "";
  for (let index = weight + 1; fraction.length < scale; index += 1) fraction += four(group(index));
  return `${text}.${fraction.slice(0, scale)}`;
};

// ---- arrays -----------------------------------------------------------------------

/**
 * A binary array: dimension count, a null flag, the element type, one length and lower bound per
 * dimension, then each element with its byte length (-1 is NULL).
 */
function array(element: (view: DataView, at: number) => string): Decode {
  return (cell) => {
    const view = viewOf(cell);
    const dimensions = view.getInt32(0);
    if (dimensions === 0) return "{}";
    const lengths: number[] = [];
    let bounds = "";
    let shifted = false;
    for (let index = 0; index < dimensions; index += 1) {
      const length = view.getInt32(12 + index * 8);
      const lower = view.getInt32(16 + index * 8);
      lengths.push(length);
      if (lower !== 1) shifted = true;
      bounds += `[${String(lower)}:${String(lower + length - 1)}]`;
    }
    let at = 12 + dimensions * 8;
    const level = (depth: number): string => {
      const items: string[] = [];
      for (let index = 0; index < (lengths[depth] as number); index += 1) {
        if (depth < dimensions - 1) {
          items.push(level(depth + 1));
          continue;
        }
        const size = view.getInt32(at);
        at += 4;
        if (size === -1) {
          items.push("NULL");
          continue;
        }
        items.push(element(view, at));
        at += size;
      }
      return `{${items.join(",")}}`;
    };
    return `${shifted ? `${bounds}=` : ""}${level(0)}`;
  };
}

const DECODERS: ReadonlyMap<number, Decode> = new Map<number, Decode>([
  [16, bool],
  [17, bytea],
  [23, int4],
  [700, float4],
  [701, float8],
  [1083, time],
  [1114, timestamp],
  [1184, timestamptz],
  [1700, numeric],
  [1007, array((view, at) => String(view.getInt32(at)))],
  [1021, array(float4Text)],
]);
