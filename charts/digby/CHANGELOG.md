# Changelog — Digby Helm chart

Semver. **Every change to a template or `values.yaml` must bump `version` in
`Chart.yaml` and add a row here.** `backend/scripts/airgap/chart-parity.test.ts`
pins this: the top entry must name the version in `Chart.yaml`, so a template
edit that forgets the bump fails the suite rather than shipping silently.

## v1.6.0

- Changed: consolidated the six per-connector MCP Deployments (`google-mcp`,
  `github-mcp`, `x-mcp`, `slack-mcp`, `asana-mcp`, `discord-mcp`) into ONE
  `mcp-connectors` Deployment and Service (`images.mcpConnectors`,
  `ghcr.io/canada-quant/digby-mcp-connectors`), enabled whenever any
  `mcp.connectors.*` flag is true (docs/MCP_GATEWAY.md).
- Fixed: the consolidated Service targets port 8000 (the port the container
  actually listens on, replacing the mismatched 8811–8816 ports) and wires
  `<NAME>_MCP_URL=http://<fullname>-mcp-connectors:8000/<name>/mcp` into both
  `backend` and `worker` for every enabled connector.

## v1.5.2

- Fixed: MCP connector pods now carry `NODE_ENV=production` and
  `DIGBY_INSTANCE=selfhost` (the `digby.appEnv` helper the app pods already
  use). Without them the X connector treated the pod as the hosted production
  instance and, with no `BRIGHTDATA_MCP_URL` set, defaulted to Digby's hosted
  gateway. It now fails fast with setup guidance instead.

## v1.5.1

- Changed: `appVersion` → `1.1.0`, the Digby self-host release this chart is
  cut with. Metadata only: the chart's image references stay digest-only and
  come from your values (or the air-gap lock), so no rendered workload changes.

## v1.5.0

- Added: `airgap.enabled` → `DIGBY_AIRGAP=1` (AGT-7, docs/CONNECTORS.md):
  connector templates that call a vendor's cloud or download a package when
  they start are hidden and refused, and work sync and phone features are off.
  The default-deny egress policy already keeps the pods off the internet, so an
  install that does not open egress should turn it on.
- Added: `skillRegistry` values for the signed skill registry (ENG-20,
  docs/SELF_HOST.md "Skill registry"): `signingKeyRef` names a Secret key
  holding the ed25519 signing key (never a plain value; a `signingKey` value
  fails the render). It is mounted read-only at
  `/etc/digby/skill-registry/signing-key.pem`, and
  `DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE` points at it, so the key never sits in
  the release record or the pod spec. `trustedKeys` (other publishers' public
  keys, a string or a list) → `DIGBY_SKILL_REGISTRY_TRUSTED_KEYS`; anything but
  a string or a list fails the render.
- Rendered on backend and worker, as in compose, and only when set. Nothing
  changes for an install that sets none of them. Pinned by
  `chart-parity.test.ts` (C24, C25).

## v1.4.0

- Added: `telephony` values for phone calls and texts (SUP-7,
  docs/TELEPHONY.md): `provider` → `TELEPHONY_PROVIDER` (twilio | telnyx;
  anything else fails the render), `publicUrl` → `TELEPHONY_PUBLIC_URL`,
  `transcriptRetentionDays` → `TELEPHONY_TRANSCRIPT_RETENTION_DAYS` (empty = 90,
  `0` keeps, anything but a whole number fails the render),
  `twilio.accountSid` → `TWILIO_ACCOUNT_SID`, `twilio.authTokenRef` →
  `TWILIO_AUTH_TOKEN` and `telnyx.apiKeyRef` → `TELNYX_API_KEY` from Secret keys
  (never plain values), and `telnyx.publicKey` / `connectionId` /
  `messagingProfileId` → `TELNYX_PUBLIC_KEY` / `TELNYX_CONNECTION_ID` /
  `TELNYX_MESSAGING_PROFILE_ID`.
- Rendered on backend and worker, as in compose, and only when set. Nothing
  changes for an install that sets none of them (telephony stays off). Pinned by
  `chart-parity.test.ts` (C23).

## v1.3.0

- Added: `teams.bot` values for agents in Microsoft Teams channels (SUP-3):
  `appId` → `TEAMS_BOT_APP_ID`, `tenantId` → `TEAMS_BOT_TENANT_ID`, and
  `appSecretRef` → `TEAMS_BOT_APP_SECRET` from a Secret key (never a plain value).
- Added: `meetings` values for agents in meetings (SUP-4): `disabled` →
  `MEETINGS_DISABLED=1`, `audioFallbackEnabled` →
  `MEETINGS_AUDIO_FALLBACK_ENABLED=1`, and `transcriptRetentionDays` →
  `MEETINGS_TRANSCRIPT_RETENTION_DAYS` (empty = the default, 90; `0` keeps
  transcripts; anything but a whole number fails the render).
