# okid-returns-the-requested-length-from-every-alphabet — okid returns the requested length from every alphabet

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`okid` with an alphabet whose size is not a power of two returned ids shorter than `length`, and the first character of the alphabet was too likely. Over 200,000 draws on main, `{ length: 8, lookAlikes: false }` was short 14.4% of the time, numbers only 62.9%, and lowercase only (length 12) 17.3%. The default alphabet (64 characters) and `sortable` were never short. The cause was in `encodeAlphabet`: it asked `crypto.getRandomValues` for the first `length` bytes of a longer buffer and left the rest zero. A zero byte passes the mask check and appends the first character of the alphabet, and when the buffer ran out before `length` characters were accepted the id stopped short. The docs loop failed at random on this: `okid-format.ts` printed 7 where the page shows 8.

An id now has exactly the requested length. Every character comes from a random byte, a byte outside the alphabet is still dropped by the mask, and when a batch is used up before the id is full, a fresh batch is drawn and the id continues from it. No zero-filled byte is read. The exports and the order of every alphabet are unchanged.

`src/runtime/ids/okid-extended.ts` is vendored from okengine, and the fix is made in this copy first. This copy now differs from okengine, and `okid.vendor.json` records the new hash under `copy` and leaves `okengine` as it was, until the same patch is applied there and the vendor is refreshed.
