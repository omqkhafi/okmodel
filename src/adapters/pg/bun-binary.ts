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

// Big-endian reads from the bytes themselves: a `DataView` per cell costs more than the read.
const i32 = (cell: Uint8Array, at: number): number =>
  ((cell[at] as number) << 24) |
  ((cell[at + 1] as number) << 16) |
  ((cell[at + 2] as number) << 8) |
  (cell[at + 3] as number);
const u16 = (cell: Uint8Array, at: number): number =>
  ((cell[at] as number) << 8) | (cell[at + 1] as number);
const i16 = (cell: Uint8Array, at: number): number => (u16(cell, at) << 16) >> 16;

const bool: Decode = (cell) => (cell[0] === 0 ? "f" : "t");

const bytea: Decode = (cell) =>
  `\\x${(Buffer.isBuffer(cell) ? cell : Buffer.from(cell.buffer, cell.byteOffset, cell.byteLength)).toString("hex")}`;

const int4: Decode = (cell) => String(i32(cell, 0));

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

const scratch = new DataView(new ArrayBuffer(8));

function float4Text(cell: Uint8Array, at: number): string {
  const bits = i32(cell, at) >>> 0;
  scratch.setUint32(0, bits);
  const value = scratch.getFloat32(0);
  const word = special(value);
  if (word !== undefined) return word;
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

const float8: Decode = (cell) => {
  scratch.setUint32(0, i32(cell, 0) >>> 0);
  scratch.setUint32(4, i32(cell, 4) >>> 0);
  const value = scratch.getFloat64(0);
  const near = Math.abs(value);
  // The common range: JS writes it in fixed notation with the same digits.
  if (near >= 1e-4 && near < 1e15) return String(value);
  const word = special(value);
  if (word !== undefined) return word;
  const sign = value < 0 ? "-" : "";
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
  const bits = scratch.getBigUint64(0);
  const field = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & 0xfffffffffffffn;
  const found = shortest(fraction + (1n << 52n), field - 1075, fraction === 0n ? 1n : 2n, near);
  return trimmed(sign, found.digits, found.q, 15);
};

function trimmed(sign: string, digits: string, q: number, limit: number): string {
  let end = digits.length;
  while (end > 1 && digits[end - 1] === "0") end -= 1;
  return printed(sign, digits.slice(0, end), q + digits.length - 1, limit);
}

const float4: Decode = (cell) => float4Text(cell, 0);

// ---- dates and times ------------------------------------------------------------

const DAY_MICROS = 86_400_000_000;
/** Days from 1970-01-01 to 2000-01-01, where Postgres counts from. */
const EPOCH_DAYS = 10_957;

const two = (value: number): string => (value < 10 ? `0${String(value)}` : String(value));

/** `HH:MM:SS`, with the fraction trimmed of trailing zeros. `micros` is at most one day. */
function clock(micros: number): string {
  let fraction = micros % 1_000_000;
  const seconds = (micros - fraction) / 1_000_000;
  const text = `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
  if (fraction === 0) return text;
  let width = 6;
  while (fraction % 10 === 0) {
    fraction /= 10;
    width -= 1;
  }
  return `${text}.${String(fraction).padStart(width, "0")}`;
}

/** `YYYY-MM-DD time zone[ BC]` for a day count from 1970-01-01, on the proleptic Gregorian calendar. */
function dated(days: number, time: string): string {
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
  const wide = shown > 999 ? String(shown) : String(shown).padStart(4, "0");
  return `${wide}-${two(month)}-${two(day)} ${time}${year > 0 ? "" : " BC"}`;
}

/** Within 2^52 microseconds of 2000, about 140 years, the count is exact as a number. */
const NEAR = 2 ** 20;

function stamp(cell: Uint8Array, zone: string): string {
  const high = i32(cell, 0);
  const low = i32(cell, 4) >>> 0;
  if (high >= -NEAR && high < NEAR) {
    const micros = high * 4_294_967_296 + low;
    const days = Math.floor(micros / DAY_MICROS);
    return dated(days + EPOCH_DAYS, `${clock(micros - days * DAY_MICROS)}${zone}`);
  }
  if (high === 0x7fffffff && low === 0xffffffff) return "infinity";
  if (high === -0x80000000 && low === 0) return "-infinity";
  const micros = (BigInt(high) << 32n) | BigInt(low);
  const day = BigInt(DAY_MICROS);
  let days = micros / day;
  let rest = micros - days * day;
  if (rest < 0n) {
    days -= 1n;
    rest += day;
  }
  return dated(Number(days) + EPOCH_DAYS, `${clock(Number(rest))}${zone}`);
}

const time: Decode = (cell) => clock(i32(cell, 0) * 4_294_967_296 + (i32(cell, 4) >>> 0));
const timestamp: Decode = (cell) => stamp(cell, "");
const timestamptz: Decode = (cell) => stamp(cell, "+00");

// ---- numeric ----------------------------------------------------------------------

const NEGATIVE = 0x4000;
const NOT_A_NUMBER = 0xc000;
const PLUS_INFINITY = 0xd000;
const MINUS_INFINITY = 0xf000;

/** One base 10000 digit as four characters. */
const four = (value: number): string => String(value + 10_000).slice(1);

const numeric: Decode = (cell) => {
  const count = u16(cell, 0);
  const weight = i16(cell, 2);
  const sign = u16(cell, 4);
  const scale = u16(cell, 6);
  if (sign === NOT_A_NUMBER) return "NaN";
  if (sign === PLUS_INFINITY) return "Infinity";
  if (sign === MINUS_INFINITY) return "-Infinity";
  let text = sign === NEGATIVE ? "-" : "";
  // Base 10000 digits. A position outside the ones sent is zero.
  if (weight < 0) text += "0";
  else {
    text += String(count > 0 ? u16(cell, 8) : 0);
    for (let index = 1; index <= weight; index += 1) {
      text += four(index < count ? u16(cell, 8 + index * 2) : 0);
    }
  }
  if (scale === 0) return text;
  let fraction = "";
  for (let index = weight + 1; fraction.length < scale; index += 1) {
    fraction += four(index >= 0 && index < count ? u16(cell, 8 + index * 2) : 0);
  }
  return `${text}.${fraction.slice(0, scale)}`;
};

// ---- arrays -----------------------------------------------------------------------

/**
 * A binary array: dimension count, a null flag, the element type, one length and lower bound per
 * dimension, then each element with its byte length (-1 is NULL).
 */
function array(element: (cell: Uint8Array, at: number) => string): Decode {
  return (cell) => {
    const dimensions = i32(cell, 0);
    if (dimensions === 0) return "{}";
    const lengths: number[] = [];
    let bounds = "";
    let shifted = false;
    for (let index = 0; index < dimensions; index += 1) {
      const length = i32(cell, 12 + index * 8);
      const lower = i32(cell, 16 + index * 8);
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
        const size = i32(cell, at);
        at += 4;
        if (size === -1) {
          items.push("NULL");
          continue;
        }
        items.push(element(cell, at));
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
  [1007, array((cell, at) => String(i32(cell, at)))],
  [1021, array(float4Text)],
]);
