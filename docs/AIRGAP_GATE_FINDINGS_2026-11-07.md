# Air-gap no-egress gate — diagnostic fold (2026-11-07, todo e1578987)

> **Update 2026-11-19 — GREEN, and now nightly (roadmap SEC-3).** The first
> dispatch on this repository, run **44486726778** (`main` @ `a2649138`,
> bundles 1.0.2 → 1.0.3), concluded **SUCCESS** in 19m45s with every leg
> executed: both bundles built and verified, images loaded with no registry,
> the stack started on the gateway-less network, **L1** egress dead from inside
> the app network, **L2** health through Caddy, **L3** first admin, **L4–L6**
> stub endpoint + lead seat + first chat over SSE, **L7** upgrade to 1.0.3 and
> **L8** rollback to 1.0.2 with no registry contact, **L9** chart air-gap
> structure, and **L10 zero image pulls for the whole run**. The Option A
> (tag-addressed) fix and the Caddyfile staging fix below are what made it
> pass. `airgap-gate.yml` now runs nightly (06:17 UTC) and on demand; the
> unchanged caveats ("What it does not prove" in the workflow header) still
> apply. The fold below is kept as the record of how it got there.

**Status at the time of this fold (2026-11-07): NOT GREEN.** This document folds the diagnosis once,
per the Fleet Supervisor's 19:11Z time-box rule, because the failure is **structural**,
not another implementation defect that another reclamation tweak can fix.

## The headline

Gate run **`42405267592`** on commit **`d85e83ee`** (`airgap-gate.yml`) concluded
**FAILURE at 19:30:52Z**, 15m51s, exit code 3.

**This leg was NOT a runner-disk failure.** It is the first leg caused by a genuine
defect in the *bundle design*: the air-gap bundle cannot satisfy its own contract.

## What actually passed (real progress — further than any prior run)

