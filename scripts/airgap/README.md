# Digby — air-gapped (offline) installation

This bundle installs Digby on a host with **no internet access**. Nothing in it
contacts a registry, a CDN or an update server at install time. If any step below
appears to need the network, that is a defect in the bundle — report it rather
than working around it.

## What is in the box

| path | what it is |
|---|---|
| `images/all-images.tar` | **every** image the stack runs, in one archive |
| `image-refs.txt` | the exact `repo:tag` refs the load restores |
| `images.json` | per image: repository, tag, digest, and recorded content id |
| `compose/docker-compose.airgap.yml` | tag-addressed compose, `pull_policy: never` |
| `compose/values.airgap.yaml` | Helm values carrying the same tag + digest |
| `chart/digby-<version>.tgz` | the Helm chart, for Kubernetes installs |
| `compose/deploy/selfhost/Caddyfile` | the routing the stack needs (Edge tunnel included) — **beside the compose file**, which is where `./deploy/selfhost/Caddyfile` resolves from |
| `selfhost.env.example` | operator starting point |
| `manifest.json` | version, every digest, a sha256 of every file |
| `SHA256SUMS` | verify the transfer with `sha256sum -c` |
| `install-offline.sh` | the install driver |
| `load-images.sh` | load the archive into docker (idempotent) |
| `verify-bundle.sh` | refuse a corrupt or non-air-gap bundle, before install |
| `upgrade.sh` / `rollback.sh` | move between bundles with no network |

## Install (docker compose, single host)

```bash
tar -xzf digby-airgap-<version>-linux-amd64.tar.gz
cd digby-airgap-<version>-linux-amd64
sudo ./install-offline.sh
```

`install-offline.sh` verifies the bundle, loads the images, seeds `.env`
(generating the JWT secrets **on this host** — a bundle never carries one),
starts the stack and waits for health through Caddy.

## Install (Kubernetes)

```bash
# images must be present on each node first
./load-images.sh .
# the app's env (JWT secrets etc.) — the pods refuse to start without it
kubectl create namespace digby
kubectl -n digby create secret generic digby-env --from-env-file=.env
helm install digby ./chart/digby-<version>.tgz -n digby \
  -f ./compose/values.airgap.yaml \
  --set backend.existingEnvSecret=digby-env \
  --set airgap.enabled=true
```

The chart renders nothing unless every image has a digest: `helm template` fails
by design on a tag-only ref, because a tag cannot be resolved on your network.

`airgap.enabled=true` (chart 1.5.0) sets `DIGBY_AIRGAP=1` on the backend and the
worker, as `install-offline.sh` does in `.env` for compose: connector templates
that need internet egress are hidden and refused (docs/CONNECTORS.md). A `.env`
seeded by `install-offline.sh` already carries `DIGBY_AIRGAP=1`, so a Secret made
from it works without the flag too.

Schema migrations run as a `post-install` / `pre-upgrade` hook Job, so
`helm install` returns once they have applied. Since chart 1.1.0 the chart is
installed on a real (kind) cluster in CI (`.github/workflows/helm-kind.yml`).
`charts/digby/ci/kind-values.yaml` is a working, if throwaway, example of a full
values file. The chart also takes `observability:` values (docs/OBSERVABILITY.md),
`ldap:` values (docs/LDAP.md) and `skillRegistry:` values (docs/SELF_HOST.md,
"Skill registry").

**Coding container mode is OFF by default on Kubernetes.** It needs a Docker API;
the chart only offers it via the host socket (`coding.containerMode: hostSocket`),
which is appropriate for a single-tenant node and wrong for a shared cluster.

## Upgrade

```bash
./upgrade.sh /path/to/digby-airgap-<newer>-linux-amd64
```

Upgrading loads the new images **alongside** the old ones and switches the
compose file. No registry is contacted. The old digests stay in the local daemon,
which is what makes rollback free.

## Rollback — read this before you need it

```bash
./rollback.sh /path/to/digby-airgap-<older>-linux-amd64
```

Rollback restores the **application**, not the **schema**.

Prisma migrations are forward-only; there are no down migrations. A rollback
across a migration the older code cannot read will break the application, and no
amount of re-running the script fixes it. The only data-level restore is a
`pg_dump` taken **before** the upgrade:

```bash
docker compose --env-file .env -f compose/docker-compose.airgap.yml exec -T postgres \
  pg_dump -U digby -d digby -Fc > digby-pre-upgrade-$(date -u +%Y%m%dT%H%M%SZ).dump
```

Restoring that dump **loses every write made after it was taken**. Plan upgrades
accordingly: expand/contract the schema so the old and new code overlap.

## Known gaps — stated plainly

1. **`CODING_RUNNER_IMAGE` is not self-contained.** The coding runner image
   (`node:20` by default) is pulled at **runtime by the first coding session**,
   not at install — see `backend/src/modules/crossmodel/coding/container.service.ts`.
   An install can look perfectly healthy and then reach Docker Hub the first time
   somebody starts a coding session. Either set `CODING_RUNNER_IMAGE` in `.env`
   to a ref you have loaded, or disable coding container mode. This is a known
   gap, not a design choice.
2. **Single-architecture.** The archive is `linux/<arch>` for the arch you
   downloaded. A mixed-arch cluster needs one bundle per architecture. Multi-arch
   (an OCI layout via `skopeo copy --all`) is the planned v2 path.
3. **No image signing or SBOM.** Integrity is proven by sha256 checksums in
   `manifest.json` + `SHA256SUMS`, which prove the transfer is intact and
   unchanged — not who built it. Do not treat this as supply-chain attestation.
4. **No automatic TLS.** Caddy in the bundle serves plain HTTP on its port;
   automatic ACME needs egress and would hang every request on your network.
   Terminate TLS at your own ingress/CA in front of it.
5. **`adminer`, `stt` and the Edge relay** ship in the image archive but are not
   deployed by the Helm chart (they are compose-only). The chart's
   `upgrade`/`rollback` therefore covers the application set the chart deploys.

## Verifying a transfer

```bash
sha256sum -c SHA256SUMS          # every file intact
./verify-bundle.sh .             # bundle shape + digests + no-pull compose
```

Both must pass. `verify-bundle.sh` is what `install-offline.sh` runs first, so a
truncated transfer is refused before docker is touched.