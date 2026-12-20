# Contributing

1. Claim your paths (Clinic `_docs/LLM_HANDOFF.md` section 0b, mailbox). Work in your own worktree under `/Users/shall/Documents/Peraonal/Work/_worktrees/kiorly-backend-components/<agent>-<task>`, branch `<agent>/<task>`.
2. Search first: is it already here or in another Kiorly repo? Reuse or move it here; never copy.
3. New capability = additive. Extension points are documented in `docs/EXTENDING.md`. Breaking change = major version plus migration note.
4. Open a PR with normal title; merge on exact-head green; no force-push; no weakened gates; no secrets or real data.
5. Update the mailbox (Clinic `_docs/agent-mailbox/`) when you add or change a public export, so consumers can adopt.
