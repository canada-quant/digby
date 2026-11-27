#!/usr/bin/env bash
# build-bundle.sh — build the AIR-GAPPED enterprise bundle (Enterprise Phase 3,
# todo e1578987).
#
# WHAT IT PRODUCES
#   digby-airgap-<version>-linux-<arch>.tar.gz containing
#
#     images/all-images.tar        ONE `docker save` of EVERY ref the stack runs
#     image-refs.txt               the repo:tag refs the load restores
#     images.json                  per service: repository, tag, digest, content id
#     docker-compose.airgap.yml    tag-addressed, pull_policy: never
#     values.airgap.yaml           chart values carrying the same tag + digest
#     charts/digby-<version>.tgz   the packaged chart
#     compose/deploy/selfhost/Caddyfile
#                                  the routing the stack actually needs. It sits
#                                  INSIDE compose/ because a bind-mount source is
#                                  resolved against the compose file's directory.
#     selfhost.env.example         the operator's starting point
#     manifest.json                version + every digest + file checksums
#     SHA256SUMS                   so a transfer can be verified with sha256sum
#     install-offline.sh / load-images.sh / verify-bundle.sh / upgrade.sh
#                                  rollback.sh / README.md
#
# WHY ONE `docker save` AND NOT ONE PER IMAGE
#   Eleven of the images derive from node:alpine and share most of their layers.
#   `docker save` with MANY image arguments writes each content-addressed layer
#   exactly once, so the archive is a few GB rather than the ~22 GB a loop of
#   single-image saves would produce. The script verifies the saving and fails if
#   the archive looks like the naive sum.
#
# WHY docker save AND NOT skopeo/oci-archive
#   The CUSTOMER has docker and possibly nothing else. `docker load` is the one
#   loader we can rely on. skopeo/OCI is the v2 path for multi-arch; it is a
#   documented gap here, not an oversight (see deploy/airgap/README.md).
#
# WHY THE BUILDER RUNS IN CI AND NOT ON A LAPTOP
#   It needs registry access to resolve digests and docker to save the images.
#   A developer box with stale local images would bake THOSE into a bundle. In CI
#   the images are pulled fresh from the registry at the release tag, so the
#   bundle is a function of the release, not of the machine.
#
# USAGE
#   scripts/airgap/build-bundle.sh --version 1.0.3 [--out <dir>] [--arch amd64]
#
# EXIT CODES
#   0  bundle written and verified
#   1  usage / environment
#   2  a required image could not be resolved to a digest
#   3  the built archive failed its own verification
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
VERSION=
OUT=$ROOT/tmp/airgap-bundle
ARCH=${ARCH:-amd64}
REGISTRY=${DIGBY_IMAGE_REGISTRY:-ghcr.io/canada-quant/digby}
# Oldest tag that exists on the consolidated mcp-connectors package — the
# pre-consolidation fallback below resolves to it. Bump alongside the pair when
# a release makes a true per-version tag available again.
MCP_CONNECTORS_FALLBACK=1.1.0
TAG=

die() { echo "build-bundle.sh: $1" >&2; exit "${2:-1}"; }
say() { echo "  $*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION=${2:?--version needs a value}; shift 2 ;;
    --out)     OUT=${2:?--out needs a value}; shift 2 ;;
    --arch)    ARCH=${2:?--arch needs a value}; shift 2 ;;
    --tag)     TAG=${2:?--tag needs a value}; shift 2 ;;
    -h|--help) sed -n '1,45p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ -n "$VERSION" ] || die "--version is required (e.g. --version 1.0.3)"
TAG=${TAG:-$VERSION}
command -v docker >/dev/null 2>&1 || die "docker is required to build a bundle"
command -v node   >/dev/null 2>&1 || die "node is required (the lock/compose renderers)"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"

# ── 1. pull the release tags ────────────────────────────────────────────────
# ORDER IS DELIBERATE (defect, run 42398533428): digests are read AFTER the pull,
# from the daemon's own RepoDigests — never from a registry manifest call.
#
# Two reasons that ordering is load-bearing:
#   * `docker manifest inspect` reports the INDEX (multi-arch) digest. Pinning an
#     index digest would produce a compose the customer's `docker load` can never
#     satisfy: after a load the image is known by its PLATFORM digest, so
#     `pull_policy: never` would fail with "image not found locally" on a
#     perfectly good bundle.
#   * The first version of this script parsed `.manifest.digest`, which does not
#     exist on a manifest LIST — every lookup returned empty and the gate died on
#     its very first leg. Reading RepoDigests removes the parse entirely.
say "pulling the $VERSION release images…"

