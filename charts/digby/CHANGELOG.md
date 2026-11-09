# Changelog — Digby Helm chart

Semver. **Every change to a template or `values.yaml` must bump `version` in
`Chart.yaml` and add a row here.** `backend/scripts/airgap/chart-parity.test.ts`
pins this: the top entry must name the version in `Chart.yaml`, so a template
edit that forgets the bump fails the suite rather than shipping silently.

## v1.0.3

First release of the air-gap-capable chart (Enterprise Phase 3, todo `e1578987`).

- Added: `charts/digby` — ONE chart for both the Enterprise air-gapped lineage and
  any public self-host Kubernetes use. No fork; Enterprise differences are values.
- Added: digest-only image references. `templates/_helpers.tpl` `digby.image`
  FAILS the render on an empty, tag-only or non-sha256 reference, so an install
  that would need a registry cannot be templated at all.
- Added: `imagePullPolicy: Never` default.
- Added: default-deny-egress `NetworkPolicy` (DNS + same-namespace only, no
  ipBlock) — the Kubernetes twin of the CI gate's `--internal` network.
- Added: pre-install/pre-upgrade migrate Job with a `pg_isready` initContainer
  loop and `backoffLimit: 0`. Postgres deliberately stays a normal resource:
  hooking a stateful workload is how volumes get deleted.
- Added: pre-upgrade `pg_dump` hook (weight -20, before migrate) writing to a
  PVC. This is the only rollback that restores data; the README states plainly
  that restoring it loses writes made after the dump.
- Added: `helm.sh/resource-policy: keep` on every data volume.
- Added: Caddy in-chart as the default front door, with the selfhost path
  families that a stock Ingress cannot express. `ingress.enabled` ships with a
  manifest-level caveat that enabling it disables Edge tunnelling.
- Added: `coding.containerMode` (default `disabled`) — container mode needs a
  Docker API, appropriate only on a single-tenant node.
- Known gap, documented not hidden: `CODING_RUNNER_IMAGE` (default `node:20`) is
  pulled at RUNTIME by the first coding session, not at install.