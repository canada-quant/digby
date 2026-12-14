# Maintainer gate hardening — 2026-11-22

> Implementation record for the maintainer-review hardening wave (owner-directed,
> fleet scope). Four changes, four commits, one PR. The living runbook is
> `docs/AUTONOMOUS_MAINTAINER.md` (updated in the same PR); this file records WHAT
> changed, what is LIVE vs NOT live, the owner setup steps, and residual risks.

## 1. Split issue triage from PR risk classification — LIVE with this PR

**Defect (confirmed by direct read of `intake.mjs`):** `triageIssue` ran the same
text heuristics on issues AND pull requests, so an ordinary PR whose body contained
the word "security" — or merely NAMED `docker-compose*.yml` / `.github/workflows/**`
in prose — was parked **P0 `security`** and stamped `maintainer:blocked`.

**Fix:** `classifyPullRequest` (changed files via the gate's own `classifyFiles` +
concrete vulnerability claims only) for PRs; `triageIssue` unchanged for issues
(a report from the world keeps the conservative posture — pinned by tests).
`labelTransition` lifts stale text-only parking idempotently, ONLY where this
pipeline's own evidence comment proves it applied the label on text-only grounds.
`maintainer-intake.yml` re-runs on `synchronize`/`reopened`/`edited`.

**Tests:** `.github/maintainer/intake.test.mjs` — 17 fail-first fixtures: the noisy
classes (bare "security", prose path names, "hardens security" source PRs) and the
true positives on both kinds (auth-bypass/CVE/leaked-credential claims, issue
bare-word P0 preserved).

## 2. Base currency — the merge result must be the tested tree — LIVE with this PR

**Defect (documented in §6 as an accepted gap):** branch protection has
`strict:false` and the gate had no ahead/behind logic — green checks on an OLD
head/base could merge onto a NEW main, having never tested the content that lands.

**Fix (repo-side, enforceable now):** `policy.json → require_current_base: true`;
`evaluate()` §2b blocks `base_not_current` unless merge-base(head, main) EQUALS the
current main head; `gate-run.mjs` fetches the main head + compare fresh and FAILS
LOUD (exit 2) when it cannot. With a current base, the sha-pinned squash reproduces
the head's own tree — the exact tree the green checks tested — so the merge result
IS the tested tree and postmerge's `tree(merge)===tree(head)` proof holds by
construction. `summarise()` carries the remediation on the check run.

**Tests:** `.github/maintainer/gate-base-currency.test.mjs` — 10 fixtures including
`buildVerdict` fail-loud and stale-base BLOCK via a stubbed transport.
`ci.yml` gained the `merge_group` trigger as the prerequisite for the admin step.

**PLANNED ADMIN STEP (owner; completed 2026-11-24):** `strict` branch protection
is now ON for `main` (GitHub-layer defence-in-depth alongside the gate's
`require_current_base: true`).

## 3. Identity-bound approval for security-sensitive changes — LIVE (2026-11-24)

**Defect (structural, one maintainer account):** the attestation's authenticity
rested on `allowed_attestation_authors: ['pasta-paul']` — structurally the PR
author — plus caller-supplied reviewer/author MODEL strings. Different strings do
not prove a different reviewer ran.

**Fix:** `evaluate()` §5b — when `policy.approval.required_for_security_sensitive`
is `true`, PRs touching `security_sensitive_paths` REQUIRE a
check run authored by the `digby-maintainer-approver` GitHub App
(`policy.json → approval`), bound to the exact head, the exact CURRENT main head
(`base_sha` — previously "recorded, not enforced") and the exact diff digest
(blob-sha bound). `scripts/maintainer/approve.mjs` posts it (stdlib RS256 App JWT;
fails closed on missing credentials / moved head / truncated files / digest
mismatch); `.github/workflows/maintainer-approve.yml` runs it in the protected
environment `maintainer-approval`. The comment attestation stays as the
structured-findings record; `evidence.independence` reads `app-check` only when an
approval verified.