WORK=$OUT/.work
rm -rf "$WORK"
mkdir -p "$WORK"

# Built images: name -> tag suffix. backend also needs the -build stage for the
# migrate service (the production stage ships no prisma CLI).
DIGBY_IMAGES="backend backend-build frontend mcp-connectors digby-mcp mcp-gateway browser-service"
# Infrastructure (postgres, redis, stt, docker-socket-proxy, caddy). Digby builds
# these itself now (docker/images/*, published as $REGISTRY-<name>). Releases cut
# before that shipped only the upstream images, so a bundle for such a version
# falls back to them — the gate builds bundles for the two latest PUBLISHED
# releases, and both must keep working through the transition.
LEGACY_INFRA="postgres=pgvector/pgvector:pg16 redis=redis:7-alpine stt=ghcr.io/achetronic/parakeet:latest docker-socket-proxy=tecnativa/docker-socket-proxy:latest caddy=caddy:2-alpine"

# service-ish key -> pullable tag ref. KEYS ARE COMPOSE SERVICE NAMES, because
# that is what the digest lock and the renderers index by. backend/relay/worker
# share one image and migrate uses the -build stage, so they are separate keys
# pointing at two distinct refs.
: > "$WORK/pull.txt"
echo "backend $REGISTRY-backend:$TAG" >> "$WORK/pull.txt"
echo "relay $REGISTRY-backend:$TAG" >> "$WORK/pull.txt"
echo "worker $REGISTRY-backend:$TAG" >> "$WORK/pull.txt"
echo "migrate $REGISTRY-backend:$TAG-build" >> "$WORK/pull.txt"
echo "frontend $REGISTRY-frontend:$TAG" >> "$WORK/pull.txt"
# mcp-connectors: the consolidated image first shipped with v1.1.0 (2026-11-24).
# Releases cut before the 2026-11-25 connector consolidation shipped SIX separate
# connector images — digby-{google,github,x,slack,asana,discord}-mcp — which the
# consolidation DELETED from the registry: they cannot be pulled at any tag, and
# the consolidated package has no tag below MCP_CONNECTORS_FALLBACK. A bundle for
# a pre-consolidation version therefore falls back to the consolidated image at
# that tag, the same per-service fallback the infrastructure images use above.
# The lock (images.json) records the TRUE tag and digest, so the bundle never
# claims a $TAG connectors image that does not exist; for such pairs the
# connectors service is simply a no-op across the upgrade/rollback legs.
if docker manifest inspect "$REGISTRY-mcp-connectors:$TAG" >/dev/null 2>&1; then
  echo "mcp-connectors $REGISTRY-mcp-connectors:$TAG" >> "$WORK/pull.txt"
else
  say "  mcp-connectors: $VERSION predates the consolidated image — falling back to $MCP_CONNECTORS_FALLBACK (the six separate connector packages this release shipped were deleted by the consolidation)"
  echo "mcp-connectors $REGISTRY-mcp-connectors:$MCP_CONNECTORS_FALLBACK" >> "$WORK/pull.txt"
fi
echo "digby-mcp $REGISTRY-digby-mcp:$TAG" >> "$WORK/pull.txt"
echo "brightdata-mcp $REGISTRY-mcp-gateway:$TAG" >> "$WORK/pull.txt"
echo "browser-service $REGISTRY-browser-service:$TAG" >> "$WORK/pull.txt"

