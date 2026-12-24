# Artifact fetch tool (AH-D3, ADR-214 phase P3)

`tools/artifact-fetch.mjs` downloads public library release assets listed in the `artifacts` section of a lock file and verifies every SHA-256 pin. It is **additive**: the existing `git fetch` flow (`tools/libs.mjs`, `libs.lock.json` `libs`) is unchanged, so rollback is "do not call this tool". Evidence: FIXTURE_TESTED (offline, stubbed network). No release was read or created, no spend.

## Behaviour
| Property | Behaviour |
|---|---|
| Default | dry-run: prints the plan, no network, no writes (`plan`, or `fetch` without `--execute`) |
| `--execute` | downloads every selected pin, verifies all in memory, then writes via temp file and rename |
| Fail closed | structural pin error, verifier not loadable, host outside the allowlist (`github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`), HTTP error, non-gzip body, body over 256 MiB, digest mismatch: exit 1 and **nothing is written**, not even the assets that matched |
| No overwrite | an existing file with another digest is never replaced; an identical file is left as is |
| No retry | a failed download is reported once, never retried |
| Second check | after writing, `verifyPins(pins, { dir })` re-reads the files on disk |

## Pin structure check: `verifyPins` from the workspace tool
The pin rules (SemVer, 64-hex digest, 40-char source commit, release-asset URL, tag ends in `v<version>`, no private package) live once, in workspace `tools/artifacts/src/publish.mjs` (`verifyPins`, workspace PR #547). They are not copied here. Give the tool the module path with `--verify-module <path>` or `KIORLY_ARTIFACTS_VERIFY_MODULE`; without it the tool refuses to run. The digest of the downloaded bytes is computed in this tool as well, so a verifier bug alone cannot let a bad asset through.

## Use
```
node tools/artifact-fetch.mjs plan  --lock libs.lock.json --verify-module <workspace>/tools/artifacts/src/publish.mjs
node tools/artifact-fetch.mjs fetch --lock libs.lock.json --out vendor/artifacts --only <name> --verify-module <...> --execute
```
Exit codes: 0 ok, 1 verification or refusal, 2 usage.

## Tests
`node --test tools/artifact-fetch.test.mjs` (not yet wired into CI: the agent token has no `workflow` scope; owner action: add `- run: node --test tools/artifact-fetch.test.mjs` after the polarity test step in `.github/workflows/ci.yml`). With `KIORLY_ARTIFACTS_VERIFY_MODULE` set, the same scenarios also run against the real `verifyPins`.

## Open items (UNVERIFIED)
- No consumer lock file has an `artifacts` section yet; first adoption (a library publishing its release asset) is an owner action.
- How consumers obtain the verifier module in CI (pinned workspace checkout vs publishing the verifier as an asset) is a follow-up decision.
- Not exercised against real GitHub redirects or a fork-PR anonymous fetch.
