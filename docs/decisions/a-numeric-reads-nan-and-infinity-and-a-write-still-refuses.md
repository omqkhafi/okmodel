# a-numeric-reads-nan-and-infinity-and-a-write-still-refuses — A numeric reads NaN and Infinity, and a write still refuses them

- **Status:** accepted
- **Area:** dialects
- **Supersedes:** none

---

PostgreSQL 14 and later store `NaN`, `Infinity`, and `-Infinity` in a `numeric`, and `numeric(p,s)` stores `NaN` and refuses an infinity ("cannot hold an infinite value"). Before, the numeric decoders called the encoder, which refuses all three, so one such row failed the whole table read with OKM1210 and the message printed the stored value without the column. `numrange` and `nummultirange` bounds took the same path.

**Reads.** `decodeNumericString` in `src/dialects/pg/decimal.ts` returns the text PostgreSQL prints: a decimal literal, `NaN`, `Infinity`, or `-Infinity`, with those exact spellings and nothing else (`nan`, `+Infinity`, and `Inf` are not what the server prints). `decodeNumericNumber` returns `NaN`, `Infinity`, or `-Infinity` for them and `Number(wire)` for a literal. The range bounds use the string decoder, so they read the same. One check, `readsAsNumeric`, serves both decoders.

**Unreadable text.** A numeric that is still not readable refuses with `unreadable("numeric", rule)`, as `decision:a-decode-refusal-never-repeats-the-text-it-read` set for the other codecs. The message names the type and the rule, `schema()` adds `Column table.field: `, and the stored text is in no field of the error. A range bound that is not readable gets the same refusal with the column of the range. The decoder was the one numeric path left that printed the value.

**Writes are unchanged.** `encodeNumericString` and the number encoder keep refusing `NaN`, `Infinity`, and `-Infinity` (OKM1210, the message names the value the caller passed). No earlier decision covered numeric writes, so this records it: a patch release does not add a way to write them, and a write of a non-finite number is almost always a bug in the caller (a division, a parse). `decimalText` in `src/dialects/pg/finite.ts` is shared with real, double, and geometry and is not touched. A row that holds one of the three is made by SQL. A row read and written back with that value is refused on the write, and the docs say so.

**Not changed here.** `real` and `double precision` still refuse non-finite text on read (`decodeFinite`), and so does a write. That is the same shape of bug in a different type and is a separate unit. An aggregate over a numeric column is not decoded by these functions.

No public export, option, key, or error code changes.
