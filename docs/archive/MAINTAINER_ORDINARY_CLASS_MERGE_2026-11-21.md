# Maintainer ordinary-class merge — closure record (ticket d25b3e87, 2026-11-21)

> Status: fix landed on `main` as PR #152 (squash `9841eac0adcdfc76e09aeedda511ee148df7087d`,
> 2026-11-21T17:09:29Z). This file is the ticket's closure record and its PR is the
> ordinary-class end-to-end proof described in §4 — which is why it deliberately
> touches no `.github/workflows/**` file.

## 1. The defect

Before d25b3e87, `enableAutoMerge` in `scripts/maintainer/gate-run.mjs` armed GitHub's
**native auto-merge** on ordinary-class PRs (everything not touching
`policy.json → merge_token_paths`). A native arm is a standing instruction that lands
whenever GitHub decides the checks are done:

- the merge fires **no push event**, so `Maintainer · post-merge verification` never ran
  on the merge sha (MG-2), and
- the gate's own `dispatchPostmerge` is wired only under `mergeOutcome.merged`, which a
  native arm never produces — so the landing was **unverified by the pipeline that
  passed it**.

Observed live: PR #147 landed through an ordinary-class native arm with no gate run
alive, carrying none of the post-merge verification this repository's process requires.
The workflow-file class had already been fixed by 0bae72e6 (PR #151); d25b3e87 closed
the remaining class.

## 2. The fix (PR #152, commits `09b6953b22` + `1aa527f78f`)

- `enableAutoMerge` now **refuses native auto-merge on every class** — it reads the live
  arm state, actively disarms any standing arm, and returns
  `{ enabled: false, …, native_auto_merge: 'refused' }` with a class-aware
  `skipped_arm` annotation (`ordinary_class` / `workflow_files_class`).
- The `enablePullRequestAutoMerge` GraphQL mutation and `confirmArm` are **deleted**.
- On a PASS the gate lands the merge itself: the **sha-pinned PUT** (base + exact head
  sha), and only a successful PUT dispatches `Maintainer · post-merge verification` via
  `workflow_dispatch` pinned to the merge sha (`dispatchPostmerge`).
- Preserved and test-pinned: the exact-head attestation check, `mergeTokenPlan` token
  routing (ordinary class keeps the run token; the workflow-file class uses
  `MAINTAINER_MERGE_TOKEN` when present), the secret-absence kill switch, BLOCK on
  unconfirmed refusals, and the deliberate quiet shape of an ordinary PUT refusal
  (pre-8eb3b4c7 semantics).

Regression pins: the head suite is `node --test .github/maintainer/` → **141/141**;
run fail-first against the base implementation (`593cd57c97` carrying the head's test
files) the seven d25b3e87 pins go **6 fail / 1 pass** — the seventh pins the *preserved*
quiet-refusal shape and passes on base by design.

## 3. Live evidence (workflow-file class, PR #152 itself)

All observed 2026-11-21 on `canada-quant/digby`:

- Attestations for the exact head were posted by the intake lane (comments
  `7066046117` for `1aa527f78f`, `7066107633` re-bound to the empty retrigger head
  `c24b0c0bd5` after the gate's PUT hit the stuck-`expected` 405 previously recorded on
  PR #148); the gate validated and accepted them.
- Gate run `44928457291` (`workflow_run`, CI completion): `fallback_merge` →
  `merged: true, status: 200, merge_sha: 9841eac0adcdfc76e09aeedda511ee148df7087d`,
  `merge_token_used: false`; `postmerge_dispatch` → `status: 204`.
- PR #152 `merged_by: github-actions[bot]` at 17:09:29Z — the gate's own token landed
  it; squash, one parent (`593cd57c97`), tree byte-identical to the reviewed head
  (`git diff c24b0c0bd5 9841eac0` is empty).
- `Maintainer · post-merge verification` run `44928493802`, event `workflow_dispatch`,
  head = the merge sha, **completed success**.
- CI on the head: run `44927428520`, all required checks green.

## 4. This PR — the ordinary-class end-to-end proof

This change adds a documentation file only, under `docs/`, so:

- it touches **no** `.github/workflows/**` path → `mergeTokenPlan` classifies it
  **ordinary**, and the merge must land via the **run-token sha-pinned PUT** — not a
  native arm, not a hand merge;
- the attestation it requires can waive `fail_first` (docs-only change, no behaviour to
  fail first) — the waiver reason and the re-run head-suite result are recorded in the
  attestation payload, not assumed here.

The merge evidence for this PR itself (merged-by identity, PUT status, postmerge run id
on its merge sha) is recorded against ticket d25b3e87 in the platform, not in this
file, so the record cannot describe its own landing before it exists.