- Both render on backend and worker, as in compose, and only when set, like
  the observability block, so the same keys can stay in the env Secret instead.
  Nothing changes for an install that sets none of them. Pinned by
  `chart-parity.test.ts` (C21, C22).

## v1.2.0

- Added: a `training-data` claim (`persistence.trainingData`, default 5Gi) mounted
  at `/app/training-data` on backend and worker, with `TRAINING_DATA_DIR`
  pointing at it. ENG-17's training-data exports and its rolling capture land
  there, the same layout as compose's `digby_training_data` volume; nothing is
  written unless an admin turns training data on. Pinned by
  `chart-parity.test.ts` (C20).

## v1.1.0

The chart's first run on a live cluster (roadmap SEC-7). Until now it had only
ever been templated. `.github/workflows/helm-kind.yml` now installs it on a kind
cluster with images built from the checkout, on chart and image PRs and nightly.
Preparing that run found the bugs below. Each one is pinned by
`backend/scripts/airgap/chart-parity.test.ts` (C10–C19).

- Fixed: the migrate Job was a `pre-install` hook. Helm creates no regular
  resource until pre-install hooks finish, so the Job waited for a postgres, a
  ServiceAccount and a Secret that could not exist yet. Every first install
  deadlocked. It is now `post-install,pre-upgrade`, and it sets
  `CHECKPOINT_DISABLE=1` so the Prisma CLI never dials out.
- Fixed: backend, relay and worker used `command:`, which replaces the image
  ENTRYPOINT in Kubernetes. That skipped `entrypoint.sh` (volume ownership repair
  and the drop from root to `nodejs`), and the backend's `dist/index.js` does not
  exist. They now use `args:` with `dist/server.js`, `dist/relay.js` and
  `dist/worker.js`, the same as compose.
- Fixed: `DATABASE_URL` had no `sslmode=disable`. `config/database.ts` turns TLS
  on without it and the in-chart postgres has none, so the backend could never
  connect. The URL also took the password from `values.postgres.password` even
  when `postgres.existingSecret` was set. It now reads the password from the
  Secret (`$(DIGBY_DB_PASSWORD)` expansion), and a non-URL-safe
  `postgres.password` fails the render.
- Fixed: the frontend listened only on the pod IP. Next binds to `$HOSTNAME`,
  which Kubernetes sets to the pod name. It now sets `HOSTNAME=0.0.0.0`, the same
  as compose.
- Fixed: app pods had no `NODE_ENV=production` or `DIGBY_INSTANCE=selfhost`, so
  the backend treated itself as the production Digby instance.
- Fixed: the ServiceAccount was rendered inside the `networkPolicy.enabled`
  guard and ignored `serviceAccount.create`. It is in its own template now, with
  `automountServiceAccountToken: false`.
- Fixed: claims that nothing mounts (`browser-contexts` without the browser
  service, `caddy-data` without Caddy, `backups` until an upgrade) stayed Pending
  on `WaitForFirstConsumer` storage classes, the default on kind, EKS, GKE and
  AKS, so `helm install --wait` never finished. Those claims now render only with
  their workload. Postgres mounts `backups` read-only, and the dump Job runs on
  postgres's node. **Upgrading from 1.0.x restarts postgres once**, because its
  pod template gains that mount.
- Fixed: feedback images were written to the container layer. The volume was
  mounted at `/app/uploads/feedback` while the code writes to
  `$FEEDBACK_IMAGES_ROOT`. It is now `/app/feedback-images` on backend and worker,
  the same as compose.
- Fixed: enabling `browserService` crashed the render on a missing
  `images.browserService` entry. It now has a default entry.
- Added: `observability:` values for the SEC-6 exporters (`otlp.endpoint`,
  `otlp.headersSecretRef`, `langfuse.host`, `langfuse.secretRef`,
  `langfuse.captureContent`), mapped to `OTEL_EXPORTER_OTLP_ENDPOINT`,
  `OTEL_EXPORTER_OTLP_HEADERS`, `LANGFUSE_HOST`, `LANGFUSE_PUBLIC_KEY`,
  `LANGFUSE_SECRET_KEY` and `LANGFUSE_CAPTURE_CONTENT`. Each one renders only
  when set, so the same keys in the env Secret are never overridden.
- Added: `observability.collectors`, an egress allowance to an in-cluster
  collector selected by labels. Nothing renders while it is empty, an entry
  without a podSelector fails the render, and there is still no ipBlock.
- Added: `ldap:` values for LDAP / Active Directory sign-in (`docs/LDAP.md`). The
  CA bundle is mounted from a Secret, and the bind password comes from a Secret.
- Added: `backend.envSecret.create` renders the env Secret from values. This is
  for CI and labs only, because Helm stores values in the release record.
- Added: `charts/digby/ci/kind-values.yaml` (fake secrets only) and a
  `.helmignore` that keeps `ci/` out of the packaged chart.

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