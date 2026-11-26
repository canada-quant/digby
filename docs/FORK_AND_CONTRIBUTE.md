# Digby (`canada-quant/digby`) — Agent & Contributor Guide

> **Canonical Open-Source Upstream.** This repository (`canada-quant/digby`) is the open-source self-hosted Digby AI workspace. Read `docs/ARCHITECTURE.md` for service layout and `docs/AUTONOMOUS_MAINTAINER.md` for the deterministic merge gate.

## Repository Roles & Fork Loop

1. **Upstream (`canada-quant/digby`)**
   - Canonical open-source release line.
   - `main` is protected (`strict: true`, `enforce_admins: true`) with 5 required status checks:
     - `backend · typecheck + lint`
     - `backend · jest`
     - `frontend · typecheck + lint + test + build`
     - `secret scan (gitleaks)`
     - `maintainer · exact-head attestation`
   - **Autonomous Maintainer Gate:** Every PR is triaged by `.github/workflows/maintainer-intake.yml` and evaluated by `.github/workflows/maintainer-gate.yml` against `.github/maintainer/policy.json`:
     - Ordinary PRs merge automatically once required CI is green, base is current with `main`, and an independent distinct-model review posts an exact-head attestation (`digby-maintainer-attestation`).
     - Security-sensitive PRs (`.github/workflows/**`, `.github/maintainer/**`, `.gitleaks.toml`, auth/secrets/crypto/permission/tenancy/credentials paths under `backend/src/`, `backend/prisma/**`, `backend/src/server.ts`, `docker-compose*.yml`, `deploy/**`, `scripts/publish/**`, `scripts/maintainer/**`) additionally require an identity-bound check run from the `digby-maintainer-approver` GitHub App via `.github/workflows/maintainer-approve.yml` (protected environment `maintainer-approval`).
   - Post-merge verification runs in `.github/workflows/maintainer-postmerge.yml`.

2. **Self-Hosted User Forks (e.g. an operator's fork of `canada-quant/digby`)**
   - Self-hosted instances run with `DIGBY_INSTANCE=selfhost` and self-enhance on **their own fork only** (enforced by the isolation boundary in `scripts/selfhost/auto-update.sh`, `scripts/selfhost/sync-upstream.sh`, and `backend/src/modules/crossmodel/platform/instance-targets.ts`).
   - **Prerequisites (`sync-upstream.sh`):**
     - `git >= 2.38` (required for `git merge-tree --write-tree` in `--check`)
     - `python3` on `PATH`
     - `gh` CLI installed and authenticated (`gh auth status`) for `--propose-pr`
     - Optional `gitleaks` (CI pins `8.30.1`) on `PATH` for local secret scanning during `--propose-pr`
   - **Pulling upstream & resolving conflicts:** always pass `DIGBY_INSTANCE=selfhost` when invoking from a host shell (it defaults to `prod` like `auto-update.sh`):
     - `DIGBY_INSTANCE=selfhost scripts/selfhost/sync-upstream.sh --check`
     - `DIGBY_INSTANCE=selfhost scripts/selfhost/sync-upstream.sh --sync [--apply] [--keep-conflicts] [--verify-cmd "<test cmd>"]`
     `--sync --apply` creates a local merge commit on `DIGBY_BRANCH` (it does not auto-push; push to your fork when ready). When conflicts exist (exit `10` with JSON `conflicted_files`), pass `--keep-conflicts` to leave conflict markers in the working tree or resolve them in a branch, verify tests green, and merge into the fork's `main`.
   - **Contributing improvements back upstream:** nominate clean, generalizable, scrub-safe commits (no local hostnames, IPs, credentials, binaries, or operator-specific state) with:
     - `DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE=/path/to/private-forbid.rules scripts/selfhost/sync-upstream.sh --propose-pr --commits "<sha|range>" --branch "<name>" --title "<title>" [--body "<text>"] [--verify-cmd "<cmd>"]`
     Ranges (`a..b`) must contain non-merge commits only (ranges containing merge commits are refused with exit `1`; nominate non-merge commits explicitly). Neither a local nor a remote `--branch` on `origin` may already exist (refuses with exit `1` via `git show-ref` and `git ls-remote --heads origin` rather than overwriting or deleting pre-existing branches). Before pushing, the helper checks configured `origin` fetch and push URLs (`origin != upstream`, including `remote.origin.pushurl`, `url.<base>.(push)insteadOf` with independent kind precedence, and canonical GitHub host aliases such as `ssh.github.com`), preflights `gh auth status`, cherry-picks onto `upstream/main`, runs `--verify-cmd`, runs a fail-closed multi-channel scrub pre-flight (diff lines, file paths, commit author/email/messages, branch, title, body, binary check, partial built-in secret/DB/AWS/CGNAT regex baseline, optional `DIGBY_SCRUB_RULES_FILE` for operator-private hostnames/RFC1918 patterns, and optional `gitleaks` for comprehensive secret scanning), pushes the PR branch to your fork (`origin`), opens a cross-repo PR against `canada-quant/digby`, and restores your original branch/HEAD while cleaning up the local temporary branch (if `gh pr create` fails, remote cleanup only deletes the branch on `origin` when it points at the exact commit pushed by this run).
   - **Exit codes (`sync-upstream.sh`):**
     - `0` — clean / up-to-date / synced / PR opened
     - `1` — usage, missing prerequisite (`python3`, `git >= 2.38`, `gh` auth), or non-conflict runtime/cherry-pick error
     - `3` — isolation or remote boundary refusal (missing `origin`, `origin == upstream`, mismatched `upstream` remote URL, or non-prod targeting prod slug)
     - `10` — merge or cherry-pick conflicts detected (JSON includes `conflicted_files`)
     - `11` — `--verify-cmd` failed or mutated the working tree (reverted cleanly)
     - `12` — scrub pre-flight refused push (secret, binary, private-infra marker, gitleaks hit, or invalid/unsupported `DIGBY_SCRUB_RULES_FILE`)
   - **Environment variables (`sync-upstream.sh`):** `DIGBY_INSTANCE` (`selfhost` to arm isolation), `DIGBY_BRANCH` (default `main`), `DIGBY_UPSTREAM_REMOTE` (default `upstream`), `DIGBY_UPSTREAM_URL` (default `https://github.com/canada-quant/digby.git`), `DIGBY_UPSTREAM_BRANCH` (default `main`), `DIGBY_UPSTREAM_SLUG` (default `canada-quant/digby`), `DIGBY_SCRUB_RULES_FILE` (optional fail-closed TAB-separated `forbid <label> <regex>` file; unsupported directives fail closed), `DIGBY_ALLOW_BINARY_PR` (default `0`).

## Non-Negotiable Rules

- **Never commit secrets, credentials, internal hostnames, or private deployment identifiers.** Pass operator-private hostnames and RFC1918 patterns via `DIGBY_SCRUB_RULES_FILE` when running `--propose-pr`, and run `gitleaks` (plus `scripts/publish/internal-infra-denylist.test.sh` in private repos that supply a denylist) before publishing infra/deploy/docs changes.
- **Never force-push `main` or bypass the maintainer gate.**
- **Fail-first tests:** every bug fix or guard change must include a test that fails before the fix and passes after.
- **Config surface ratchet:** any new environment variable read in `backend/` must be documented in `selfhost.env.example` or `docs/` (`node backend/scripts/config-inventory.mjs --check`).
- **Help docs sync:** changes to allowlisted docs in `docs/` must be mirrored via `cd frontend && npm run sync-help-docs`.
