# Agents: kiorly-backend-components (public)

Shared backend components for every Kiorly service (`@kiorly/platform`): one copy at runtime, one version.

## Read first
- [README.md](README.md)
- [CONTRIBUTING.md](CONTRIBUTING.md)

## Commands (all exist in `package.json`)
- `npm run setup`, `npm run typecheck`, `npm run test:unit`, `npm run test:tools`, `npm run lint:tree`, `npm run build`, `npm run pack:vendor`, `npm run pack:slim` (flag snapshot slim pack, needs a built `@kiorly/contracts`).
- Pack only after a green build (`pack:vendor`, then smoke-install). `pack:slim` builds with `tsc` (exit code checked, never piped), checks the tarball, then installs it in a scratch project and loads the entry.
- PIN TRAP: consumers pin the merged SQUASH SHA of the flag-snapshot PR (`a2ea0d20`) or later; NEVER `06ea519c` (a branch commit that is not on main, see `moved.json`). Slim pack consumers pin the merge SHA of the slim-pack PR or later.

## Trust boundary
Public repository: no secrets, no real data, no licensed assets. Semver; a breaking change is a major version plus a migration note in the mailbox. A change must stay additive and must not create a mandatory runtime coupling between unrelated products.

## Rules for every agent
- Never edit a shared main checkout and never clone or copy the repo: use `git worktree add` under `/Users/shall/Documents/Peraonal/Work/_worktrees/kiorly-backend-components/<agent>-<task>` (branch `<agent>/<task>`); run `git worktree list` first and delete your own worktree when finished.
- Normal pushes only: fetch and rebase, never force-push, never rewrite another agent's branch. Check the open PRs and the Clinic agent mailbox (`_docs/agent-mailbox/` in `mshall/kiorly-clinic`) before touching shared paths.
- Never weaken a gate, required check, scan or test; no fake green. No secrets, credentials, real data or PHI in the repo. Kiorly names only (no legacy brand word).
- Write once and reuse: before adding a component, util or helper, search `kiorly-ui-components`, `kiorly-backend-components` and the other Kiorly repos. Shared code is consumed by pinned version or SHA, never copied.
- No deploys, no live-infrastructure changes without founder authorization. Use evidence labels only (BUILT, CI VERIFIED, MERGED, MEASURED, CODE-READ, DEPLOYED, UNVERIFIED).

## Founder decision governance (permanent, founder policy 23 Dec 2026; binding for every agent)
- Canonical text: [`_docs/governance/FOUNDER_DECISION_GOVERNANCE.md`](https://github.com/mshall/kiorly-clinic/blob/main/_docs/governance/FOUNDER_DECISION_GOVERNANCE.md) in `mshall/kiorly-clinic`; register: `_docs/architecture-hardening/FOUNDER_PENDING_DECISIONS.md` there.
- Decide routine reversible engineering choices yourself inside approved architecture, quality, security and financial policy; do not escalate them.
- Founder approval is mandatory for: material security policy changes, privileged infrastructure access changes, new financial commitments, production launch authorization, material commercial strategy changes, regulatory or clinical risk acceptance, irreversible infrastructure or data deletion, material weakening of quality or security controls.
- A pending decision blocks only its dependent workstream; independent work continues.
- Register statuses: Approved, Pending Approval, In Progress, Implemented, Verified, Closed, Blocked. Founder approval alone never means implemented; closing needs measurable evidence and independent verification.
- Never expose root credentials, MFA codes or unrestricted admin sessions to agents.