# Infrastructure, keyed by the compose service that runs it: the Digby-built
# image when this release published one, else the upstream image that release
# shipped with. (adminer is no longer part of the stack.)
for pair in $LEGACY_INFRA; do
  svc=${pair%%=*}; legacy=${pair#*=}
  if docker manifest inspect "$REGISTRY-$svc:$TAG" >/dev/null 2>&1; then
    echo "$svc $REGISTRY-$svc:$TAG" >> "$WORK/pull.txt"
  else
    say "  $svc: $VERSION has no $REGISTRY-$svc image — using the upstream image that release shipped ($legacy)"
    echo "$svc $legacy" >> "$WORK/pull.txt"
  fi
done

while read -r key ref; do
  say "  pulling $ref"
  docker pull --quiet "$ref" >/dev/null || die "pull failed: $ref (is $VERSION published?)" 2
done < "$WORK/pull.txt"

# ── 2. resolve each image's TAG, DIGEST and local content ID ────────────────
# OPTION A (fold docs/AIRGAP_GATE_FINDINGS_2026-11-07.md, gate run 42405267592).
#
# The bundle used to save by DIGEST ref (repo@sha256:…) and the compose pinned
# the same digest refs. That cannot work — MEASURED, not inferred: `docker save`
# by a digest ref writes an archive with NO RepoTags, so `docker load` restores a
# bare image ID (`Loaded image ID: sha256:…`) and every `repo@sha256:…` reference
# then fails to resolve (`18 image(s) did not load`). `RepoDigests` is daemon-side
# REGISTRY metadata; it is not part of the save format at all, so it cannot
# survive save→load however the save is invoked.
#
# So the runnable reference is the TAG, which docker save/load DOES preserve.
# The registry is never contacted at install time (`pull_policy: never`), which
# makes install-time tag mutability moot. Integrity is anchored by the DIGEST
# recorded here AND — the part that actually survives a load — the image's
# local content ID, which load-images.sh re-checks on the customer's host.
#
# Reading the digest still happens here, AFTER the pull, from the daemon's own
# RepoDigests (never a registry manifest call) for the historical reasons kept
# below — they are still true and still load-bearing for the recorded digest.
say "resolving tags, digests and content IDs from the daemon…"
: > "$WORK/uniq-refs.txt"
: > "$WORK/lock.json"
node -e '
const fs=require("fs"),cp=require("child_process");
const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean);
const images={}, uniq=[];
const inspect=(ref,fmt)=>cp.execFileSync("docker",["image","inspect",ref,"--format",fmt],{encoding:"utf8"}).trim();
for(const row of rows){
  const [key,ref]=row.split(" ");
  // <repository>:<tag>. Reject a digest ref here: this list is what we SAVE, and
  // saving a digest ref is precisely the defect that broke the load leg.
  const m=ref.match(/^(.+):([^:\/]+)$/);
  if(!m){
    console.error(`build-bundle: ${ref} is not a <repository>:<tag> ref — cannot be saved with a usable tag`);
    process.exit(2);
  }
  const [,repository,tag]=m;
  const dg=inspect(ref,"{{index .RepoDigests 0}}");
  if(!/^[a-z0-9][a-z0-9._\/-]*@sha256:[0-9a-f]{64}$/.test(dg)){
    console.error(`build-bundle: ${ref} has no usable RepoDigest (${dg||"empty"}) — cannot record its integrity anchor`);
    process.exit(2);
  }
  // .Id is the image CONFIG digest — a LOCAL content address that docker save
  // and docker load both preserve. It is the anchor that can actually be
  // re-verified on the customer host, unlike RepoDigests.
  const id=inspect(ref,"{{.Id}}");
  if(!/^sha256:[0-9a-f]{64}$/.test(id)){
    console.error(`build-bundle: ${ref} has no usable local image ID (${id||"empty"})`);
    process.exit(2);
  }
  const digest=dg.split("@")[1];
  // PIN THE TAG. The upstream images older releases depend on publish only
  // `:latest` (tecnativa/docker-socket-proxy, parakeet). Shipping a bundle whose
  // refs say "latest" would be both unpinnable and indistinguishable between two
  // bundles, so those are RE-TAGGED locally to a digest-derived stable tag. The
  // registry is never contacted at install time, so this local rename is the
  // whole of what makes the reference stable — and it stays loadable, which a
  // bare digest ref never was.
  const saveTag = tag === "latest" ? `airgap-${digest.slice(7,19)}` : tag;
  if(saveTag !== tag){
    cp.execFileSync("docker",["tag",ref,`${repository}:${saveTag}`]);
    console.log(`  re-tagged ${ref} -> ${repository}:${saveTag} (latest is not shippable)`);
  }
  const saveRef=`${repository}:${saveTag}`;
  images[key]={repository,tag:saveTag,digest,id,sourceRef:ref};
  if(!uniq.includes(saveRef)) uniq.push(saveRef);
  console.log(`  ${key} -> ${saveRef} (${digest.slice(0,19)}…)`);
}
const lock={schemaVersion:2,bundleVersion:process.argv[3],resolvedAt:new Date().toISOString(),images};
fs.writeFileSync(process.argv[2], JSON.stringify(lock,null,2));
fs.writeFileSync(process.argv[4], uniq.join("\n")+"\n");
' "$WORK/pull.txt" "$WORK/lock.json" "$VERSION" "$WORK/uniq-refs.txt" || die "tag/digest resolution failed" 2
say "  $(node -e 'console.log(Object.keys(require(process.argv[1]).images).length)' "$WORK/lock.json") services resolved, $(wc -l < "$WORK/uniq-refs.txt") distinct images"

