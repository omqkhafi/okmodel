# a-closed-set-with-meaning-is-a-frozen-constant — A closed set with meaning is a frozen constant

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

OKModel is unreleased, so a shape that fails this charter is reshaped in the same change. The catalog hash and `ErrorKind` stay. A renamed or removed form is OKM1120 with a fix that names the new one. There is no migration guide.

**One way.** One order and one spelling. Options come before the handler or the function. A named thing takes its name as the first positional argument.

**Mode by type.** A mode is a distinct type, never a key the call sniffs and never a choice by arity.

**A ladder, not a fork.** No new verb where an option covers it.

**Safe default, loud exception.** The usual case needs nothing. The exception is named and refused when it cannot be honored.

**No silent no-op.** An unknown or unsupported key, value, or form is OKM1120 with the accepted set and a fix. No new error code.

**A closed value set with meaning is a plain frozen constant** with a doc comment on each member, in the module that owns the feature. Precedent: `From` in `src/runtime/watch-from.ts`. The member's tag is the word the server or the driver already uses, so two installs agree. A string is not accepted beside the constant. A one-member string is a boolean (`requirePush`, `supplied`, `notify`). Self-explanatory words (`isolation`, `asc`, `desc`, `first`, `last`, bucket units, `volatility`, `security`, `language`, `timing`, `level`) stay strings.

**Cost.** A constant for a lazy feature stays in that feature's chunk. The featureless startup graph does not gain a file. `Lock`, `Wait`, and `Version` are `okmodel/pg/lock`, which a featureless app does not import.

**Proof.** Every documented example runs on PostgreSQL. Every refusal has a test. A language-service check shows each member's own documentation.
