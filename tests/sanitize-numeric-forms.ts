/**
 * Numeric literals `sanitizeSql` must redact, and that PostgreSQL must accept.
 *
 * A form PostgreSQL 16 added (a prefix or an underscore) is `addedIn16`.
 * PostgreSQL 15 rejects those and still accepts the decimal and exponent forms.
 */

import fc from "fast-check";

/** One numeric spelling and whether PostgreSQL 15 rejects it. */
export type NumericForm = {
  /** The literal as it appears in SQL. */
  readonly literal: string;
  /** True for a hex, octal, binary, or underscore form. */
  readonly addedIn16: boolean;
};

/** The spellings from the report, plus the sign and prefix cases around them. */
export const fixedNumericForms: readonly NumericForm[] = [
  "0x9876F",
  "0o7654321",
  "0b1011011101",
  "1_234_567",
  "0x_98_76",
  "98765e3",
  "123.456_789",
  "1e+10",
  "9.8765E-3",
  ".5",
  "1.",
  "1.e10",
  "0XFF",
  "0O77",
  "0B_101",
  "0xE10",
  "0xE+1",
].map(numericFormOf);

const classicBody = fc.oneof(
  fc.stringMatching(/^[0-9]{1,8}$/),
  fc.stringMatching(/^[0-9]{1,6}\.[0-9]{0,6}$/),
  fc.stringMatching(/^\.[0-9]{1,6}$/),
);

const classicExponent = fc.oneof(fc.constant(""), fc.stringMatching(/^[eE][+-]?[0-9]{1,4}$/));

const underscored = fc.stringMatching(/^[0-9](_[0-9]){1,4}$/);

const underscoredFraction = fc.oneof(
  fc
    .tuple(fc.stringMatching(/^[0-9]{1,4}$/), underscored)
    .map(([whole, frac]) => `${whole}.${frac}`),
  fc
    .tuple(underscored, fc.stringMatching(/^[0-9]{1,4}$/))
    .map(([whole, frac]) => `${whole}.${frac}`),
  underscored.map((frac) => `.${frac}`),
  fc.tuple(underscored, underscored).map(([whole, frac]) => `${whole}.${frac}`),
);

const hexBody = fc.stringMatching(/^[0-9a-fA-F](_[0-9a-fA-F]){0,5}$/);
const octBody = fc.stringMatching(/^[0-7](_[0-7]){0,5}$/);
const binBody = fc.stringMatching(/^[01](_[01]){0,8}$/);

/**
 * Classifies one literal.
 *
 * @param literal - Numeric spelling
 * @returns The form, marked when PostgreSQL 16 is required
 */
export function numericFormOf(literal: string): NumericForm {
  return {
    literal,
    addedIn16: literal.includes("_") || /^0[xXoObB]/.test(literal),
  };
}

function prefixed(mark: string, body: fc.Arbitrary<string>): fc.Arbitrary<NumericForm> {
  return fc
    .tuple(fc.boolean(), body)
    .map(([gap, digits]) => numericFormOf(`${mark}${gap ? "_" : ""}${digits}`));
}

/** Decimal, underscore, prefix, exponent, and leading-dot spellings. */
export const numericForm: fc.Arbitrary<NumericForm> = fc.oneof(
  fc.tuple(classicBody, classicExponent).map(([body, exp]) => numericFormOf(`${body}${exp}`)),
  fc
    .tuple(fc.oneof(underscored, underscoredFraction), classicExponent)
    .map(([body, exp]) => numericFormOf(`${body}${exp}`)),
  prefixed("0x", hexBody),
  prefixed("0X", hexBody),
  prefixed("0o", octBody),
  prefixed("0O", octBody),
  prefixed("0b", binBody),
  prefixed("0B", binBody),
);

/**
 * The fixed forms plus one seeded draw from {@link numericForm}.
 *
 * @returns Forms a `select` can run, in a stable order
 */
export function sampleNumericForms(): readonly NumericForm[] {
  const seen = new Set<string>();
  const forms: NumericForm[] = [];
  for (const form of [...fixedNumericForms, ...fc.sample(numericForm, { numRuns: 24, seed: 17 })]) {
    if (seen.has(form.literal)) continue;
    seen.add(form.literal);
    forms.push(form);
  }
  return forms;
}