# ── 3. one save, whole set (shared layers written once) ─────────────────────
say "saving one archive (shared layers are deduplicated by docker save)…"
mkdir -p "$WORK/images"
# SAVE BY TAG, NEVER BY DIGEST REF (Option A — fold doc, gate run 42405267592).
# `docker save repo@sha256:…` writes an archive with no RepoTags, so the load
# restores a bare image ID and nothing can reference it. `docker save repo:tag`
# is what restores a usable name. uniq-refs.txt therefore holds TAG refs only —
# step 2 refuses anything else.
# shellcheck disable=SC2046
docker save -o "$WORK/images/all-images.tar" $(cat "$WORK/uniq-refs.txt")
RAW=$(stat -c %s "$WORK/images/all-images.tar")
say "  archive: $(( RAW / 1024 / 1024 )) MiB"

# Guard against the naive-sum regression: if the archive is close to the sum of
# the individual image sizes, layer dedup stopped working and the bundle is
# unusable on a transfer stick.
SUM=0
while read -r ref; do
  SZ=$(docker image inspect "$ref" --format '{{.Size}}' 2>/dev/null || echo 0)
  SUM=$(( SUM + SZ ))
done < "$WORK/uniq-refs.txt"
if [ "$SUM" -gt 0 ]; then
  RATIO=$(node -e "console.log(($RAW/$SUM).toFixed(2))")
  say "  naive-sum would be $(( SUM / 1024 / 1024 )) MiB (ratio $RATIO)"
  node -e "process.exit(Number('$RATIO') < 0.95 ? 0 : 1)" \
    || die "archive is not smaller than the naive sum (ratio $RATIO) — layer dedup regressed" 3
fi

# ── 4. assemble the tree ────────────────────────────────────────────────────
STAGE=$WORK/stage
# compose/deploy/selfhost — NOT deploy/selfhost (defect, gate run 42414085469).
# A compose bind-mount source is resolved relative to the COMPOSE FILE's own
# directory, not the directory you invoke `docker compose` from. The rendered
# compose lives at <bundle>/compose/docker-compose.airgap.yml and mounts
# ./deploy/selfhost/Caddyfile, so the file must be staged at
# <bundle>/compose/deploy/selfhost/Caddyfile. Staged one level up instead, the
# path did not exist; docker then CREATED it as a directory and the next run
# died mounting a directory onto a file:
#   error mounting ".../install/compose/deploy/selfhost/Caddyfile" ... not a
#   directory: Are you trying to mount a directory onto a file (or vice-versa)?
# This is a CUSTOMER-FACING break: the bundle built and verified fine and only
# died at the operator's first `up`. The relationship the repo has (compose at
# root <-> ./deploy/selfhost beside it) must be mirrored inside compose/.
mkdir -p "$STAGE"/{images,chart,scripts/airgap} "$STAGE/compose/deploy/selfhost"
mv "$WORK/images/all-images.tar" "$STAGE/images/"
cp "$WORK/uniq-refs.txt" "$STAGE/image-refs.txt"
# The machine-readable lock ships too: it carries, per image, the TAG (what the
# load restores), the DIGEST (the release-recorded anchor) and the local CONTENT
# ID (the only anchor that survives save→load and can be re-verified on the
# customer's host). load-images.sh checks names AND content ids against it.
cp "$WORK/lock.json" "$STAGE/images.json"

# The lock was already written in step 2 (service -> digest-pinned ref), keyed by
# the SAME compose service names the renderers index by, so the compose, the
# chart values and this bundle cannot disagree.
#
# --print IS MANDATORY HERE (defect, run 42400285905). Without it the renderer
# WRITES docker-compose.airgap.yml in the repo and prints a one-line SUMMARY to
# stdout — so redirecting stdout into the bundle produced a compose file
# containing "wrote docker-compose.airgap.yml (20 images…)" instead of YAML. The
# bundle then verified as "pull_policy coverage: 0 of 0 images" and was correctly
# REJECTED by its own verifier. Always --print when capturing stdout.
node "$ROOT/scripts/airgap/render-airgap-compose.mjs" --print --lock "$WORK/lock.json" > "$STAGE/compose/docker-compose.airgap.yml" \
  || die "air-gap compose render failed" 3
node "$ROOT/scripts/airgap/render-chart-values.mjs" --lock "$WORK/lock.json" --print > "$STAGE/compose/values.airgap.yaml" \
  || die "chart values render failed" 3
