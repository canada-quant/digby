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
   - **Pulling upstream & resolving conflicts:** run `scripts/selfhost/sync-upstream.sh --check` or `--sync --apply --verify-cmd "<test cmd>"`. When conflicts exist (exit 10 with JSON `conflicted_files`), resolve them in a branch, verify tests green, and merge into the fork's `main`.
   - **Contributing improvements back upstream:** nominate clean, generalizable, scrub-safe commits (no local hostnames, IPs, credentials, or operator-specific state) with `scripts/selfhost/sync-upstream.sh --propose-pr --commits "<sha>" --branch "<name>" --title "<title>"`, which cherry-picks onto `upstream/main` and opens a cross-repo PR against `canada-quant/digby`.

## Non-Negotiable Rules

- **Never commit secrets, credentials, internal hostnames, or private deployment identifiers.** Run `bash scripts/publish/internal-infra-denylist.test.sh` and `gitleaks` when touching infra/deploy/docs.
- **Never force-push `main` or bypass the maintainer gate.**
- **Fail-first tests:** every bug fix or guard change must include a test that fails before the fix and passes after.
- **Config surface ratchet:** any new environment variable read in `backend/` must be documented in `selfhost.env.example` or `docs/` (`node backend/scripts/config-inventory.mjs --check`).
- **Help docs sync:** changes to allowlisted docs in `docs/` must be mirrored via `cd frontend && npm run sync-help-docs`.
