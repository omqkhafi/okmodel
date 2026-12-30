# an-altered-policy-is-restrictive-when-the-stored-one-is — An altered policy is restrictive when the stored one is

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

OKM1550 lets a restrictive policy on a tenant table pass, because PostgreSQL joins it with AND: it only narrows what the tenant policy allows. The rule looked for `as restrictive` in the statement. `ALTER POLICY` has no `AS` clause, so every change of a restrictive policy was refused as if it widened the tenant predicate.

**The stored catalog answers for an `alter`.** PostgreSQL cannot change the kind of a policy with `ALTER POLICY`, so the kind in the catalog the plan starts from is the kind after the statement. The schema's own catalog is not asked: it says what the policy should be, not what it is.

**What is still OKM1550.** A policy that is permissive in the stored catalog or is not there, the tenant policies `<table>_tenant` and `<table>_unscoped_select`, and `using (true)`. An earlier step of the same plan that creates a policy with that name, or renames a policy or a table to it, ends what the stored catalog can say, and the alter is refused as before.
