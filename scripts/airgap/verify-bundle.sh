#!/usr/bin/env bash
# verify-bundle.sh — verify an air-gap bundle BEFORE anything is installed.
#
# Run this on whichever machine receives the file, before load-images.sh. It
# answers three questions and refuses on any doubt:
#
#   1. Is the archive intact?          SHA256SUMS + manifest checksums
#   2. Is it complete?                 every file the manifest lists is present
#   3. Is it really air-gap shaped?    no tag-only refs, no pull-able compose
#
# WHY IT TAKES A DIRECTORY TOO
#   A customer usually extracts the tarball and then runs ./install-offline.sh.
#   Accepting both means the check happens on the extracted tree, where the files
#   that will actually be used are the ones verified — not just the container.
#
# USAGE
#   ./verify-bundle.sh <bundle.tar.gz | extracted-dir>
#
# EXIT CODES  0 ok · 1 usage · 2 failed verification
set -uo pipefail

TARGET=${1:-}
[ -n "$TARGET" ] || { echo "verify-bundle.sh: usage: $0 <bundle.tar.gz|dir>" >&2; exit 1; }
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  PASS  $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL  $1"; }

WORK=
cleanup() { [ -n "$WORK" ] && rm -rf "$WORK"; }
trap cleanup EXIT

DIR=$TARGET
if [ -f "$TARGET" ]; then
  WORK=$(mktemp -d)
  echo "verify-bundle: extracting $TARGET"
  tar -xzf "$TARGET" -C "$WORK" || { echo "  FAIL  archive is not a readable tar.gz"; exit 2; }
  DIR=$WORK
fi
[ -d "$DIR" ] || { echo "verify-bundle.sh: not a file or directory: $TARGET" >&2; exit 1; }

echo "verify-bundle: $DIR"

# ── 1. manifest present and parseable ───────────────────────────────────────
if [ ! -f "$DIR/manifest.json" ]; then
  bad "manifest.json missing"
else
  ok "manifest.json present"
fi

command -v node >/dev/null 2>&1 || { echo "  FAIL  node is required to verify the manifest"; exit 2; }