| step | result |
|---|---|
| Preflight (incl. the new ≥12000 MiB disk assertion) | ✓ |
| Build bundle A (1.0.2) | ✓ 2763 MiB, 2779 MiB archive, 20 services / 18 distinct images |
| Build bundle B (1.0.3) | ✓ |
| Verify both bundles (the customer's first step) | ✓ **`VERDICT: BUNDLE OK (8 checks passed)`** |
| Publish bundle numbers | ✓ |
| Extract bundle A + stage no-egress compose | ✓ |
| Seed `.env` | ✓ |
| Start image-pull event recorder **before** any load | ✓ |
| **L10 — ZERO image pulls for the entire run** | ✓ **PASSED** |

The previous "no space left on device" class is **fixed**: the tarball-on-extract
reclamation in `d85e83ee` held, the pack/verify stages completed, and the job log
survived (unlike run `42403196768`, where the runner's own diag log ENOSPC'd and
destroyed the evidence).

## The defect

`Load images from the bundle (customer script, no registry)` — `load-images.sh`
reported `18 image(s) did not load`, exit 3.

Measured from the run log:

- `docker load` printed only **`Loaded image ID: sha256:…`** lines — **zero**
  `Loaded image: <repo>:<tag>` lines.
- The three IDs shown (`tail -3`) are *exactly* three of the pinned digests:

  | loaded image ID | reported MISSING |
  |---|---|
  | `sha256:1f5038b54f06…` | `tecnativa/docker-socket-proxy@sha256:1f5038b54f06…` |
  | `sha256:78bd35025c7b…` | `caddy@sha256:78bd35025c7b…` |
  | `sha256:3a07decd833c…` | `adminer@sha256:3a07decd833c…` |

- All **18/18** refs then failed `docker image inspect repo@sha256:<digest>`.

**The image content loaded perfectly.** Every byte is present and its content digest
matches the pin. What is missing is the *name*: the images arrive **untagged**, so
no `repo@sha256:…` reference can resolve.

### Mechanism

`build-bundle.sh:158` does:

```bash
docker save -o "$WORK/images/all-images.tar" $(cat "$WORK/uniq-refs.txt")
```

where `uniq-refs.txt` holds **digest refs** (`repo@sha256:<64 hex>`), derived from
`docker image inspect … --format '{{index .RepoDigests 0}}'`.

Saving by a digest ref yields an archive with no repository tag attached, so
`docker load` can only restore a bare image ID. Separately, `RepoDigests` is
daemon-side *registry* metadata — it is not part of the `docker save` archive format
at all, so it cannot survive save→load regardless of how the save is invoked.

Consequence: `compose/docker-compose.airgap.yml` (every `image:` is
`repo@sha256:…` with `pull_policy: never`) can **never** resolve on a machine that
obtained its images from this bundle.

Two claims are separated deliberately:

- **MEASURED this run:** untagged load, 18/18 refs unresolvable, content IDs equal
  the pins. (quote-safe: run `42405267592`, step "Load images from the bundle".)
- **INFERRED, not measured here:** the exact archive `manifest.json` `RepoTags`
  shape. No docker daemon is available on this lane (`command -v docker` → none), so
  the archive could not be inspected directly. The `Loaded image ID:`-only output is
  itself the observable proof that no tag was restored.

## Why this is a design fork, not a bug fix

The bundle's stated security principle — repeated across `build-bundle.sh`,
`render-airgap-compose.mjs`, `render-chart-values.mjs`, `charts/digby/_helpers.tpl`,
`verify-bundle.sh` and the README — is:

> a tag is a mutability hole in an air gap; pin **every** image by `@sha256`.

That principle is **incompatible with `docker load`** on the classic image store,
which is the one loader the design deliberately relies on ("the CUSTOMER has docker
and possibly nothing else"). The design has an internal contradiction that only a
green gate could expose — and this is the first run that ever reached the load stage.

### Remediation options

**Option A — tag-addressed compose + `pull_policy: never` (smallest, standard).**
`docker save` by tag (so `RepoTags` is restored), compose emits `repo:<tag>` +
`pull_policy: never`. Registry is never contacted, so tag mutability is a non-issue
at install time; content integrity stays anchored by the bundle's `manifest.json`
digests + `SHA256SUMS` (already implemented and verified).
Touches: `build-bundle.sh`, `render-airgap-compose.mjs`, `render-chart-values.mjs`,
`charts/digby/templates/_helpers.tpl`, `load-images.sh`, `verify-bundle.sh`, the
A1–A8 test assertions, README, lock format.

**Option B — keep digest pinning, change the transport.**
Ship an OCI layout (`skopeo copy --all`) or a local registry image, imported with a
tool that preserves digests. Preserves the original principle, but adds a customer
dependency beyond docker — which the design explicitly refused.

**Option C — accept a store dependency.** Require a containerd-backed image store
(`docker load` there restores references differently). Not viable as a blanket
requirement for customer hosts.

**Recommendation: Option A**, with digests retained in the manifest/`SHA256SUMS` as
the integrity anchor and the README stating plainly that in-air-gap refs are tags
whose immutability is guaranteed by bundle verification, not by the registry.

## Honest gaps (unchanged, and one new)

- No real customer air-gap hardware; egress is docker `internal: true` (no gateway).
- Kubernetes legs are structural (`helm template`), not a live cluster.
- First coding session still pulls `CODING_RUNNER_IMAGE` — not exercised here.
- **NEW:** the bundle has never been proven to load on ANY host. Every green check
  upstream of the load is real, but the install itself is unproven until the
  remediation lands and this leg goes green.

## Next step (for re-plan, not attempted unattended)

Implement Option A as one change, dispatch one gate run, and only then touch the
verdict. Blast radius spans ~8 files and none of it can be tested on this lane (no
docker), so each iteration costs a full ~16-min gate run — which is why this is
folded rather than attempted inside the remaining red-leg budget.

---

# Option A — implemented (2026-11-07, after the fold was accepted)

The supervisor accepted the fold and reset the ladder (8 firings / 48h, adoption
criterion: an `airgap-gate` run concluding **SUCCESS** on this change set). This
section records what was actually changed, so a later run can tell design from
defect.

## The one-line rule

**The reference a bundle saves, ships and loads is a TAG. The digest is the
integrity anchor, not the address.** Everything below follows from that.

## What changed, file by file

| file | change |
|---|---|
| `scripts/airgap/build-bundle.sh` | lock is **schemaVersion 2**; each entry is `{repository, tag, digest, id, sourceRef}` instead of a `repo@sha256:…` string. Saves by tag (`uniq-refs.txt` now holds tag refs only; a digest ref is refused at step 2). Records two anchors per image: the registry **digest** and the local **content id** (`{{.Id}}`). Bundle now ships `image-refs.txt` + `images.json`. |
| `scripts/airgap/render-airgap-compose.mjs` | validates v2 entries and emits `# digest: repo@sha256:…` + `image: repo:tag` + `pull_policy: never`. **Refuses a v1 string entry by name** — that is the form that produced the untagged load. Refuses `:latest`. |
| `scripts/airgap/render-chart-values.mjs` | same v2 validation; emits `repository` + `tag` + `digest`. |
| `charts/digby/templates/_helpers.tpl` | `digby.image` renders `repo:tag`. The digest is still `required` and still regex-validated, and the tag must not be `latest`. |
| `scripts/airgap/load-images.sh` | verifies **two** things per image: the name resolves (`repo:tag`) **and** the loaded `.Id` equals the recorded content id. The old check inspected `repo@sha256:…`, which is unsatisfiable after a load. |
| `scripts/airgap/verify-bundle.sh` | the invariant **inverts**: a `@sha256` image line in the compose is now a FAILURE (it cannot load), tags are required, `:latest` is refused, and every manifest image must carry repository + tag + digest. |
| `charts/digby/values.yaml` | every image entry gains `tag: ""` (required, like `digest: ""`); the header explains the tag-not-digest decision. |
| `deploy/airgap/images.lock.json` | converted to v2. |
| `backend/scripts/airgap/render-airgap-compose.test.ts` | A1/A2 assert tag-addressed + `pull_policy: never`; **A3 now pins the v1-string refusal** (the exact regression); A3b pins `:latest`; A9 pins that the digest comment survives beside every image. |
| `backend/scripts/airgap/chart-parity.test.ts` | C1/C2/C3/C9 assert `repo:tag` rendering **while still requiring the digest**; the C1 assertion is scoped to the `digby.image` block because other helpers legitimately contain `@`. |
| `airgap-gate.yml` (both copies) | L0 reads `image-refs.txt` and additionally re-checks every image's content id against `images.json`; L8 uses `image-refs.txt`; **L9 asserts the rendered chart is tag-addressed and contains no digest ref** instead of requiring digest-pinned output. |

## The third-party wrinkle (would have been the next red leg)

`adminer`, `tecnativa/docker-socket-proxy` and `ghcr.io/achetronic/parakeet`
publish only `:latest`. A validator that refuses `latest` — correctly, since two
bundles would otherwise be indistinguishable — would have failed the build. The
builder therefore **re-tags them locally** to `airgap-<12 hex of digest>` before
saving. The registry is never contacted at install time, so a local rename is the
entire mechanism, and the resulting ref is both pinned and loadable.

## What is verified here, and what is not

**Verified on this lane (no docker, no helm):** bash `-n` on all six scripts;
`node --check` on all three renderers; both air-gap jest suites (18 tests: 16
passed, 2 skipped — the skips are the `helm`-dependent C3/C4 legs, absent here);
`js-yaml` parse of both workflow files, `values.yaml`, `values.airgap.yaml` and
`docker-compose.airgap.yml`; both committed artifacts regenerated from the v2
lock and byte-identical on re-render (`--check` = no drift).

**NOT verified here:** that the bundle loads on a real docker daemon, and that a
customer install works end to end. The content-id check in `load-images.sh` and
L0's content-id re-check are only meaningful on a host with docker — the gate run
is the first place either will ever execute. **No green claim is made from this
lane.**

---

# Option A gate run 1 — Option A PROVEN, a second defect exposed (2026-11-07)

Gate run **42414085469** (`airgap-gate.yml`, sha `e5c11b51`) concluded FAILURE at
21:20:37Z. Read the legs, not the verdict — this run is the first evidence that
Option A actually works:

| leg | result |
|---|---|
| Verify both bundles (BUNDLE OK) | ✅ |
| **Load images from the bundle (customer script, no registry)** | ✅ **first ever pass** |
| **L10 ZERO image pulls for the entire run** | ✅ **first ever pass** |
| Start the stack on the internal network | ❌ **new, unrelated defect** |

Every previous run died at `docker load` with 18/18 refs missing. That is over:
the archive now loads by TAG and the recorder saw zero registry pulls for the
whole run. **The digest→tag inversion is confirmed by execution, not by argument.**

Note for the record: `ci.yml` on the same sha was GREEN (run 42414089312). The
airgap-gate leg is the only thing that exercises a real install.

## The defect this run exposed (customer-facing, not a gate artefact)

```
error mounting "…/install/compose/deploy/selfhost/Caddyfile" to rootfs at
"/etc/caddy/Caddyfile": not a directory: Are you trying to mount a directory
onto a file (or vice-versa)? Check if the specified host path exists and is the
expected type
```

**Mechanism.** Compose resolves a relative volume source against the **compose
file's own directory**, not the directory `docker compose` is invoked from. The
rendered compose lives at `<bundle>/compose/docker-compose.airgap.yml` and mounts
`./deploy/selfhost/Caddyfile` — so it resolves to
`<bundle>/compose/deploy/selfhost/Caddyfile`. The builder staged that file at
`<bundle>/deploy/selfhost/Caddyfile`, one level too high. The path did not exist,
so docker **created it as an empty directory**, and the mount then failed trying
to bind a directory onto a file.

**Why it reached a gate run at all.** The staging line carried
`2>/dev/null || true`. A missing source file is not a tolerable edge case — it is
a broken bundle — but that `|| true` converted "the bundle is broken" into "the
build succeeded". Build and `verify-bundle.sh` both reported OK; only the
operator's first `up` would have found it. In the repo the same relative path
resolves correctly (the compose sits at the repo root, next to `deploy/`), which
is exactly why no local test could have caught it.

## Fix (same change set)

1. **Stage the file where the compose resolves it**: `compose/deploy/selfhost/Caddyfile`.
2. **Remove the `|| true`** — a missing Caddyfile now fails the build by name.
3. **Build-time class guard**: after staging, parse every service-level
   bind-mount source out of the rendered compose and assert each one the repo
   *ships* exists relative to `compose/`. Sources the repo does not ship are
   operator-provided by design (`./branding` — the compose says "create
   ./branding/ next to this compose file") and are reported as a note, not a
   failure: docker creating those as empty directories is correct behaviour, and
   requiring them would fail a bundle that installs perfectly.
4. **Verify-time class guard** in `verify-bundle.sh`, so the customer's own
   pre-install check refuses such a bundle. With no repo present, the bundle's
   `manifest.json` is the evidence of what *should* have shipped.

Both guards were exercised in both directions on this lane (negative: the real
defect is named; positive: clean once the file is in place). Their value is that
this entire class now fails at build or at verify — never at the customer's
first `up`.

**Still not claimed:** the stack has never started, so L0–L9 and the verdict have
never run. No green claim is made from this lane. The next gate run is the first
that can prove an install.