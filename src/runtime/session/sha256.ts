/**
 * SHA-256 and HMAC-SHA-256 in plain JavaScript.
 *
 * A signed session context is signed on every unit, synchronously, on every
 * runtime `okmodel/session` runs on. `node:crypto` is not on all of them and
 * `crypto.subtle` is asynchronous, so the digest lives here. The database
 * verifies with its core `sha256()`, so the two must agree byte for byte.
 */

const K = /* @__PURE__ */ new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const IV = /* @__PURE__ */ new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

/** The block size of SHA-256, in bytes. */
const BLOCK = 64;

// Shared by every call. Signing is synchronous, so two calls never hold them at once.
const W = /* @__PURE__ */ new Int32Array(64);
const TAIL = /* @__PURE__ */ new Uint8Array(2 * BLOCK);

/** Folds the block at `offset` of `bytes` into `state`. */
function compress(state: Int32Array, bytes: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i += 1) {
    const at = offset + i * 4;
    W[i] =
      ((bytes[at] as number) << 24) |
      ((bytes[at + 1] as number) << 16) |
      ((bytes[at + 2] as number) << 8) |
      (bytes[at + 3] as number);
  }
  for (let i = 16; i < 64; i += 1) {
    const x = W[i - 15] as number;
    const y = W[i - 2] as number;
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    W[i] = ((W[i - 16] as number) + s0 + (W[i - 7] as number) + s1) | 0;
  }
  let a = state[0] as number;
  let b = state[1] as number;
  let c = state[2] as number;
  let d = state[3] as number;
  let e = state[4] as number;
  let f = state[5] as number;
  let g = state[6] as number;
  let h = state[7] as number;
  for (let i = 0; i < 64; i += 1) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const choose = (e & f) ^ (~e & g);
    const t1 = (h + s1 + choose + (K[i] as number) + (W[i] as number)) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const majority = (a & b) ^ (a & c) ^ (b & c);
    h = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + s0 + majority) | 0;
  }
  state[0] = ((state[0] as number) + a) | 0;
  state[1] = ((state[1] as number) + b) | 0;
  state[2] = ((state[2] as number) + c) | 0;
  state[3] = ((state[3] as number) + d) | 0;
  state[4] = ((state[4] as number) + e) | 0;
  state[5] = ((state[5] as number) + f) | 0;
  state[6] = ((state[6] as number) + g) | 0;
  state[7] = ((state[7] as number) + h) | 0;
}

/**
 * The digest of `data`, continued from a state that has already folded `before` bytes.
 *
 * @param from - State to start from. It is not changed
 * @param data - The rest of the message
 * @param before - Bytes already folded, a multiple of the block size
 * @returns The 32-byte digest
 */
function finish(from: Int32Array, data: Uint8Array, before: number): Uint8Array {
  const state = from.slice();
  const length = data.length;
  const whole = length - (length % BLOCK);
  for (let offset = 0; offset < whole; offset += BLOCK) compress(state, data, offset);
  // The bytes left, the 0x80 marker, zeros, and the length in bits: one block or two.
  const rest = length - whole;
  const end = rest + 9 > BLOCK ? 2 * BLOCK : BLOCK;
  TAIL.fill(0);
  for (let i = 0; i < rest; i += 1) TAIL[i] = data[whole + i] as number;
  TAIL[rest] = 0x80;
  const total = before + length;
  const high = Math.floor(total / 0x20000000);
  const low = total << 3;
  for (let i = 0; i < 4; i += 1) {
    TAIL[end - 8 + i] = high >>> (24 - 8 * i);
    TAIL[end - 4 + i] = low >>> (24 - 8 * i);
  }
  for (let offset = 0; offset < end; offset += BLOCK) compress(state, TAIL, offset);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = (state[i >> 2] as number) >>> (24 - 8 * (i & 3));
  return out;
}

/**
 * SHA-256 of some bytes.
 *
 * @param data - Bytes to hash
 * @returns The 32-byte digest
 */
export function sha256(data: Uint8Array): Uint8Array {
  return finish(IV, data, 0);
}

/**
 * The two padded keys HMAC uses, which the database stores instead of the key.
 *
 * A key longer than a block is hashed first, as RFC 2104 says. `ikey` is the key
 * xor `0x36`, `okey` is the key xor `0x5c`, each a full block.
 *
 * @param key - Key bytes
 * @returns `ikey` and `okey`
 */
export function pads(key: Uint8Array): { readonly ikey: Uint8Array; readonly okey: Uint8Array } {
  const block = new Uint8Array(BLOCK);
  block.set(key.length > BLOCK ? sha256(key) : key);
  const ikey = block.map((byte) => byte ^ 0x36);
  const okey = block.map((byte) => byte ^ 0x5c);
  return { ikey, okey };
}

/**
 * HMAC-SHA-256 from stored pads: `sha256(okey || sha256(ikey || message))`.
 *
 * Both pads are one block, so their states are computed once here and every call starts from them.
 *
 * @param padded - The pads of the key
 * @returns The function that signs a message with the key, giving the 32-byte tag
 */
export function hmac(padded: {
  readonly ikey: Uint8Array;
  readonly okey: Uint8Array;
}): (message: Uint8Array) => Uint8Array {
  const inner = IV.slice();
  compress(inner, padded.ikey, 0);
  const outer = IV.slice();
  compress(outer, padded.okey, 0);
  return (message) => finish(outer, finish(inner, message, BLOCK), BLOCK);
}

const HEX = /* @__PURE__ */ Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, "0"),
);

/**
 * Lowercase hex of some bytes.
 *
 * @param bytes - Bytes
 * @returns Two digits per byte
 */
export function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += HEX[byte] as string;
  return out;
}

/**
 * The id of a key: the first 16 hex digits of its SHA-256.
 *
 * @param key - Key bytes
 * @returns The `kid` that leads a signed context and keys a row of the key table
 */
export function keyId(key: Uint8Array): string {
  return hex(sha256(key)).slice(0, 16);
}