# Fail HERE rather than at the customer's install if the captured compose is not
# YAML with pinned images — the exact check that caught this defect.
grep -qE '^services:$' "$STAGE/compose/docker-compose.airgap.yml" \
  || die "rendered compose is not YAML (missing 'services:') — did the renderer print a summary instead?" 3
[ "$(grep -cE '^ {4}pull_policy: never$' "$STAGE/compose/docker-compose.airgap.yml")" -gt 0 ] \
  || die "rendered compose has no pull_policy: never lines" 3

# The `|| true` that used to be here is WHY this defect reached a customer-shaped
# run: a missing source file is not a tolerable edge case, it is a broken bundle.
# Fail the build loudly instead.
cp "$ROOT/deploy/selfhost/Caddyfile" "$STAGE/compose/deploy/selfhost/Caddyfile" \
  || die "missing deploy/selfhost/Caddyfile (the compose mounts it at /etc/caddy/Caddyfile)" 3
# ./plugins (ENG-9) is mounted read-only into backend and worker at /app/plugins.
# The repo ships it (the disabled examples live there), so the bundle must too:
# step 4b refuses a bundle without it, which is what failed the nightly gate
# three nights running after #99. Plugins stay off until enabled in Admin.
cp -R "$ROOT/plugins" "$STAGE/compose/plugins" \
  || die "missing plugins/ (backend and worker mount it at /app/plugins)" 3
cp "$ROOT/selfhost.env.example" "$STAGE/selfhost.env.example"
for f in install-offline.sh load-images.sh verify-bundle.sh upgrade.sh rollback.sh; do
  cp "$ROOT/scripts/airgap/$f" "$STAGE/" 2>/dev/null || die "missing bundle script: scripts/airgap/$f"
done
cp "$ROOT/scripts/airgap/README.md" "$STAGE/README.md" 2>/dev/null || true

# ── 4b. EVERY shipped bind-mount source must exist beside the compose file ──
# The class guard for the defect above (gate run 42414085469). Compose resolves a
# relative volume source against the COMPOSE FILE's directory; when a FILE source
# is absent, docker creates it as an EMPTY DIRECTORY and the failure surfaces as a
# confusing "mount a directory onto a file" at `up` time — on the customer's host,
# after a successful build AND a VERDICT: OK verification. Assert it here instead,
# where it costs a second and names the exact missing path.
#
# ONLY sources the REPO actually ships are required. A source absent from the
# repo is operator-provided by design — `./branding` is documented in the compose
# as "create ./branding/ next to this compose file" — and docker creating it as
# an empty directory is correct, expected behaviour, not a defect. Requiring
# those too would fail a bundle that installs perfectly.
# Checked against $STAGE/compose (where the compose actually lives), never $STAGE.
MISSING_MOUNTS=$(node -e '
const fs=require("fs"),path=require("path");
const dir=process.argv[1], file=process.argv[2], repo=process.argv[3];
const txt=fs.readFileSync(file,"utf8");
const missing=[], operatorProvided=[];
for(const raw of txt.split("\n")){
  // service-level volume entries look like:  - ./deploy/selfhost/Caddyfile:/etc/caddy/Caddyfile:ro
  const m=raw.match(/^\s+-\s+(\.[^:\s]+):/);
  if(!m) continue;
  const rel=m[1].replace(/^\.\//,"");
  if(!fs.existsSync(path.resolve(dir,rel))){
    if(fs.existsSync(path.join(repo,rel))) missing.push(m[1]);   // shipped in repo => must ship here
    else operatorProvided.push(m[1]);                            // operator creates it themselves
  }
}
if(operatorProvided.length) console.error("  note: operator-provided mount source(s), created by the operator: "+operatorProvided.join(" "));
console.log(missing.join(" "));
' "$STAGE/compose" "$STAGE/compose/docker-compose.airgap.yml" "$ROOT")
[ -z "$MISSING_MOUNTS" ] || die "compose bind-mount source(s) shipped by the repo but missing from the bundle: $MISSING_MOUNTS — docker would create them as empty dirs and the install would fail at 'up'" 3
say "  mount sources: every shipped source present relative to compose/"

# Package the chart at THIS version so the chart cannot disagree with the bundle.
if command -v helm >/dev/null 2>&1; then
  helm package "$ROOT/charts/digby" --version "$VERSION" --app-version "$VERSION" \
       --destination "$STAGE/chart" >/dev/null || die "helm package failed" 3
  say "  chart: $(ls "$STAGE/chart")"
else
  die "helm is required to package the chart" 1
fi

# ── 5. manifest + checksums ─────────────────────────────────────────────────
node -e '
const fs=require("fs"),path=require("path"),crypto=require("crypto");
// `node -e` puts the FIRST user argument at argv[1] (there is no script path),
// unlike a script file where it is argv[2]. Run 42398823422 died exactly here:
// slice(2) skipped the stage dir, argv[5] was undefined, and readFileSync threw
// ERR_INVALID_ARG_TYPE after the whole 2.7 GiB bundle had already been built.
const [stage,version,arch]=process.argv.slice(1,4);
// HASH WITH sha256sum, NOT readFileSync. Node refuses to read a file larger than
// 2 GiB into a Buffer (ERR_FS_FILE_TOO_LARGE), and images/all-images.tar is ~2.7
// GiB — run 42399175089 died here AFTER building the whole bundle. Streaming
// through a child process keeps peak memory at a few hundred KB and works at any
// bundle size.
const cp=require("child_process");
const sha=(p)=>"sha256:"+cp.execFileSync("sha256sum",[p],{encoding:"utf8",maxBuffer:1024}).split(/\s+/)[0];
const lock=JSON.parse(fs.readFileSync(process.argv[4],"utf8"));
const files={};
(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){
  const p=path.join(d,e.name);
  if(e.isDirectory()){walk(p);continue}
  if(e.name==="manifest.json"||e.name==="SHA256SUMS")continue;
  files[path.relative(stage,p)]=sha(p);
}})(stage);
const m={schemaVersion:2,bundleVersion:version,chartVersion:version,arch,platform:"linux/"+arch,
  createdAt:new Date().toISOString(),
  // v2 lock entries are objects, so the manifest carries the same four fields
  // forward: the tag (the runnable reference), the digest (release-recorded
  // anchor) and the content id (the anchor that survives a docker load).
  images:Object.entries(lock.images).map(([name,e])=>({
    name,repository:e.repository,tag:e.tag,digest:e.digest,id:e.id,
    ref:`${e.repository}:${e.tag}`,pinnedRef:`${e.repository}@${e.digest}`})),
  files};
