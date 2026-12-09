# a-boolean-or-enum-option-names-its-values — A boolean or enum option names its values

- **Status:** accepted
- **Area:** product
- **Supersedes:** none

---

A boolean option takes only `true` or `false`. Absent means the default. Any other value, including `"yes"`, is OKM1120 from `refuseValue`, and the fix says to pass `true` or `false`. Comparing with `=== true` and treating the rest as false is what made `protected: "yes"` load a target unprotected.

An enum option names the values it accepts, in the same OKM1120. `route` is `"primary"` or `"replica"`. Neon `mode` is `"websocket"` or `"http"`. A closed set with meaning is a frozen constant in the module that owns it. A word that already says what it means, such as `asc`, stays a string.

`okid({ length: 0 })` is OKM1120 at the call, not a `RangeError` at the first mint. The vendored minter is unchanged. The generator checks the length, the flags, and the keys before it returns, and a `RangeError` from the minter is still OKM1120.
