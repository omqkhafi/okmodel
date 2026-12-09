# a-parsed-flag-is-read-or-it-is-unknown — A parsed flag is read or it is unknown

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

A flag in a command's spec is read by that command. A flag the command does not read is not in the spec, so the parser reports it as unknown (OKM1895). The handbook flag table is generated from that spec. `--config` is offered only by commands that load a config. `okm doctor <code>` parses `--config` and refuses it, because that path returns before a config is loaded.

This sits next to `decision:an-option-the-call-does-not-take-is-refused`: a written option is accepted or a coded refusal, and none is dropped without a word.