**Status (2026-11-24):** LIVE. `digby-maintainer-approver` (App ID `5908394`,
owned by `canada-quant`, installed on `canada-quant/digby` with `checks: write`,
`metadata: read`) is installed; the protected environment `maintainer-approval`
(required reviewer `pasta-paul`, protected branches only) holds
`MAINTAINER_APP_ID` and `MAINTAINER_APP_PRIVATE_KEY`; and
`approval.required_for_security_sensitive` is set to `true` in
`.github/maintainer/policy.json`. Even if a future PR attempts to toggle the
flag back to `false`, `gate.mjs` §5b still fails closed
(`approval_prerequisites_unconfigured`, PR #161).

**Tests:** `.github/maintainer/approval.test.mjs` — 21 fail-closed + soft-launch fixtures:
author=self shape (the ACTIONS app's check run is the WRONG app), no credential /
no check run, head moved, check run off-head, base moved, forged/edited digest,
unparseable payload, incomplete file metadata, expired, ordinary PRs unaffected,
RS256 JWT verification (incl. escaped PEM), `resolveApprovalToken` fail-closed.

**OWNER SETUP (one-time, admin — no credentials were fabricated by the lane):**
1. Create the GitHub App `digby-maintainer-approver` (Checks: read & write, this
   repo only); install it; download the private key.
2. Create the environment `maintainer-approval` with required reviewer = the owner;
   add `MAINTAINER_APP_ID` + `MAINTAINER_APP_PRIVATE_KEY` as ENVIRONMENT secrets.
   (Or run `approve.mjs` from the owner machine only.)
3. Flip `approval.required_for_security_sensitive` to `true` in `.github/maintainer/policy.json`.

## 4. Post-merge verification fails CLOSED without a health target — code LIVE (soft-launch `false` until `DOGFOOD_HEALTH_URL` set)

**Defect:** `ci.ok && dogfood.ok !== false ? 'verified' : 'failed'` — an unset
`DOGFOOD_HEALTH_URL` answered `ok:null`, which is not `!== false`, so the
unconfigured state PRINTED `"verified"` and exited 0 (contradicting §9's own "not a
pass" language).

**Fix:** `decideVerdict` (exported, unit-pinned): with
`policy.postmerge.require_health_target: true`, unset health target + green ci ⇒
verdict **`unverified`, exit 3** (distinct from `failed`'s exit 1), with the ONE
bootstrap step in `action_required`.
`unverified` is explicitly NOT the rollback path — revert stays reserved for
`failed` (red/absent checks, revision mismatch, tree mismatch). Optional
`DOGFOOD_HEALTH_TOKEN` SECRET sent as a Bearer so the health surface can be
authenticated; the intended surface is the deployment's EXISTING read-only
health/revision endpoint (`{"revision":"<full sha>"}`) — this repository creates
no new public endpoint.

**Soft-launch default (2026-11-24):** `policy.json` ships with
`postmerge.require_health_target: false` so post-merge checks stay green until
`DOGFOOD_HEALTH_URL` is configured. Once you set the `DOGFOOD_HEALTH_URL`
repository variable (and optional `DOGFOOD_HEALTH_TOKEN` secret), flip
`postmerge.require_health_target` to `true` in `.github/maintainer/policy.json`.

**Tests:** 7 new cases in `postmerge.test.mjs`; verified end-to-end beyond unit
level — the real CLI against a stubbed transport with no `DOGFOOD_HEALTH_URL`
exits 3 printing `verdict: "unverified"` + `action_required` (exit 3 is the
unverified verdict's code — `postmerge.mjs` header and `postmerge.test.mjs` pin
0 = verified, 1 = failed, 2 = error, 3 = unverified; corrected 2026-11-22 from a
stale "exits 1" claim found by the round-2 adversarial review).

## Verification

- Full maintainer pin suite (`node --test .github/maintainer/`): **200 pass, 0
  fail** at this PR's head (was 141 at base; 193 at `091ad82` when this record
  was first written, 197 at merge head `9d27d71`, 198 at `84940cd` — each
  pinned regression adds cases, so the count is a floor, not a ceiling).
- New/changed pure logic is covered by 52 new fixtures across four new/extended
  test files; every fix-first claim above is pinned by a test that fails on the
  pre-change code.
- Branch-protection and repo settings were NOT modified by this change (verified:
  the diff touches no such call sites).

## What is NOT live until the owner acts

1. ~~`strict` branch protection (§2 admin step)~~ — **LIVE (2026-11-24).**
2. ~~The `digby-maintainer-approver` App + protected environment (§3)~~ — **LIVE (2026-11-24).**
3. `DOGFOOD_HEALTH_URL` variable (§4) — still deferred (`require_health_target: false`):
   no public auto-deploying instance tracking `canada-quant/digby:main` is currently
   reachable from GitHub Actions (the private dogfood host is Tailscale-only and runs a
   separate revision; the hosted cloud instance omits `revision`). Set
   `DOGFOOD_HEALTH_URL` and flip `postmerge.require_health_target: true` once a
   reachable dogfood instance auto-deploys `main`.

## PRs #125 / #133 (read-only report, 2026-11-22 07:24Z)

Both OPEN, non-draft, `mergeable`, `mergeStateStatus: BLOCKED` — **solely** on
`maintainer · exact-head attestation = FAILURE`; the other ten checks are SUCCESS
(`backend · typecheck + lint`, `evaluate`, `triage`, `security · npm audit`,
`backend · jest`, `digby-mcp`, `digby-cli`, `maintainer · gate pin suite`,
`frontend · typecheck + lint + test + build`, `secret scan (gitleaks)`).
Last updated 2026-11-20T17:32Z. This change does NOT merge, rebase or touch them;
their authors own the refreshes (lanes e196fd28 / ce589037 per the fleet
supervisor). Note: under the new base-currency and (once configured) approval
rules, their refresh path is update-from-main → CI → attestation → approval.

## Residual risks (stated, not hidden)

- The identity-bound approval is only as strong as the protected environment: if
  the owner stores the App key as a PLAIN repository secret (not environment-
  scoped), a lane workflow on main could read it and self-approve. The workflow
  and runbook say so explicitly.
- `base_not_current` closes the tested-tree gap for GATE merges; a human merge via
  the GitHub UI still relies on branch protection (hence the §2 admin step).
- A narrow TOCTOU window remains (adversarial review m7): the main head is read
  seconds before the sha-pinned PUT, so a base move inside that window can
  still land an untested tree. The head race is closed (`sha` makes GitHub
  refuse a moved head); the base race is backstopped post-hoc by postmerge's
  `merge_tree_differs` fail-closed check, and fully closed by the strict /
  merge-queue admin step.
- The unconfigured-health RED state will look like a regression on every merge
  until `DOGFOOD_HEALTH_URL` is set — `unverified` + `action_required` exist so
  the run output itself explains it.
- Air-gap gate and other workflows were NOT modified beyond what this record
  states; the airgap run 44993999831 failure on main head 9ca7ad8 predates this
  change and is untouched by it.

## Post-review fix — the attestation review caught a real blocker (2026-11-22)

The different-model review commissioned for the gate attestation (deepseek-flash, session `4d8c2e09` — a different vendor and model from the glm-5.3 implementer) found one **blocker** at `84940cd`: `getCompare()` read `body.merge_base_sha`, a field GitHub's REST compare endpoint never returns. The merge base rides at `merge_base_commit.sha` — the shape the repo's own pre-existing `revert.mjs:86` already used. With `require_current_base:true` the merge base was therefore null for EVERY pull request, and the gate blocked everything with `base_not_current` — proven live on PR #154 itself (behind_by 0, merge base == main head, yet `current:false`). Fail-closed in direction, but the autonomous merge path was dead. The suite was blind because the fixture fabricated the invented field.

Fixed in this PR: `getCompare` reads the real shape (a missing `merge_base_commit` still yields null ⇒ fail-closed), the stale-base fixture uses the REAL API shape, and a regression test asserts a current base through the real shape — verified fail-first by mutation (reverting the read fails BOTH tests). The same review's minor — `intake-run` ignoring `getFiles()`'s truncated flag when classifying — is fixed too: a truncated file list can understate security relevance, so `labelTransition` now refuses to LIFT a prior text-only security parking on partial data (`files_truncated_lift_refused_partial_classification`); parking/adding is unchanged, and the gate's own `changed_files_truncated` guard still blocks such PRs from merging. Fail-first verified by mutation (guard removed ⇒ the new fixture fails).
