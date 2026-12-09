# allow-protected-lifts-one-target — Allow protected lifts one target

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`--allow-protected` lifts per-target protection for one invocation of one target. It does not skip the fleet contract-order gate (OKM2211), including on a tenant that is not protected. That gate is `--allow-contract-gap` on `okm migrate apply --fleet`, and `allowContractGap` on `applyFleet`. The thrown fix names neither flag. The hatch is the only place the flag is written.
