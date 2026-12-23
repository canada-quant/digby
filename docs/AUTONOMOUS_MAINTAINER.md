# The autonomous maintainer

This repository is maintained by a **recurring Digby lane** running the pipeline in
this document, plus a small amount of **deterministic GitHub automation** that makes
the pipeline's rules enforceable rather than advisory.

The point is not "an AI merges things". The point is that **the merge rules are
mechanical**: they are evaluated against GitHub metadata, they are byte-bound to an
exact commit, and they cannot be satisfied by who you are.

> **Nothing here trusts author identity.** A pull request from the repository owner,
> from an outside contributor, or from another agent travels the *same* path and is
> blocked by the *same* checks. There is no "trusted author" shortcut and no blanket
> auto-merge: the gate never arms native auto-merge — on a PASS it lands the merge
> itself (the sha-pinned PUT) and dispatches post-merge verification — and a new
> commit invalidates all of it.

---

## 1. The pieces

| Piece | Where | What it guarantees |
| --- | --- | --- |
| Policy | `.github/maintainer/policy.json` | One machine-readable file: required checks, security-sensitive paths, priorities, attestation rules. Changing the rules is a reviewable diff. |
| Gate logic | `.github/maintainer/gate.mjs` | Pure decision function. No network, no checkout. Deterministic: same inputs ⇒ same verdict. |
| Intake logic | `.github/maintainer/intake.mjs` | Pure triage: priority, labels, route, and the next action for the lane. |
| Gate self-test | `.github/maintainer/*.test.mjs` | `node --test` — 264 behavioural tests pinning how the gate *fails*, across the fourteen suites (re-counted 2026-12-23): gate 75, gate-arm 29, approval 21, intake 20, gate-run 17, gate-large-pr 13 (complete changed-file enumeration past GitHub's 3,000-file files-API cap — see §4), gate-check-publication 13, postmerge 13, gate-signature 12, gate-base-currency 11, gate-workflow 10, attest-signing 10 (2026-12-08, stage-2 wiring: seed/PEM envelope parity, strict-seed refusal, public-half derivation → gate round trip, fail-closed CLI contract, no-leak), gate-fail-closed 8, gate-required-attestation 7. The gate must be green to be trusted. (Counts drift as pins are added — the durable fact is the suite runs in CI and every defect class named here has a fail-first test.) |
| Gate workflow | `.github/workflows/maintainer-gate.yml` | Runs the gate on every PR event, on every PR comment, and on `workflow_run` completion of `ci.yml`; publishes the `maintainer · exact-head attestation` check (a branch-protection REQUIRED context on `main` since 2026-11-20 — see §6). The job id is `evaluate`, NOT `gate`: a job id becomes a check-run name on the evaluated head, and a non-required failing job check pins the PR at UNSTABLE (name-agnostic) — so the job's own exit code is delivery-coded (see `jobExitCode` in `gate.mjs`), not verdict-coded. |
| Intake workflow | `.github/workflows/maintainer-intake.yml` | Triages a new issue/PR once, deterministically, with an evidence comment. |
| Post-merge workflow | `.github/workflows/maintainer-postmerge.yml` | Verifies the *merge result*: required checks on the merge commit, and (REQUIRED, fail-closed since 2026-11-22) the deployment health/revision leg — unset `DOGFOOD_HEALTH_URL` ⇒ verdict `unverified`, exit 3. |
| Lane scripts | `scripts/maintainer/*.mjs` | What the recurring lane runs: `gate-run`, `attest`, `postmerge`, `revert`. |

The existing `ci.yml` is unchanged and remains the source of the four required
checks. Nothing in this pipeline replaces, weakens or duplicates it.

---

## 2. State machine

Every item is a GitHub issue or pull request. **GitHub is the state store** — labels
plus evidence comments — so a lane firing that starts cold can resume from the
repository alone. No separate database, no local ledger that can drift.

```text
                          ┌──────────────────────┐
   issue opened ────────► │ INTAKE (deterministic)│
                          └──────────┬───────────┘
                                     │
              ┌──────────────────────┼───────────────────────┐
              ▼                      ▼                       ▼
      security-sensitive        needs reproduction         triaged (P1–P3)
      (label + park)            (label, ask, park)              │
              │                      │                          ▼
              │                      │                    IN PROGRESS
              │                      │                  branch + PR opened
              │                      │                          │
              │                      │                          ▼
              │                      │              ┌───────────────────────┐
              │                      │              │ REQUIRED CI on head   │
              │                      │              └──────────┬────────────┘
              │                      │                         │ green
              │                      │                         ▼
              │                      │              ┌───────────────────────┐
              │                      │              │ INDEPENDENT REVIEW    │
              │                      │              │ of the exact head     │
              │                      │              └──────────┬────────────┘
              │                      │                         │ verdict
              │                      │              ┌──────────┴──────────┐
              │                      │              ▼                     ▼
              │                      │           pass                  fail
              │                      │              │                     │
              │                      │              ▼                     ▼
              │                      │      ┌───────────────┐      REPAIR (new
              │                      │      │ GATE: pass    │       commit ⇒ back
              │                      │      │ check + auto- │       to CI)
              │                      │      │ merge enabled │
              │                      │      └───────┬───────┘
              │                      │              ▼
              │                      │        MERGED (exact head)
              │                      │              │
              │                      │              ▼
              │                      │      POST-MERGE VERIFY
              │                      │       ├─ verified ──► DONE
              │                      │       └─ failed ────► REVERT / FOLLOW-UP PR
              ▼                      ▼
         OWNER / private        AWAITING REPRO (parked; lane may add a
         security channel        reproduction itself and continue)
```

Transitions the lane must never shortcut:

- **→ MERGED** requires a `pass` verdict from the gate on the head that is merged.
- **fail → MERGED** is impossible: a `fail` verdict writes `attestation_not_pass`.
- **new commit → MERGED** is impossible without a fresh attestation: the payload
  names a `head_sha`, and the gate ignores attestations for any other head.
- **post-merge failed → main fixed by bot** is impossible: the only mechanism is a
  revert *pull request* that passes the same gate.

---

## 3. Intake

Intake is deterministic (`intake.mjs`), not a judgement call — and it is **split by kind**
(since 2026-11-22). Issues and pull requests are different objects: an issue is a
report from the world whose only signal is text, so the conservative heuristics below
govern it unchanged. A pull request is our own work with machine-readable metadata, so
it is classified by `classifyPullRequest` from its **changed files** (the gate's own
`classifyFiles`) plus **concrete vulnerability claims** — the bare word `security`, or
naming `docker-compose*.yml`/`.github/workflows/**` in prose, no longer parks a PR P0.
A PR routes `security` only on a concrete claim (CVE id, named injection/bypass/
escalation class, leaked credential); a PR that merely *touches* security-sensitive
paths is P1 lane work the **gate** holds to the security-review attestation
requirements; a docs/tests-only PR is P3. Stale text-only parking is lifted
idempotently — but only where this pipeline's own evidence comment proves it applied
the label on purely text grounds (`labelTransition`); a human's label, or a prior
concrete claim, is never lifted.

**Issues** (priority table — unchanged, deliberately conservative):

| Priority | Trigger |
| --- | --- |
| **P0** | The report names a security concern (`security`, `vulnerab`, `CVE-…`, `XSS`, `SSRF`, auth bypass, leaked credential) **or** names a security-sensitive path. Label `security-sensitive`, route `security`, park. |
| **P1** | A breakage report (`crash`, `won't start/boot/install`, `data loss`, `upgrade fails`, `regression`) **with** a reproduction. |
| **P2** | Ordinary defect. A report **without** a reproduction gets `maintainer:needs-repro` and is not worked until one exists (or the lane produces one). |
| **P3** | Docs, typos, polish, feature requests. |

Two rules that are deliberately conservative:

1. **Under-classifying a security report is the expensive mistake.** A false P0 costs
   a private conversation; a false P3 costs a disclosure. So the security matcher is
   broad and a hit routes to the private channel (`SECURITY.md`), never to a public
   discussion of exploitability.
2. **A reproduction is required, and the lane may supply it.** "Cannot reproduce" is
   an acceptable outcome — but it is recorded, and the item is parked rather than
   guessed at. The lane may build the reproduction itself (in the isolated
   environment of § 7) and continue.

Intake is idempotent: it fingerprints (title, state, labels, decision) and writes one
comment carrying `<!-- digby-maintainer-intake:<fp> -->`. A re-run with the same
fingerprint is a no-op. Changing the item changes the fingerprint, which produces a
new triage — once.

---

## 4. Security-sensitive paths

`policy.json → security_sensitive_paths` (globs). Touching any of them adds two
requirements that cannot be waived:

1. `security_reviewed: true` in the attestation, **and**
2. `security_paths_reviewed` must list **every** security-sensitive file the PR
   touches — not a sample, not the directory. The gate computes the list itself from
   the changed files and refuses if one is missing.

The current set covers auth, credentials, secrets, crypto, permissions, tenancy,
every change to `.github/workflows/**` and `.github/maintainer/**` (a change to the
gate must be reviewed as a security change — that is the point), the Prisma schema,
compose files, `deploy/**` and the publish scripts. Extending it is a one-line diff
to `policy.json` and is itself a security-sensitive change.

**The changed-file list is complete even past GitHub's 3,000-file cap.**
`GET /pulls/{n}/files` is documented (and verified live) as capped at 3,000 entries —
page 31 answers `[]` — so a larger PR could never satisfy the gate's own completeness
check. `getFiles()` in `scripts/maintainer/gh.mjs` therefore completes any list over
the cap from the recursive git-trees API: the merge-base tree and the head tree, diffed
by path + blob sha in code (metadata only — no checkout, §7), with the files-API prefix
cross-checked against the diff. If completeness cannot be **proven** — a
`truncated: true` tree, an unreadable merge base, a prefix path missing from the diff,
a diff smaller than the PR's declared `changed_files`, any API error — the list stays
`truncated: true` and the gate BLOCKS with the unchanged
`changed_files_truncated:<have>/<declared>` reason. Every consumer (`gate-run.mjs`,
`approve.mjs`, `attest.mjs`, `intake-run.mjs`) reads this ONE `getFiles()` result, so
`filesDigest` is computed over the same file set everywhere; the verdict evidence
carries `changed_files_meta` (`source: 'pulls-files' | 'git-trees'`, `complete`).

**SECURITY.md governs disclosure.** A security issue never gets a public plan, a
public reproduction, or a public fix discussion. The lane's job on a P0 is to route
and stop, not to be helpful in public.

---

## 5. Evidence schema — the attestation

An attestation is a fenced JSON payload in a PR comment, between hidden markers, so
it renders as prose for a human and parses as data for the gate.

```text
<!-- digby-maintainer-attestation:begin -->
```json
{ …payload… }
```
<!-- digby-maintainer-attestation:end -->
```

### Payload

| Field | Required | Meaning |
| --- | --- | --- |
| `schema_version` | yes | Must equal `policy.attestation.schema_version` (currently `1`). |
| `head_sha` | yes | The **exact** commit reviewed. Anything else and the gate ignores the block. |
| `base_sha` | no | The base the reviewer diffed against (recorded, not enforced). |
| `pr` | no | Pull request number. |
| `verdict` | yes | `"pass"` or `"fail"`. Only `"pass"` can satisfy the gate. |
| `generated_at` | yes | ISO-8601. Older than `max_age_hours` (72) ⇒ `attestation_expired`. |
| `author.identity` / `author.model` | yes | Who implemented: e.g. `lane:b3228585` / `deepseek-flash`. |
| `reviewer.identity` / `reviewer.model` / `reviewer.role` | yes | Who reviewed. The model **must differ** from `author.model`. |
| `checks_reviewed` | yes | Every name in `policy.required_checks`, so a reviewer cannot attest without having seen the CI verdict. |
| `findings[]` | yes | `{severity, summary, resolved}`. `blocker`/`major` **unresolved** ⇒ `open_blocking_findings`. |
| `tests.fail_first` | yes | `true` for a source change. A docs/test/CI-only change may use `false` **with** `tests.waiver_reason`. |
| `tests.command` | for source changes | The command that was run. |
| `security_reviewed` | when security paths touched | Must be `true`. |
| `security_paths_reviewed[]` | when security paths touched | Must cover every security-sensitive changed file. |
| `digest` | yes | `sha256` over the canonical (key-sorted) payload **excluding** the `digest` and `signature` fields. |
| `signature` | when enforcement is on | `{key_id, alg, value}` — Ed25519 detached signature over the SAME canonical core the digest covers. The public half of the key is pinned in `policy.attestation.verification_keys`; the private half exists only in prod Digby's credential vault. See §5b. |

### Why the digest matters

The comment is editable by anyone with write access, and an attestation is just text.
The digest catches **accidental and hand edits**: change one byte of `verdict` in the
posted block and the gate reports `digest_mismatch`. Be precise about what that is
worth — it is an unkeyed `sha256` over public data, so anyone who rewrites the payload
can recompute the digest. It proves **integrity**, not **authenticity**, and not
authorship.

Authenticity comes from two stacked controls. The first: the gate ignores an
attestation unless it was posted by an identity in
`policy.attestation.allowed_attestation_authors`, and it records the comment author
in its evidence. The second (2026-12-07): an Ed25519 **signature** over the canonical
core by a key the poster cannot have — see §5b. Independence (the reviewer is a
different model than the implementer) is enforced from the payload and is a real
check.

So the honest summary is four-layered, and each layer is separately recorded:

| Layer | Mechanism | What it defeats |
| --- | --- | --- |
| Integrity | `digest` (unkeyed sha256) | Hand edits and accidental corruption |
| Authenticity (author) | authorised comment author | A stranger posting themselves a "pass" |
| Authenticity (proof) | Ed25519 signature by a vault-held key (§5b) | The fork posting itself a "pass" under the shared maintainer login — PRs #182/#183 |
| Independence | reviewer model ≠ author model | A reviewer sharing the author's blind spots |

What **no** layer defeats on its own: a maintainer who deliberately writes a false
attestation. This repository has exactly one account with write access, so that
residual risk is structural, not something a workflow can remove. It is recorded in
the attestation (who, which model, which head, which findings) so that a false one is
attributable after the fact rather than invisible.

### 5b. The signature layer — authenticity a fork cannot mint (2026-12-07)

PRs #182 and #183 (selfhost Waves 2 and 3) merged 25–32 minutes after open on
exact-head attestations posted from the FORK side under the shared maintainer
account, with self-declared author/reviewer identity strings, while the
prod-side reviewer lane was still mid-review. Every textual control passed:
the comment author was the one allowed login, the reviewer model was
caller-supplied free text, and the digest — an unkeyed hash — was recomputed
by the poster. The owner's canonical autonomous loop (2026-11-24) has the
prod-side recurring maintainer lane review with an independent different model
and post the attestation; nothing in the old checks distinguished that lane's
attestation from the fork's.

The control that does: an **Ed25519 detached signature** over the canonical
core (the same bytes the digest covers), verified by `gate.mjs →
verifyAttestationSignature` against PUBLIC keys pinned in
`policy.attestation.verification_keys`.

- The **private** key exists ONLY in prod Digby's encrypted coding credentials
  — never in this repository, never on the selfhost fork. That is the one
  thing the fork cannot mint. A public verification key is not a secret and
  carries no production credential into this tree (owner security-posture
  ruling 2026-11-05).
- The **signer** is `scripts/maintainer/attest.mjs --key-id <id>` with the
  key in `$MAINTAINER_ATTESTATION_SIGNING_KEY` (PKCS#8 PEM; literal \n
  sequences are normalised — or a raw 32-byte seed in hex or single-line
  base64, which is strict: the re-encoded form must match the input, so the
  decoder's lenient junk-ignoring cannot silently change which key you hold;
  the envelope is transport, not key material). The key never travels through argv and is never a
  file in any repository.
- The **public half** for the enforcement flip comes from the same tool:
  `attest.mjs --print-public-key --key-id <id>` derives it from the vault key
  and prints the paste-ready `policy.attestation.verification_keys` entry
  (`{ "key_id": …, "alg": "ed25519", "public_key": "<base64 DER SPKI>" }`)
  plus a fingerprint for eyeball-matching the pin — public material only,
  the private half is never printed (signer-side pins:
  `attest-signing.test.mjs`).
- Problem classes: `attestation_signature_missing` (enforcement on, unsigned
  — the rollout-gated block), `attestation_keys_unconfigured` (enforcement on
  with no keys pinned — policy is DATA, fail closed), and
  `attestation_signature_invalid` / `_key_unknown` / `_alg_unsupported` /
  `_malformed:*` (a signature is present but wrong — always blocks, whatever
  the flag says: forgery is not a rollout state).
- **Staged rollout → enforcement (flipped 2026-12-08)**: the flag shipped
  `false`; while it was false, unsigned attestations kept passing, the
  signature state rode every verdict's evidence, and a PR whose policy pinned
  keys but whose attestation carried no signature got an
  `attestation_signature_pending_enforcement` note. Enforcement flipped on
  ONLY after the prod-side lane proved it could mint a valid signed
  attestation end-to-end (gate-validated dry-run on a real open PR: zero
  `attestation_signature_*` reasons); since the flip a fork-side PR simply
  WAITS for the prod lane's signed attestation instead of self-merging.

### Independence

`policy.attestation.require_distinct_reviewer_model` is `true`. The review must be
performed by a **different model** than the one that implemented the change — a
reviewer that shares the author's model shares its blind spots, and "independent"
would be a claim rather than a fact. `require_distinct_identity` is available and
currently `false`, because one account (the owner's) holds every write permission on
this repository; the reviewer is distinguished by model and seat, and both are
recorded in the payload for audit.

**Honesty note (2026-11-22 hardening):** different model-name STRINGS are caller-
supplied free text — they are recorded as evidence, and the placeholder/same-string
checks still filter the lazy cases, but they do not *prove* a different reviewer ran,
and must never be described as identity. For pull requests touching
`security_sensitive_paths` the authenticity boundary is now the **identity-bound
approval** (§4b): a check run authored by the `digby-maintainer-approver` GitHub App,
bound to the exact head, the exact main head and the exact diff digest — posted via
`scripts/maintainer/approve.mjs` from a protected environment or the owner machine,
never with a credential this repository can read. `evidence.independence` reads
`app-check` when one verified; `model-level` otherwise means exactly what it says.

`attest.mjs` refuses to attest a head that is not the current head, so a racing push
cannot be attested by mistake.

**Fail-closed guard (2026-11-24, Fleet disposition on the PR #154 landing):** the
soft-launch flag `approval.required_for_security_sensitive=false` defers the
App-check *requirement* only — it can no longer fail the class open. A PR whose diff
touches `security_sensitive_paths` (workflow files, this gate's own code and policy,
auth/secret/credential/tenant/crypto paths, prisma, `server.ts`, the gitleaks config,
compose files, the deploy/publish trees) is REFUSED with
`approval_prerequisites_unconfigured` whenever NEITHER a verified
`digby-maintainer-approver` approval check run NOR the `MAINTAINER_MERGE_TOKEN`
secret exists: the red required attestation check then blocks the merge for every
writer, admins included, and the gate performs no merge PUT. The flag is policy data
in this repository, so "flag off" can never be the thing that keeps the class safe —
a future PR could hold it off, or flip it back off after the owner turns it on, and
self-serve its approval away; the guard is CODE (`gate.mjs` §5b). PR #154 itself
auto-merged on the run token alone in exactly that unconfigured state. The plainly
non-sensitive class keeps its fail-open: nothing in the guard applies outside
`security_sensitive_paths`. Pinned by `.github/maintainer/gate-fail-closed.test.mjs`.

---

## 6. Merge

```text
required CI on head (ci.yml: 4 checks)
  AND gate verdict "pass" on that same head
  AND attestation bound to that head (digest valid, findings clear, security covered)
  AND (diff NOT security-sensitive OR a digby-maintainer-approver approval
       verified on that head OR MAINTAINER_MERGE_TOKEN configured)
       — 2026-11-24 fail-closed guard: the sensitive class cannot fail open
        │
        ▼
  label maintainer:merge-ready
  the gate LANDS the merge: sha-pinned squash PUT at the exact evaluated head
  (native auto-merge REFUSED on every class — ticket d25b3e87; any standing
   arm is read and disarmed before the PUT, whoever armed it)
  (diff touches .github/workflows/** → the PUT carries the OPTIONAL
   MAINTAINER_MERGE_TOKEN, or the PASS is annotated and an owner merges — §6,
   property 4; an arm the gate cannot disarm or read BLOCKS the merge via the
   required check)
        │
        ▼
  the gate dispatches maintainer-postmerge pinned to the merge sha (MG-2)
  and dispatches ci.yml on main so the required CI contexts exist on the
  merged commit (the App-token merge fires no push events — 2026-12-21)
```

Four properties worth stating plainly:

1. **Exact head or nothing.** Every check run the gate reads is filtered to
   `head_sha === pr.head.sha`. A green run on an older commit does not count
   (`check_stale`). The merge API call passes `sha`, so GitHub itself refuses a merge
   if the branch moved between evaluation and merge.
2. **A new commit resets everything.** `synchronize` re-triggers the gate, the old
   attestation now names a different head, and auto-merge is re-evaluated. There is no
   "approved once". This is enforced actively, not by convention: GitHub's native
   auto-merge is a *standing instruction* that merges as soon as the required checks are
   green without re-consulting this gate, so a PASS armed on one head would otherwise
   survive a later commit the gate BLOCKS. Every non-pass verdict therefore calls
   `disablePullRequestAutoMerge` (`gate-run.mjs → disableAutoMerge`) and disarms it,
   not merely declines to re-arm it.
3. **The gate performs the merge itself — attested, sha-pinned, dispatched.**
   Since ticket d25b3e87 a PASS lands through the gate's own sha-pinned squash
   PUT (`gate-run.mjs → enableAutoMerge → mergeAtHead`) on every class, and the
   gate then dispatches `maintainer-postmerge` pinned to the merge sha (§9)
   plus `ci.yml` on the default branch — the App-token merge commit carries no
   push-triggered suite, so the required CI contexts exist on main HEAD only
   because the gate dispatched them (2026-12-21).
   Native auto-merge — the previous path, and until d25b3e87 the ordinary
   class's ONLY path — is refused outright everywhere (0bae72e6 refused it on
   the workflow-file class first): a bot-landed auto-merge fires no push events
   and no gate dispatch, so it landed with no post-merge verification at all
   (observed on PR #147, armed by gate run 874). History: the arm USED to be
   the primary path ("enable, not perform"), and the run-870 observation (a
   PASS evaluated after every required check was already green answered "Pull
   request is in clean status" — an arm that can never fire) plus the run-874
   observation (an arm that succeeded despite GraphQL errors and bot-landed
   the merge unverified) are what proved the arm's deferred-merge value was nil
   and its landings unverified — the argument d25b3e87 stands on. The
   exact-head guarantee is unchanged and stronger: the PUT carries `sha` so
   GitHub refuses a moved head, a PR that is not actually mergeable is refused
   by GitHub and reported as `merged:false`, and every standing arm — armed by
   an earlier gate revision, a bot, or any other writer — is read and actively
   DISARMED before the PUT (`disableAutoMerge` confirms the disarm from the
   mutation's own payload on the success path, and falls back to reading the
   live `autoMergeRequest` state whenever the call errors or its payload is
   unusable — never assuming an error is benign). Behavioural
   pins: `.github/maintainer/gate-arm.test.mjs`.
4. **Workflow-file PRs are the one class the run's own token cannot merge — and
   the gate says so on the check run.** `GITHUB_TOKEN` in an Actions run is a
   GitHub App installation token, and GitHub refuses it for merges whose diff
   modifies workflow files ("…without `workflows` permission" — a permission that
   is not a `permissions:` key a workflow can grant its own token). Observed live
   (PR #145, gate run 44868773028, 2026-11-21): on that class the native arm
   never took (zero `auto_merge` events on the PR timeline) and the sha-pinned
   PUT answered that 403, which threw and left a green gate check next to a
   failed run nobody could tell apart from a real gate failure. Since ticket
   8eb3b4c7 the gate treats `.github/workflows/**` (`policy.json →
   merge_token_paths`) as its own merge class — and since ticket 0bae72e6 the
   native arm is REFUSED there, not merely skipped (ticket d25b3e87 extended
   that refusal to the ordinary class, §6 property 3): every gate run reads the
   live auto-merge state and disables any standing arm (whoever armed it)
   before the PUT — at a PASS every required check is green, so the arm's
   deferred-merge value is nil and the synchronous PUT is the deterministic
   path — and the PUT carries
   the OPTIONAL `MAINTAINER_MERGE_TOKEN` secret when configured — **a
   fine-grained PAT scoped to THIS repository only, with Contents read/write +
   Workflows read/write, is the documented primary** (the narrowest grant that
   works, and it carries an expiry); a classic PAT with `repo` + `workflow`
   scope also works but is stated honestly: those scopes grant workflow-file
   write across EVERY repository the token can see, not just this one. That
   token may do ONE
   thing: this merge PUT. Evaluation, labels, check runs and every read keep the
   restricted run token. Secret absent — the default, and the kill switch
   (delete it and the class reverts to owner merges): the PASS stands, the run
   stays green (the verdict was delivered; a red job check here would pin the
   PR head at UNSTABLE and read as a gate failure), and the check run itself
   carries a self-explaining, machine-greppable annotation —
   `merge-arm: workflow_files_no_merge_token` — saying an owner merge is
   required. A CONFIGURED token that still fails
   (`workflow_files_merge_token_refused`, `workflow_files_merge_failed`) keeps
   the run RED on purpose: the arm promised the merge and did not deliver it.
   And since ticket 0bae72e6 a standing arm the gate cannot disarm — or a live
   state it cannot even read — BLOCKS the merge outright: the gate republishes
   its own REQUIRED attestation check as a failure (the `evaluate` job check is
   not a required context, so a red exit alone cannot stop an armed auto-merge),
   and the next run that confirms no arm stands republishes the PASS. The
   `auto_merge_enabled` trigger re-evaluates an arm placed while the gate is
   idle (§9).
   Behavioural pins: the 8eb3b4c7 and 0bae72e6 sections of `gate-arm.test.mjs`
   (including a verbatim replay of the observed 403), the pure-function pins in
   `gate.test.mjs`, and the secret's workflow wiring pin in
   `gate-workflow.test.mjs`.

`maintainer:blocked` is applied on every non-pass verdict, so a lane (and a human
scanning the list) sees *why* nothing is happening without opening the check.

### Pull requests that predate the gate

`policy.json → attestation.legacy_prs` is a **finite list of PR numbers** that were
already open when this gate landed. Those pull requests are exempt: the gate returns
`pass` with `eligible_for_auto_merge: false`, so it never blocks them and never merges
them, and `gate-run.mjs` skips label reconciliation entirely — the pipeline does not
mutate someone else's pull request. Their own binding wave rule governs them.

There is deliberately **no date-based exemption**. One was implemented, review found it
unacceptable, and it was removed: a fixed cutoff instant silently exempts every PR
opened before it (including, in practice, the pull request that introduced this gate)
and — because the check keyed on `created_at` alone — keeps re-exempting every *future*
head pushed to those branches. That is a permanent hole for brand-new unreviewed code.
A number list cannot do that: PR numbers are unique and immutable, and an entry stops
mattering the moment its pull request closes.

When the last listed pull request closes, delete the list (leave `[]`). It is a
migration artifact, not a standing category.

### Branch protection

`main` is protected with (configured and read back; the state is verifiable with the
command below):

- the four `ci.yml` checks plus `maintainer · exact-head attestation` **required**, with
  `strict` **on** (`true`) and `enforce_admins: true` (hardened 2026-11-24).
  Both GitHub branch protection (`strict: true`) and the gate
  (`policy.json → require_current_base: true`) enforce head currency: `evaluate()`
  blocks with `base_not_current` unless the merge-base of head and main EQUALS the
  current main head (fetched fresh by `gate-run.mjs`, which fails the run loudly when
  it cannot). With a current base, the sha-pinned squash reproduces the head's own tree
  — the exact tree the green required checks tested — so the merge result IS the tested
  tree, and postmerge's `tree(merge)===tree(head)` proof holds by construction. A policy
  that demands the flag without the fact blocks with `base_currency_unverified` rather
  than guessing. The `merge_group` trigger is also present in `ci.yml` should a merge
  queue be enabled later.
- **no required approving review** (`required_pull_request_reviews: null`) — the
  independent-review requirement is enforced by the *gate* from a machine-verifiable
  attestation on the exact head, not by GitHub's review counter, which a same-account
  lane cannot satisfy on its own PR.
- `maintainer · exact-head attestation` is **required** in `required_status_checks`
  (since 2026-11-20; the list is mirrored in-tree as `policy.json → required_contexts`).
  It was briefly required during activation and removed, because a required check that
  can only report `failure` deadlocks every merge — back then the gate could not
  pass on any organic PR event (see the `workflow_run` row in §14). The 2026-11-17 fix
  (PR #50) gave the check a reachable success path: CI completes, the `workflow_run`
  re-trigger re-evaluates, and an attestation on the exact head makes it PASS (proved by
  #43, #57, #75 and #140 merging through it). Requiring it therefore stopped being a
  deadlock and became the enforcement: a PR without a valid attestation is merge-BLOCKED
  for every writer, admins included (`enforce_admins: true`). That is the gate working,
  not a wedge — the unblock is an attestation, which any writer can obtain from an
  independent reviewer.
- `enforce_admins: true`, no force pushes, no deletions.

```bash
gh api repos/OWNER/REPO/branches/main/protection \
  --jq '{checks:.required_status_checks, reviews:.required_pull_request_reviews, admins:.enforce_admins}'
gh api repos/OWNER/REPO --jq '{allow_auto_merge, allow_squash_merge, delete_branch_on_merge}'
```

Changing the required-check list is therefore a change to a protected branch's
configuration, not to a workflow — and is recorded in the organisation audit log.

**Closed gap (2026-11-20): the attestation is now branch-protection-enforced.** The
2026-11-20 governance audit (79-PR corrected scope: every Claude-authored or
`claude/*`-branch PR, found by a comment-signature sweep) showed **71 of 72 merged PRs
had landed with this check red** — exact-head CI green, no attestation,
`maintainer:blocked` label, merged anyway — because the check was advisory. Requiring
it (2026-11-20, recorded in the organisation audit log) closed that bypass for every
writer. The earlier objection ("a required check that must fail before review deadlocks
every merge") no longer holds: the check has a reachable success path, so failing until
a review exists is the intended block, not a deadlock. The one-time activation-era
removal is history (§12.2) and must not recur — if this check ever deadlocks again,
the reachable-success-path property broke, and THAT is what needs fixing.

**Break-glass (deliberate, documented, and narrow).** The attestation IS a required
check, so a broken gate blocks every merge including the PR that fixes it; the escape
hatch is: an admin temporarily removes that one context, merges the gate fix through the
four CI checks plus a manual review, then **restores it in the same sitting** and records
both actions, and §12.2 is updated rather than left falsified. This is strictly worse
than a passing gate and is never used to land a feature — if you find yourself reaching
for it twice for the same reason, the gate is misdesigned and the gate is what needs
reviewing.

A gate fix the gate itself PASSes needs none of that, even when its diff touches
`.github/workflows/**`: that class cannot be merged by the pipeline's own token
(§6, property 4), so the documented landing is a plain owner squash-merge at the green head —
exactly how PR #145 landed (owner merge 2026-11-21T05:02:46Z, two minutes after the
PASS). Break-glass is only for a gate fix that cannot pass its own gate.

---

## 7. Where untrusted code may run

The rule that keeps `pull_request_target` safe here:

> **The gate never checks out the pull request, and never runs its code.**

`maintainer-gate.yml` checks out `github.event.repository.default_branch` — the
trusted copy of the gate logic itself — and then talks only to the GitHub API. There
is no `actions/checkout` of the head SHA anywhere in that workflow, so there is nothing
from the contributing branch on the machine to execute.

When a change *does* need execution (running a reproduction, testing a fix), the lane
does it under these constraints:

1. **Isolated.** A fresh container / throwaway clone at the exact head, never the
   lane's own workspace, never the deployed lab instance.
2. **Sanitized.** No repository secrets, no cloud credentials, no deploy keys, no
   tailnet membership. The environment is stripped to what a build needs.
3. **Network-limited.** A reproduction that wants to talk to the internet does so
   through a stub (the pattern `selfhost-cleanroom.yml` already uses for model
   endpoints) — a stranger's report does not get a credential because it asked.
4. **No writes back.** Untrusted code never holds a token that can push, label, or
   comment. The lane pushes the *fix*, not the report.

Forks and untrusted contributors get **no secrets**: GitHub's default is already
read-only for `pull_request`, required checks run without credentials (see the header
of `ci.yml`), and the pipeline adds no secret of its own. The credential every run
uses is the ephemeral `GITHUB_TOKEN`, scoped per workflow and expired when it ends —
with ONE deliberate, optional exception (ticket 8eb3b4c7, §6, property 4): the
`MAINTAINER_MERGE_TOKEN` repository secret — a fine-grained PAT scoped to this
repository only (Contents read/write + Workflows read/write; the documented
primary), or a classic PAT with `repo` + `workflow` scope (works, but those
scopes are repo-wide) — that exists only so
the merge arm can merge the `.github/workflows/**` class GitHub refuses to the run's
own App token. It is exposed only to the gate `evaluate` step's env and read only by
`mergeAtHead` (`gh.mjs → api(authToken)`) — never by evaluation, labels or check-run
writes, and never by the secretless `pull_request`-triggered CI jobs that run on the
pull-request head; the one trusted exposure is the gate's own evaluate step, which
checks out the default branch only and
never executes pull-request content (the rule above). Deleting the
secret is the kill switch: the class reverts to annotated, owner-merged pull requests
with no other behaviour change.

---

## 8. The recurring lane

The Fleet Supervisor arms **one** recurring 120-minute firing on the maintainer lane.
Each firing is stateless by design and reconstitutes its work from GitHub.

### 8.1 Issue → branch → pull request

```bash
# 0. what is there? (labels ARE the state)
gh issue list  -R OWNER/REPO --state open --limit 50 --json number,title,labels
gh pr list     -R OWNER/REPO --state open --limit 50 --json number,headRefOid,labels

# 1. pick the highest-priority item whose next action is `triage` / `implement`
#    (intake.mjs → nextAction decides; a `maintainer:triaged` label means done)

# 2. branch from CURRENT origin/main, in a throwaway clone — never a stale snapshot
git fetch origin && git checkout -b fix/<slug> origin/main

# 3. write the reproduction FIRST, watch it fail, then fix
#    (the fail-first test IS the evidence; a test written after the fix proves nothing)

# 4. verify locally before pushing
cd backend && npm ci && npx prisma generate && npx tsc --noEmit && npm run lint && npm test
cd ../frontend && npm ci && npx tsc --noEmit && npm run lint && npm test && npm run build

# 5. push and open the PR (the body must answer "how was this verified")
git push -u origin fix/<slug>
gh pr create --base main --title "fix(...): ..." --body-file /tmp/body.md
```

The PR opens `--draft` only while CI is expected to be red; a draft is never
merge-eligible (`pr_is_draft`).

### 8.2 Review — by someone else

The lane **does not review its own work**. It hands the exact head to an independent
reviewer and waits:

```bash
HEAD=$(gh pr view "$PR" -R OWNER/REPO --json headRefOid --jq .headRefOid)

# a reviewer seat with a DIFFERENT model than the implementer
# (delegate role:"reviewer", or a dedicated session on another model), given:
#   - the exact head SHA
#   - the diff
#   - the reproduction/test output
#   - the CI verdict on that head
#   - the security-sensitive file list from the gate's own evidence
# it returns a report in the shape attest.mjs accepts.
```

The reviewer's brief is deliberately adversarial: find what is wrong, not confirm what
is right. Findings are structured, and an unresolved `blocker`/`major` blocks the
merge mechanically — the reviewer's opinion becomes a required field, not a comment
that can be scrolled past.

Then the lane records it:

```bash
node scripts/maintainer/attest.mjs --pr "$PR" --report /tmp/review.json \
  --reviewer-identity "reviewer:digby-code-seat" --reviewer-model "glm-5.3" \
  --author-identity "lane:b3228585" --author-model "deepseek-flash"
```

`attest.mjs` re-reads the PR, refuses a head that has moved, computes the digest and
posts the block. The `issue_comment` trigger then re-runs the gate, which re-validates
everything from scratch.

**The tool path (equivalent, no shell).** `merge_pull_request` also accepts an optional
`attestation` argument — the same payload shape `attest.mjs` accepts, posted by the
merge tool itself before the gates evaluate:

```
merge_pull_request {pullNumber: N, attestation: {
  verdict: "pass", headSha: "<exact head sha>",
  reviewer: {identity: "reviewer:<chat-id>", model: "<reviewer model>", role: "independent-reviewer"},
  author: {identity: "lane:<id>", model: "<implementer model>"},
  findings: [], tests: {fail_first: true, command: "…"}
}}
```

- the post fails (invalid args / head moved / no policy.json) → the tool refuses with
  the reason and the merge is NOT attempted;
- a fresh (within `policy.attestation.max_age_hours`, default 72h), integrity-verified,
  authorized-author (`allowed_attestation_authors`) attestation comment with an identical
  semantic digest (covering `head_sha`, `verdict`, `reviewer`, `author`, order-normalized
  `findings`, `tests`, and `security_*` fields) already exists within the first 1,000 PR
  comments and has not been rejected by the gate → the tool reuses it instead of posting
  a duplicate (otherwise it posts a fresh comment so expired, unauthorized, or repaired
  attestations are never trapped);
- the post lands and CI checks are still pending/running (`check_missing:*`, `check_stale:*`,
  `check_not_green:*=in_progress|queued|pending|expected|waiting|requested`) → the tool
  keeps polling to the ceiling so the `workflow_run` re-evaluation can pass in one call;
- the gate blocks with terminal reasons (`attestation_fail_on_record`, `open_blocking_findings`,
  `base_not_current`, `identity_bound_approval_missing`, or attestation policy violations) →
  the tool surfaces the gate's reason codes with targeted remediation instead of advising
  a blind retry;
- the post lands and the gate is green → the normal merge flow proceeds.

No `attestation` argument → the merge behaves exactly as before. Prefer the tool path
over the script: it is one call, it is receipt-visible in the run's tool log, and it
cannot race the head (the tool re-reads the PR and refuses a head that has moved, the
same as `attest.mjs`).

### 8.3 Repair

On `repair` (a `fail` verdict, or a red required check):

1. read the gate's blocking reason codes — they are machine-readable
   (`check_not_green:<name>`, `open_blocking_findings:<n>`,
   `security_paths_not_reviewed:<n>`, …),
2. fix on the branch, push — this creates a new head and resets every gate,
3. re-run the reviewer on the new head, re-attest.

The lane never argues with a `block` by editing the attestation. Editing it changes
the digest and it is rejected (`digest_mismatch`).

### 8.4 What the lane may and may not do

| May | May not |
| --- | --- |
| Triage, label, comment with evidence | Merge without a `pass` verdict on the head |
| Open branches, PRs, revert PRs | Force-push `main`, rewrite history, delete branches mid-review |
| Run the gate; on PASS, let it land the merge itself (sha-pinned PUT + post-merge dispatch) | Arm any form of native auto-merge, or merge on a `block` |
| Probe the dogfood health endpoint | Touch Cloud production / `digby.ai` |
| Escalate to the owner | Change repository visibility, publish a release, move `:latest` |

---

## 9. Post-merge verification, dogfood and rollback

`maintainer-postmerge.yml` runs on every push to `main` — and, since the 8eb3b4c7
follow-up (MG-2), on a `workflow_dispatch` the gate itself sends after a merge the
gate landed. Bot-landed commits fire no push events (observed on PR #149: merge
commit `8fe6a263` carried zero push-triggered suites; PR #147's native-auto-merge
commit carried zero `ci.yml` runs and zero post-merge runs — the nine check runs
on that sha were the gate's own evaluate runs, not push-triggered suites), so
without the dispatch a gate-landed merge would run no post-merge verification at
all. The dispatch is pinned to the exact merge sha and carries the attested PR
head (the `sha` and `head` inputs); the gate run's evidence records it under
`postmerge_dispatch`. The same App-token suppression leaves the merge commit
with ZERO `ci.yml` runs — the required CI contexts exist only on the PR head —
so since 2026-12-21 the gate also dispatches `ci.yml` on the default branch
immediately after the PUT (`workflow_dispatch` is exempt from the push
suppression); the run's `head_sha` is main HEAD, the merge commit at that
instant, so the required check runs land on the merged commit. The gate run's
evidence records it under `ci_dispatch`. Without it a gate-landed merge could
never satisfy a release gate that requires the CI contexts on main HEAD
(observed 2026-12-21: main HEAD `c225fdec` carried the postmerge `verify` run
and zero `ci.yml` check runs). A native auto-merge (label-armed, bot-landed) fires neither
a push event nor a dispatch, so it lands without post-merge verification. Since
ticket 0bae72e6 that gap is closed for the workflow-file class, and since ticket
d25b3e87 for the ordinary class as well — the gate no longer arms native
auto-merge on ANY class: every run reads the live state and disables any
standing arm (whoever armed it) before the sha-pinned PUT, annotating the check
run (`merge-arm: <class>_native_auto_merge_disabled`); an arm it cannot disarm
or even read BLOCKS the merge — the gate republishes its own REQUIRED
attestation check as a failure (`<class>_native_auto_merge_refusal_failed`),
and it turns green again on the next run that confirms no arm stands; and the
`auto_merge_enabled` trigger re-evaluates an arm placed while the gate is idle
(residual: the seconds between such an arm and that run landing; the manual
`--merge` operator mode bypasses the arm machinery). The merge path on every
class is therefore the gate's attested PUT with its dispatch, or an owner merge
whose push events fire this workflow. The former ordinary-class KNOWN GAP (an
auto-merge the gate itself armed on an ordinary PASS bot-landing with no push
event and no dispatch — PR #147) is closed by the same refusal.

**Leg 1 — required checks, on the merge commit or the attested head.** All four
required checks must be `success` **on the merge commit itself**. An `absent`
check is reported as `absent` and fails the leg: a skipped workflow is not a pass.
For a gate-landed merge the dispatch carries the **attested PR head**, and a
`GITHUB_TOKEN`-authored merge commit carries *no* check runs at all — so when
the merge commit's tree equals the attested head's tree (the squash of a head
that is current with base), the required checks are verified **on the head**
instead: the identical tree is the exact content those pull_request-triggered
checks tested green, and the gate only merges green, attested heads. (Tree
equality proves content identity — every workflow definition included — but
not that every trigger path ran: workflows fired only by
`push`/`workflow_dispatch`/`pull_request_target` are not exercised by the
required checks.) The merge commit's own check-run list is recorded in the
artifact as evidence. A tree **mismatch** is reported as `merge_tree_differs`
and fails the leg — the comparison reads `tree.sha` from the real
`/git/commits` envelope, where `tree` is an object; a `String(tree)`
comparison is vacuously equal and must not return (MG-2b, pinned by the
regression test).

**Leg 2 — deployment health (REQUIRED since 2026-11-22).** If the repository variable `DOGFOOD_HEALTH_URL` is set,
the workflow probes it and requires the reported `revision` to be the merge commit.
`docs/SELF_HOST.md` § *Checking which revision an instance runs* documents `revision`
as the value baked into the image, so a mismatch means the instance is running
something other than what was merged — a silent failure this leg exists to catch.
An optional `DOGFOOD_HEALTH_TOKEN` repository SECRET is sent as a Bearer, so the
health surface can be authenticated instead of public-unauthenticated; use the
deployment's EXISTING read-only health/revision surface — this repository creates
no new public endpoint.

If the variable is unset the leg reports `configured: false` and the OVERALL verdict
is **`unverified`, exit 3** (`decideVerdict`, pinned by tests; a DISTINCT exit
unconfigured health target must never print a successful overall verification.
**`unverified` is NOT the rollback path.** The remediation is the bootstrap step the
JSON names in `action_required`: set `DOGFOOD_HEALTH_URL` to the health/revision URL
and re-run. Revert/follow-up stays reserved for `failed` — red/absent required checks,
a revision mismatch, or `merge_tree_differs`.

The dogfood target is the Self-Hosted lab instance managed by the established
`examplegatewaynode` runbook (⚠ DANGLING REFERENCE 2026-11-12: the companion page
`docs/SELFHOST_BRIGHTDATA_ACCEPTANCE_AND_RENAME_2026-11-10.md` it cites does not
exist anywhere in the repository's history — no commit ever added or deleted it —
so this is a pointer to a document that never landed, not a recent prune; the
surviving operator material is `docs/SELFHOST_BRIGHTDATA_OPERATOR_GUIDE.md`). It
is **never** Cloud production `digby.ai`, and never the sealed evidence host.
Deployment identifiers are not committed here: the lane reads them from its own
environment.

### Rollback

On a failed post-merge verification:

```bash
# 1. open the revert PR (never a force-push, never a history rewrite)
node scripts/maintainer/revert.mjs --sha "$MERGE_SHA" --original-pr "$PR" \
  --reason "post-merge verification failed: <leg> <reason>"

# 2. the revert PR travels the SAME gate: required CI + its own attestation on its
#    own head. Reverting is not a bypass.
```

Simultaneously, a **follow-up issue** is opened with the failure evidence so the
defect is not lost when the revert lands. The revert restores service; the follow-up
fixes the cause; they are separate items on purpose.

A `merge_tree_differs` failure is a different animal: the landed tree is not the
attested head's tree (the base moved under the merge, or a non-squash method was
used). That is not evidence the merge is red — it is evidence the attestation no
longer describes what landed. The lane refreshes the PR onto `main`, re-runs the
reviewer on the new head, and re-attests; it reverts only if the landed delta is
not the PR's own.

For a dogfood instance specifically, the established rollback is the documented
`pull` + `up -d` to the previous pinned tag (`docs/SELF_HOST.md` § Pinning a release),
performed by the lane on the lab host — never by mutating `main`.

---

## 10. Audit trail

Everything needed to reconstruct a decision is retained, and all of it is public-safe:

| Question | Where the answer lives |
| --- | --- |
| Why was this PR blocked? | The `maintainer · exact-head attestation` check run (summary lists every reason code) |
| Who reviewed, on what model, at what commit? | The attestation comment payload (`reviewer`, `head_sha`, `generated_at`) |
| Has the attestation been edited since? | `digest` + comment `created_at`/`updated_at` |
| Which CI verdict did the reviewer see? | `checks_reviewed` + the check-run ids on that head |
| Why was this issue P0? | The intake comment (`priority`, `route`, `reasons`, fingerprint) |
| Was the merge verified after landing? | `postmerge-<sha>` workflow artifact (30-day retention) |
| Who changed the rules? | Git history of `.github/maintainer/policy.json` — and it is a security-sensitive path |
| Who changed protection? | The organisation audit log (`protected_branch.*` events) |

The verdict is published as a **suite-independent Commit Status** on `pr.head.sha`
(`POST /repos/{owner}/{repo}/statuses/{sha}`, context `maintainer · exact-head attestation`,
2026-11-24 root fix for the PR #154/#156 405 suite-shadowing bug), plus a best-effort
non-colliding report Check Run (`maintainer · verdict report`, `neutral` on block /
`success` on pass) and `$GITHUB_STEP_SUMMARY` carrying the full markdown breakdown.
Why Commit Status instead of a Check Run for the required context: GitHub's Checks API
has no `check_suite_id` parameter (community discussion #24616) and always assigns
API-created check runs to the EARLIEST `github-actions` suite for the head SHA; any
later `pull_request_target` event (`reopened` on PR #154, `edited` on PR #156) opened
a newer suite that superseded the earliest one and made branch protection permanently
return `405 Required status check "maintainer · exact-head attestation" is expected.`
even after PR #157 switched to fresh POSTs. Commit Statuses are keyed directly on
`(head_sha, context)` with no check-suite association, so every evaluation cycle
unconditionally supersedes the previous verdict and can never be shadowed. `pull_request_target`
also omits `edited`, `labeled`, and `unlabeled` (which never affect gate inputs).

---

## 11. Failure escalation

| Situation | Action |
| --- | --- |
| Gate self-tests red | Stop. Nothing merges until the gate is trusted. Fix the gate first. |
| Attestation rejected as `digest_mismatch` | Treat as tampering. Do not re-attest to "get past" it — investigate, then re-review from a clean head. |
| A required check is red for infrastructure reasons | Re-run the check. Never re-attest to work around a red check, and never edit `policy.json` to drop a check. |
| The gate blocks for a reason the lane believes is wrong | Fix the *reason* or change the *policy* in a reviewed PR. Never bypass. |
| `gh` / the API is unavailable | Record it, do not merge, retry next firing. |
| Two lanes both touch one item | Stop one. Labels + the example below are the tiebreak: whoever has the branch owns it. |
| Repeated identical failure (≥3 firings) | Stop retrying. Open an issue with the evidence and escalate to the owner. |
| Security-sensitive item | Route per `SECURITY.md` and stop being helpful in public. |

---

## 12. Non-negotiables

1. `main` is never force-pushed and its history is never rewritten.
2. No required check is ever removed to make a **feature** merge possible. The one
   permitted removal is of a check that **deadlocks every merge** because it can only
   pass after the very review it gates — and even then it is a deliberate, recorded
   configuration change, announced in the runbook, never a quiet step taken to land a
   specific PR. This happened once, during activation: `maintainer · exact-head
   attestation` was briefly required, blocked all merges (it reports `failure` until an
   attestation exists), and was removed. (Required again on 2026-11-20, legitimately:
   the check now has a reachable success path — see §6.) The organisation audit log shows
   `required_status_check.create` ×5 and a later `required_status_check.destroy` by
   `example-org`; both are visible above board and neither is a pattern to repeat. If you
   find yourself removing a required check more than once, the gate is misdesigned.
3. No attestation is ever hand-edited.
4. No secret is added to this repository beyond the ONE deliberate, optional exception
   of §6, property 4 (ticket 8eb3b4c7): `MAINTAINER_MERGE_TOKEN`, an arm-only PAT
   (fine-grained, this repository only — the documented primary; a classic PAT with
   `repo` + `workflow` works but is repo-wide) used solely by the sha-pinned merge PUT
   for `.github/workflows/**` pull requests
   — never for evaluation, labels or check runs, and deletable as a kill switch.
   Everything else uses the ephemeral `GITHUB_TOKEN` only.
5. No repository visibility change, no release/tag, no `:latest` move from this
   pipeline.
6. Deployment identifiers and credentials never appear in a commit, comment or log.
7. The owner's own pull requests are not special: they go through the same gate.

---

## 13. Trying it locally

```bash
# the gate's own tests (no install, ~0.1s)
node --test .github/maintainer/

# evaluate a PR without writing anything
GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/repo PR_NUMBER=42 \
  node scripts/maintainer/gate-run.mjs --json

# what would intake decide for this issue body?
node -e "import('./.github/maintainer/intake.mjs').then(m=>console.log(m.triageIssue({title:'…',body:'…'}, require('./.github/maintainer/policy.json'))))"
```
---

## 14. Activation record

What is **ACTIVE** on this repository, as opposed to merely implemented in the tree.
Every row was read back from the GitHub API, not assumed from the code:

| Piece | State | Evidence |
| --- | --- | --- |
| `ci.yml` four checks, unchanged | ACTIVE, and the four are **required** on `main` | `required_status_checks.contexts` = the four contexts |
| `maintainer · exact-head attestation` check | **PUBLISHED AND REQUIRED on `main` (since 2026-11-20)** | `required_status_checks.contexts` lists it alongside the four CI checks; mirrored in `policy.json → required_contexts`; see §6 for the history (briefly required at activation, removed as a deadlock, required again once the success path became reachable) |
| Gate workflow (`pull_request_target`) | **ACTIVE but never PASSES on an organic PR event** — see caveat | at `be6da94`: `pull_request_target` 10 runs — **0 success** / 5 failure / 4 cancelled; `issue_comment` 1 — 0 success / 1 failure; `workflow_dispatch` 9 — 9 success. Integers drift as runs accrue; the durable fact is **0 success on any organic PR event**, and every PASS so far came from a manual dispatch. **Fixed 2026-11-17 (PR #50):** the early `pull_request_target` evaluation honestly BLOCKs while CI is still running, and the old verdict-coded exit 1 painted a failing job check on the PR head that nothing repaints (the `workflow_run` re-trigger's job check lands on the default-branch sha) — that is WHY no organic run could ever succeed. The exit code is now delivery-coded (`jobExitCode`): a published BLOCK exits 0, the attestation check run on the head carries the verdict |
| `workflow_run` (CI-completed) re-trigger | **LIVE — and it carried a defect that gated the wrong PR; fixed 2026-11-17** | The trigger fires on every `CI` completion, including the `push: [main]` pipeline, so it is live. **Defect (observed, now fixed):** on a main-push completion `resolvePrNumber()` fell back to `GET /commits/<sha>/pulls`, which answers with an OPEN pull request whose **base** is that main commit; the gate then evaluated that PR's head against an event about main — publishing a `maintainer · exact-head attestation` check run on the PR (run `44028398594`: `check_run_id.published: true`, id `133851625004`), **disarming its auto-merge** (`auto_merge.disarmed: true`), and exiting 1, so main's own gate run was red. Named instances: `44028398594` on main `bbb9da00` → PR #47; `44021707765` (main `fae4aae`) → PR #46; `44022133509` → PR #45 head `2f31d1d6`; `44019978651` and `44020962864` → PR #45 head `de83b071`. (`44020671639` is NOT one of these — it is a legitimate `pull_request_target` run on PR #46's own head.) A same-repository `workflow_run.pull_requests[]` can also be non-empty and non-deterministic, so the guard must run before that source too. The job-level `if:` does **not** cover this — the same main push produced both a skip (`44026182743`) and a run (`44028398594`) — so the code guard is the real defence; do not delete it as redundant. **Fix:** a default-branch completion resolves to `null` before every other source and the CLI reports `{skipped:'not_a_pull_request_event'}` with exit 0, in a branch placed before `buildVerdict`, so no check run, label or auto-merge write is reachable. Fail-CLOSED: a missing `repository.default_branch` keeps the old sha-fallback/loud-throw behaviour. Its **PR-resolution fallback is unit-exercised** by `.github/maintainer/gate-run.test.mjs` — 16 behavioural tests; all but the last stub the transport (`globalThis.fetch`, the single egress of `api()`) and cover the fork shape (`workflow_run.pull_requests: []` → sha lookup), the unambiguous `[0]` payload, the two-PR ambiguity that must throw rather than pick, closed-only results, a 404, **the default-branch skip (with and without a non-empty `pull_requests[]`), the non-default branch that must still resolve, the fail-closed arm and the `GATE_HEAD_SHA` override**; the last one **spawns the real CLI** (a child process, so the fetch stub does not apply to it) and pins the exit-0 skip payload. Two are **fail-first**: reverting the `.body` destructure in `prNumberForHeadSha` (the MAJOR-1 dead-resolver defect), or removing the default-branch guard, each takes a test from pass to fail |
| Intake workflow | ACTIVE — one `triage` check per opened issue/PR | check `130757216598` on `daee15bf` |
| Post-merge workflow | ACTIVE — verifies the merge result on every push to `main` | run `43089400448` on `3e86b632`: `verdict=verified`, `ci.ok=true` over all four checks, artifact `13888069194` |
| Auto-merge (repo setting) | ON at the repo level, per-PR path retired | `allow_auto_merge: true` stays; since d25b3e87 nothing is enabled per PR — the gate refuses native auto-merge on every class and lands the merge itself on PASS |
| Dogfood deploy leg | **NOT ACTIVE — `configured: false`** | `DOGFOOD_HEALTH_URL` unset; the leg reports `ok: null`, which is **not** a pass |
| Pull requests that predate the gate | exempt by number, never mutated | `policy.json → legacy_prs` |

### Known environment constraints

- **A personal access token cannot publish check runs.** `POST /repos/{o}/{r}/check-runs`
  answers `403 You must authenticate via a GitHub App.` Check-run creation is a
  GitHub-App capability; inside Actions the ephemeral `GITHUB_TOKEN` has it
  (`permissions: checks: write`), a PAT does not. A lane therefore cannot publish a
  verdict from its own shell — it must let the workflow publish it, or accept the
  local dry run's `published: false` result, which is reported explicitly rather
  than silently.
- **Disarming standing arms and landing the merge both need `contents: write`, and
  read is not enough.** The `disablePullRequestAutoMerge` GraphQL mutation and the
  sha-pinned merge PUT are merge-class operations. A gate `GITHUB_TOKEN` with only
  `contents: read` answers them `403 Resource not accessible by integration` —
  observed live on the DISARM mutation failing on a blocked head (gate run
  43168554157, PR #30's head — verdict BLOCK with five reasons: four
  `check_not_green:*=in_progress` while CI was still running, plus
  `attestation_missing_for_head`), and historically on the ENABLE mutation failing
  on a passing, eligible head (gate run 43167467546, decision "pass" /
  `eligible_for_auto_merge: true`) before d25b3e87 removed that mutation. The
  workflow therefore grants `contents: write` (see the comment on the
  `permissions:` block), and `.github/maintainer/gate-workflow.test.mjs` pins the
  block so a future least-privilege cleanup cannot silently re-break the disarm +
  PUT merge path. The repo-level `allow_auto_merge` setting was already `true`;
  that alone was never the blocker.
- **The attestation check reports `failure` until an attestation exists** (see §6).
  Since 2026-11-20 it IS a required context on `main`: the `workflow_run` re-trigger
  gives it a reachable success path, so failing before a review exists is the intended
  merge-block (the unblock is an attestation), not a deadlock. Check `130757394556` on
  `daee15bf` is the worked example —
  `conclusion: failure`, title `BLOCK — 5 reason(s)`, reasons `check_not_green:*=in_progress`
  plus `attestation_missing_for_head`. **Do not** explain this by a GitHub
  `pull_request_target` counting rule: an earlier draft did, citing
  `GET /commits/<sha>/status`, and that read was refuted as non-discriminating — it
  returns `{"state":"pending","total_count":0}` for *every* commit in this repo, including
  `3e86b632` and `95361f28`, which met their required checks and merged. `/status` reads
  legacy commit statuses (none are written here); check runs live at `/check-runs`.
  The required check is the gate's own `maintainer · exact-head attestation`, whose
  passing state already means "CI green AND attestation valid" — it became requirable
  when PR #50 made that success path reachable on organic events.
- **The run's `GITHUB_TOKEN` cannot merge pull requests that modify workflow files**
  (ticket 8eb3b4c7, observed live on PR #145 / gate run 44868773028). `GITHUB_TOKEN`
  is an App installation token; the REST merge endpoint answers 403 “without
  `workflows` permission” for diffs touching `.github/workflows/**`, and `workflows` is
  not a `permissions:` key a workflow can grant its own token — no permission change
  to this workflow can fix it, only the arm-only `MAINTAINER_MERGE_TOKEN` PAT (§6, property 4)
  or an owner merge. The `maintainer-gate.yml` env wiring comment and
  `gate-workflow.test.mjs` pin that the secret is mapped exactly once, to the evaluate
  step.
- **`DOGFOOD_HEALTH_URL` is unset**, so the dogfood leg reports
  `configured: false`. That is not a pass; it is an honest "not configured". Set the
  repository *variable* (no credential involved) to activate it.
