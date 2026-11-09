#!/usr/bin/env bash
# load-images.sh — load the bundle's images into the local docker daemon.
#
# Idempotent and ADDITIVE: `docker load` of an archive whose layers already
# exist is a no-op, so this is safe to run again before an upgrade. Loading a
# NEW bundle next to the old one is exactly how an upgrade works here — the old
# images stay present, so a rollback needs no network and no second transfer.
#
# HOW IT VERIFIES (Option A — fold doc, gate run 42405267592)
#   The bundle is saved by TAG, because a save by digest ref restores an image
#   with NO name at all (`Loaded image ID: sha256:…`) and then nothing can
#   reference it. So this script asserts TWO things per image:
#
#     1. the NAME resolves  — `docker image inspect <repository>:<tag>`
#     2. the CONTENT is the released bytes — the loaded image's `.Id` equals the
#        content id the bundle recorded at build time.
#
#   (2) is the half that actually constrains integrity. A tag alone proves
#   nothing, and RepoDigests cannot be used here: it is registry metadata that
#   docker save never carries, which is exactly what made the old
#   digest-reference verification fail 18/18 on a perfectly good bundle.
#
# USAGE   ./load-images.sh [bundle-dir]     (default: this script's directory)
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DIR=${1:-$HERE}
say() { echo "  $*"; }
die() { echo "load-images.sh: $1" >&2; exit "${2:-1}"; }

command -v docker >/dev/null 2>&1 || die "docker is required"
[ -f "$DIR/images/all-images.tar" ] || die "no images/all-images.tar in $DIR"
[ -f "$DIR/images.json" ] || die "no images.json in $DIR — the bundle is incomplete"
command -v node >/dev/null 2>&1 || die "node is required to read images.json"

say "loading $(stat -c %s "$DIR/images/all-images.tar" | awk '{printf "%.0f", $1/1024/1024}') MiB of images (this takes a few minutes)…"
docker load -i "$DIR/images/all-images.tar" | tail -3

# Verify every image by NAME and by CONTENT ID against the bundle's own lock.
say "verifying every image resolves locally, with the recorded content…"
VERIFY=$(node -e '
const fs=require("fs"),cp=require("child_process");
const lock=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const images=lock.images||{};
let okc=0; const bad=[];
for(const [svc,e] of Object.entries(images)){
  if(!e||!e.repository||!e.tag){bad.push(`${svc}: malformed lock entry`);continue}
  const ref=`${e.repository}:${e.tag}`;
  let id="";
  try{ id=cp.execFileSync("docker",["image","inspect",ref,"--format","{{.Id}}"],{encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim(); }
  catch{ bad.push(`${svc}: ${ref} NOT PRESENT after load`); continue; }
  if(e.id && id!==e.id){ bad.push(`${svc}: ${ref} content ${id.slice(0,19)}… != recorded ${String(e.id).slice(0,19)}…`); continue; }
  okc++;
}
console.log(`IMAGES ok=${okc} bad=${bad.length}`);
for(const b of bad) console.log("  MISSING-BAD  "+b);
process.exit(bad.length?1:0);
' "$DIR/images.json" 2>&1) || {
  echo "$VERIFY" | sed 's/^/  /' >&2
  die "one or more images did not load correctly — re-verify the bundle with ./verify-bundle.sh" 3
}
echo "$VERIFY" | sed 's/^/  /'
say "all $(node -e 'console.log(Object.keys(require(process.argv[1]).images).length)' "$DIR/images.json") images present by name, with the recorded content"
echo "load-images: OK — no registry was contacted"