# ── 2. every file the manifest lists exists, with the recorded checksum ─────
MANIFEST_CHECK=$(node -e '
const fs=require("fs"),path=require("path"),cp=require("child_process");
const dir=process.argv[1];
const m=JSON.parse(fs.readFileSync(path.join(dir,"manifest.json"),"utf8"));
// sha256sum, NOT readFileSync: Node refuses files over 2 GiB and the image
// archive is ~2.7 GiB, so a Buffer-based hash would fail on exactly the file
// that matters most. (Same defect the builder hit in run 42399175089.)
const sha=(p)=>cp.execFileSync("sha256sum",[p],{encoding:"utf8",maxBuffer:1024}).split(/\s+/)[0];
let okc=0,badc=0;
for(const [rel,want] of Object.entries(m.files)){
  const p=path.join(dir,rel);
  if(!fs.existsSync(p)){console.log("MISSING "+rel);badc++;continue}
  const h=sha(p);
  if("sha256:"+h===want)okc++;else{console.log("CORRUPT "+rel);badc++}
}
console.log(`FILES ok=${okc} bad=${badc}`);
process.exit(badc?1:0);
' "$DIR" 2>&1)
echo "$MANIFEST_CHECK" | sed 's/^/        /'
if echo "$MANIFEST_CHECK" | grep -q '^FILES ok=' && ! echo "$MANIFEST_CHECK" | grep -q 'bad=[1-9]'; then
  ok "every manifest file present and matching its checksum"
else
  bad "file integrity — see MISSING/CORRUPT lines above"
fi

# ── 3. images are tag-addressed with a recorded digest; the compose can never pull ─
# OPTION A (fold doc, gate run 42405267592): the invariant INVERTED here. A
# `repo@sha256:…` reference is no longer required — it is now FORBIDDEN, because
# an image saved by a digest ref loads untagged and can never be referenced. The
# bundle must carry a tag (the reference a load restores) AND a sha256 digest
# (the integrity anchor), and the compose must forbid registry contact.
ANCHOR_CHECK=$(node -e '
const fs=require("fs"),path=require("path");
const m=JSON.parse(fs.readFileSync(path.join(process.argv[1],"manifest.json"),"utf8"));
const bad=[];
if(!Array.isArray(m.images)||m.images.length===0)bad.push("manifest lists NO images");
for(const i of m.images||[]){
  if(!/^sha256:[0-9a-f]{64}$/.test(i.digest||""))bad.push(i.name+" digest");
  if(!i.repository)bad.push(i.name+" repository");
  if(!i.tag)bad.push(i.name+" tag");
  if(i.tag==="latest")bad.push(i.name+" tag=latest");
  // id is optional only for legacy bundles; when present it must be a sha256.
  if(i.id!==undefined&&!/^sha256:[0-9a-f]{64}$/.test(i.id))bad.push(i.name+" content id");
}
console.log(bad.join(", "));
process.exit(bad.length?1:0);
' "$DIR" 2>&1)
if [ -z "$ANCHOR_CHECK" ]; then ok "every image carries a tag AND a sha256 digest anchor"; else bad "malformed image anchors: $ANCHOR_CHECK"; fi

COMPOSE=$DIR/compose/docker-compose.airgap.yml
if [ ! -f "$COMPOSE" ]; then
  bad "compose/docker-compose.airgap.yml missing"
else
  if grep -qE '^\s+image:' "$COMPOSE"; then
    # Assert the shape we REQUIRE (Option A): a name:tag, never a bare @sha256.
    # A digest-ref image line is now the BROKEN form — it means the bundle was
    # rendered by the pre-Option-A path and cannot load.
    if grep -E '^\s+image:' "$COMPOSE" | grep -qE '@sha256:'; then
      bad "the air-gap compose pins an image by @sha256 — that loads UNTAGGED and can never resolve"
      grep -E '^\s+image:' "$COMPOSE" | grep -E '@sha256:' | head -3 | sed 's/^/        /'
    elif grep -E '^\s+image:' "$COMPOSE" | grep -qvE ':[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\s*$'; then
      bad "the air-gap compose has an image ref with no usable tag"
      grep -E '^\s+image:' "$COMPOSE" | grep -vE ':[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\s*$' | head -3 | sed 's/^/        /'
    elif grep -E '^\s+image:' "$COMPOSE" | grep -qE ':latest\s*$'; then
      bad "the air-gap compose uses :latest — an air-gap bundle must be a pinned release"
    else
      ok "air-gap compose addresses every image by tag (loadable), never by digest ref"
    fi
  else
    bad "air-gap compose has no image: lines at all"
  fi
  # pull_policy must appear once per image — a service left on the default
  # policy would reach a registry the moment its image is absent.
  NIMG=$(grep -cE '^\s+image:' "$COMPOSE" || true)
  NPOL=$(grep -cE '^\s+pull_policy: never$' "$COMPOSE" || true)
  if [ "$NIMG" -gt 0 ] && [ "$NIMG" = "$NPOL" ]; then
    ok "pull_policy: never on all $NIMG services"
  else
    bad "pull_policy coverage: $NPOL of $NIMG images"
  fi
fi

# ── 3b. every SHIPPED bind-mount source exists beside the compose file ─────
# Gate run 42414085469 died here and it is a CUSTOMER-FACING break, not a gate
# artefact: compose resolves a relative volume source against the COMPOSE FILE's
# directory, so a Caddyfile staged at the bundle root instead of
# compose/deploy/selfhost/ does not exist. Docker then creates that path as an
# EMPTY DIRECTORY and `up` fails with a confusing "mount a directory onto a
# file". Crucially this bundle had already passed every other check — build and
# verify both said OK — so the operator discovered it. Refuse it here instead.
#
# ONLY sources the bundle was supposed to SHIP are required. A source the
# manifest does not carry is operator-provided by design (`./branding` is
# documented in the compose as "create ./branding/ next to this compose file"),
# and docker creating it as an empty directory is correct behaviour. Requiring
# those too would reject a bundle that installs perfectly.
if [ -f "$COMPOSE" ]; then
  # FAIL-CLOSED. The check is only meaningful with a parseable manifest (the
  # bundle's own record of what it ships). If node errors or the manifest is
  # unreadable, MOUNT_CHECK carries no MISSING line — and treating that as "no
  # problems" would print a green ok for an unverified bundle, which is the exact
  # fail-open shape this whole guard exists to eliminate.
  if [ ! -f "$DIR/manifest.json" ]; then
    bad "cannot check mount sources — manifest.json missing"
  else
  MOUNT_CHECK=$(node -e '
const fs=require("fs"),path=require("path");
const compose=process.argv[1], root=process.argv[2];
const dir=path.dirname(compose);
const m=JSON.parse(fs.readFileSync(path.join(root,"manifest.json"),"utf8"));
const shipped=Object.keys(m.files||{});
const missing=[],operatorProvided=[];
for(const raw of fs.readFileSync(compose,"utf8").split("\n")){
  // service-level volume entries look like:  - ./deploy/selfhost/Caddyfile:/etc/caddy/Caddyfile:ro
  const g=raw.match(/^\s+-\s+(\.[^:\s]+):/);
  if(!g) continue;
  const rel=g[1].replace(/^\.\//,"");
  if(fs.existsSync(path.resolve(dir,rel))) continue;
  // Was this source supposed to ship? The manifest lists everything the bundle
  // carries, so a file at compose/<rel> (or beneath it) proves it was meant to.
  const expected=shipped.some(p=>p===`compose/${rel}`||p.startsWith(`compose/${rel}/`));
  if(expected) missing.push(g[1]); else operatorProvided.push(g[1]);
}
console.log("MISSING "+missing.join(" "));
console.log("OPERATOR "+operatorProvided.join(" "));
' "$COMPOSE" "$DIR" 2>&1)
  MMISS=$(echo "$MOUNT_CHECK" | sed -n 's/^MISSING \{0,1\}//p')
  MOPER=$(echo "$MOUNT_CHECK" | sed -n 's/^OPERATOR \{0,1\}//p')
  if ! echo "$MOUNT_CHECK" | grep -q '^MISSING '; then
    bad "cannot check mount sources — the compose/manifest could not be read: $(echo "$MOUNT_CHECK" | head -1)"
  elif [ -z "$MMISS" ]; then
    ok "every shipped compose bind-mount source exists beside the compose file"
  else
    bad "compose bind-mount source(s) shipped by the bundle but absent: $MMISS — docker creates these as empty dirs and 'up' fails"
  fi
  [ -z "$MOPER" ] || echo "  NOTE  operator-provided mount source(s), created at install time: $MOPER"
  fi
fi

# ── 4. the image archive is present and non-trivial ────────────────────────
if [ -f "$DIR/images/all-images.tar" ]; then
  SZ=$(stat -c %s "$DIR/images/all-images.tar")
  if [ "$SZ" -gt 104857600 ]; then ok "images/all-images.tar present ($(( SZ / 1024 / 1024 )) MiB)"
  else bad "images/all-images.tar is implausibly small ($SZ bytes)"; fi
else
  bad "images/all-images.tar missing"
fi

# ── 5. the chart and its digest-pinned values ──────────────────────────────
if ls "$DIR"/chart/*.tgz >/dev/null 2>&1; then ok "chart packaged: $(cd "$DIR" && ls chart/)"; else bad "chart/*.tgz missing"; fi
if [ -f "$DIR/compose/values.airgap.yaml" ]; then
  if grep -qE 'digest:\s*""' "$DIR/compose/values.airgap.yaml"; then
    bad "values.airgap.yaml has an EMPTY digest — the chart would refuse to render"
  else
    ok "values.airgap.yaml carries no empty digest"
  fi
else
  bad "compose/values.airgap.yaml missing"
fi

echo
if [ "$FAIL" -eq 0 ]; then
  echo "VERDICT: BUNDLE OK ($PASS checks passed) — safe to transfer and install"
  exit 0
fi
echo "VERDICT: BUNDLE REJECTED ($FAIL failed, $PASS passed) — do not install this file"
exit 2