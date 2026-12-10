# connect-closes-its-keys-per-driver — Connect closes its keys per driver

- **Status:** accepted
- **Area:** product
- **Supersedes:** an-option-the-call-does-not-take-is-refused

---

An option object is closed. A key it does not take, and a value an option does not take, are OKM1120. The message names the key. The fix lists the accepted set and the nearest name. A boolean takes `true` or `false`. An enum names its values. See decision:a-boolean-or-enum-option-names-its-values.

`connect` closes its top-level keys per driver. The lists in `connect-options.ts` are that set, plus `driver`. A key the driver cannot use is refused: PGlite does not take `max`, `ssl`, `idleTimeoutMs`, or `listenUrl`. A library option okmodel does not model goes in `driver` and is passed through when `connect` opens the pool. A pool passed as the target keeps the options it was opened with, the same as `max`. A typo at the top level is no longer left for the driver.

`connect(target)` and `connect(target, {})` are both OKM1120: the call needs a schema. `.generated()` refuses a build that is not a function at the call.

`schema()` and `table()` still use OKM1060 for a key they do not know. OKM1060 stays the code for the wrong content of a definition. The follow-up that makes every unknown key OKM1120 is a separate change.

## Breaking

- A connect key that was accepted and ignored, including a driver typo such as `maxx`, now raises OKM1120.
- `protected: "yes"`, `allowProtected: "yes"`, a `lockTimeout` that is not a duration, `find({ route: "moon" })`, and `okid({ length: 0 })` raise OKM1120 instead of changing behavior or throwing `RangeError`. `lockTimeout: "30s"` is a duration and is accepted.
- `sessionSettings({ key: { requird: true } })` raises OKM1120. The setting is not silently optional.
