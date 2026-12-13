# an-error-code-is-the-kind-word-where-the-spec-has-no-number — An error code is the kind word where the spec has no number

- **Status:** accepted
- **Area:** product
- **Supersedes:** none

---

`error.code` is `OKM1xxx` when spec §21 numbers that kind, and the kind word when it does not. `cancelled` and `timeout` are kind words. D20 records one `OkmError` and does not state the code format, so that record needs no change. D110's "codes `OKM1xxx`" is the shorthand this record completes; the accepted text stays. 0.12 does not renumber a kind that has no number: `error.code` is public.
