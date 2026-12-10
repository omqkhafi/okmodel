# one-spelling-per-schema-idea — One spelling per schema idea

- **Status:** accepted
- **Area:** dialects
- **Supersedes:** none

---

OKModel is unreleased, so a shape that fails the API charter is reshaped now. Each schema idea has one spelling.

One order: the name is the first positional argument, and options come before the handler or the function. Mode is a type, never a sniffed key and never `Function.length`. An option covers a case; a new verb is not added beside it. The default is the safe one, and an exception is loud.

An unknown or unsupported key, value, or form is OKM1120. The message names what was passed. The fix lists the accepted set. A renamed or removed form is the same refusal, and the fix names the new form. There is no migration document for a removed form. Existing OKM1060 key refusals on `schema()` and `table()` stay OKM1060. A bad referential action on `references()` is OKM1120. The catalog's own `assertAction` stays OKM1020 for input that never went through the builder.

A closed value set with meaning is a plain frozen constant, with a doc comment on each member, in the module that owns the feature. Words that already say what they mean (`asc`, `cascade`, `set null`) stay strings. One option does not have both forms.

Optional code stays lazy. The featureless startup graph does not grow to carry a check an application never reaches. Every documented example runs on PostgreSQL. Every refusal has a test.

`decision:one-spelling-per-schema-idea`