fs.writeFileSync(path.join(stage,"manifest.json"),JSON.stringify(m,null,2));
const sums=Object.entries(files).sort().map(([f,h])=>`${h.replace("sha256:","")}  ${f}`).join("\n")+"\n";
fs.writeFileSync(path.join(stage,"SHA256SUMS"),sums);
console.log("  manifest: "+Object.keys(files).length+" files, "+m.images.length+" images");
' "$STAGE" "$VERSION" "$ARCH" "$WORK/lock.json"

# ── 6. tar it, then verify our own output ───────────────────────────────────
mkdir -p "$OUT"
NAME="digby-airgap-$VERSION-linux-$ARCH.tar.gz"

# FREE THE STAGING TREE BEFORE PACKING (defect, run 42399677579).
# The stage holds images/all-images.tar (~2.8 GiB) and the tar.gz is another
# ~2.8 GiB. A GitHub runner has ~14 GiB; two bundles plus the docker image store
# do not fit if each one also keeps its staging copy. Packing from a tree we then
# delete keeps peak usage at roughly one archive per bundle.
say "reclaiming the docker image store before packing (images are already in the archive)…"
docker image prune -af >/dev/null 2>&1 || true

say "packing $NAME…"
tar -czf "$OUT/$NAME" -C "$STAGE" .
BSZ=$(stat -c %s "$OUT/$NAME")
# Read the image count BEFORE the staging tree is reclaimed below (defect, run
# 42401687261: the summary line ran `wc -l < $STAGE/image-digests.txt` after the
# rm, so a perfectly good bundle printed "images" followed by a redirection
# error and exited non-zero).
NIMG=$(wc -l < "$STAGE/image-refs.txt")
say "  bundle: $(( BSZ / 1024 / 1024 )) MiB"

# The staging tree has served its purpose — the .tar.gz is the artifact.
rm -rf "$STAGE" "$WORK/images"
say "  staging reclaimed"

bash "$ROOT/scripts/airgap/verify-bundle.sh" "$OUT/$NAME" || die "bundle failed verification" 3

echo
echo "BUNDLE OK — $OUT/$NAME"
echo "  version $VERSION · arch $ARCH · $(( BSZ / 1024 / 1024 )) MiB"
echo "  images  $NIMG"
echo "Next: transfer it, then on the air-gapped host run ./install-offline.sh"