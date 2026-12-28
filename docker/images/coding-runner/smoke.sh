#!/usr/bin/env bash
# Smoke test for digby-coding-runner. Usage: smoke.sh <image> [legacy-image]
# Drop-in for node:20 as CODING_RUNNER_IMAGE (the harness:
# backend/src/modules/digby/coding/container.service.ts, agent.ts,
# process.service.ts, tools.ts, dev-container.service.ts):
#  1. SUPERSET of the image it replaces (node:20): every package it installs and
#     every command on its PATH is present; same Node major; root by default
#     (the dev container's boot script needs it); node is uid/gid 1000; the
#     node-style entrypoint (`<image> -p …` runs node).
#  2. SESSION: a container created the way the harness creates one (--init,
#     --user 1001:1001, HOME on the workspace volume, -w <worktree>, the
#     hardened flags) but with NO network; the uid-1001 passwd row added as
#     root; then the harness's own command shapes through `bash -lc` with its
#     shell prefix: $DIGBY_ENV persistence, git glob/grep/commit in a worktree
#     of a bare mirror, stat/base64 (view_image), a setsid background process
#     with ps/pgrep and /dev/tcp + curl readiness (run_command background mode,
#     preview), ssh resolving uid 1001, python3, and offline builds: `npm ci`
#     from a local tarball, npx, yarn, and a native N-API addon compiled by
#     node-gyp (python3, make, g++) against the image's own Node headers.
#  3. LANGUAGE SERVERS (ENG-13, the lsp_* tools): typescript-language-server and
#     pyright-langserver start and answer an LSP `initialize` over stdio, as
#     uid 1001 with no network, in a worktree with no node_modules/typescript
#     (so the TypeScript server must find the bundled TypeScript). node:20 has
#     no language servers, so this part is specific to this image.
#  4. CHAT CODE INTERPRETER (run_python, public b0e2d93 / #106): a container
#     created the way run_python creates one
#     (backend/src/modules/digby/coding/chat-python-sandbox.ts
#     chatPythonCreateArgs: no network, uid 1001, read-only root, tmpfs /work
#     and /tmp, 2 GB / 1 CPU / 256 pids, no capabilities), the program on stdin
#     under `timeout` exactly as the tool runs it: numpy, pandas, matplotlib
#     (a PNG chart), openpyxl (an xlsx round trip) and pyarrow (a parquet round
#     trip); the network is unreachable, the root is read-only, and the
#     wall-clock kill answers 124. node:20 has none of the libraries, so this
#     part is specific to this image too.
set -euo pipefail
IMG=${1:?image}; LEGACY=${2:-node:24}
n=digby-runner-smoke-$$; v=$n-ws
ROOT=/app/coding-workspaces
WT=$ROOT/worktrees/smoke-session
SHOME=$ROOT/worktrees/.sandbox-home/smoke-session
FIX=$(mktemp -d)
cleanup() { docker rm -f $n $n-py >/dev/null 2>&1 || true; docker volume rm $v >/dev/null 2>&1 || true; rm -rf "$FIX"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
sh_in() { local img=$1; shift; docker run --rm --entrypoint sh "$img" -c "$1"; }

# ── 1. superset of the legacy image ─────────────────────────────────────────
BINS='for d in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do ls -1 "$d"; done | sort -u'
missing=$(comm -23 <(sh_in "$LEGACY" "$BINS") <(sh_in "$IMG" "$BINS"))
[ -z "$missing" ] || fail "commands on $LEGACY's PATH missing here: $(echo $missing)"
INSTALLED='dpkg-query -W -f "\${db:Status-Abbrev} \${Package}\n" | awk "\$1==\"ii\"{print \$2}" | sort -u'
missing=$(comm -23 <(sh_in "$LEGACY" 'apt-mark showmanual | sort -u') <(sh_in "$IMG" "$INSTALLED"))
[ -z "$missing" ] || fail "packages $LEGACY installs missing here: $(echo $missing)"
major() { docker run --rm "$1" -p 'process.versions.node.split(".")[0]'; }   # also proves the node-style entrypoint
[ "$(major "$IMG")" = "$(major "$LEGACY")" ] || fail "Node major $(major "$IMG") != $LEGACY's $(major "$LEGACY")"
[ "$(sh_in "$IMG" 'id -u')" = "$(sh_in "$LEGACY" 'id -u')" ] || fail 'default user differs'
NODEROW='getent passwd node | cut -d: -f3,4,6,7'
[ "$(sh_in "$IMG" "$NODEROW")" = '1000:1000:/home/node:/bin/bash' ] && [ "$(sh_in "$LEGACY" "$NODEROW")" = '1000:1000:/home/node:/bin/bash' ] || fail 'node user is not uid/gid 1000'
echo "superset of $LEGACY: ok ($(sh_in "$LEGACY" "$BINS" | wc -l) commands, $(sh_in "$LEGACY" 'apt-mark showmanual' | wc -l) packages, default uid $(sh_in "$IMG" 'id -u'))"

# ── 2. a session container, harness-style, offline ──────────────────────────
docker volume create $v >/dev/null
docker run --rm -u 0 -v $v:$ROOT --entrypoint sh "$IMG" -c "mkdir -p $ROOT/repos $SHOME && chown -R 1001:1001 $ROOT"
# The backend (uid 1001) keeps a bare mirror per project and a worktree per session.
docker run --rm -i -u 1001:1001 -e HOME=/tmp -v $v:$ROOT --entrypoint bash "$IMG" -s <<EOF
set -e
git init -q --bare -b main $ROOT/repos/smoke.git
git clone -q $ROOT/repos/smoke.git /tmp/seed 2>/dev/null && cd /tmp/seed
printf 'export const answer = 42;\n' > index.js
git add . && git -c user.name=smoke -c user.email=smoke@example.invalid commit -qm seed && git push -q origin HEAD:main
git --git-dir=$ROOT/repos/smoke.git worktree add -q -b digby/smoke $WT main
EOF

# container.service.ts BASE_CREATE + CREATE_TAIL (hardened), minus the network.
docker run -d --name $n --label digby.code.session=smoke --init --user 1001:1001 -e HOME=$SHOME \
  -v $v:$ROOT -w $WT --memory 2g --cpus 2 --network none \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 4096 \
  "$IMG" sleep infinity >/dev/null
# session-user-row.ts SESSION_USER_SCRIPT, exec'd as root like ensureSessionUserRow.
docker exec -u 0 $n sh -c "$(cat <<'EOF'
getent passwd 1001 >/dev/null 2>&1 || { N=digby; grep -q '^digby:' /etc/passwd && N=digby1001; echo "$N:x:1001:1001:Digby session:/tmp:/bin/bash" >> /etc/passwd; } || true
getent group 1001 >/dev/null 2>&1 || { G=digby; grep -q '^digby:' /etc/group && G=digby1001; echo "$G:x:1001:" >> /etc/group; } || true
EOF
)"
docker exec $n git config --system --add safe.directory '*' >/dev/null 2>&1 || true   # markGitSafe: a no-op as uid 1001

# agent.ts shellPrefix, then container.service.ts execInContainer's `bash -lc`.
PREFIX="export DIGBY_ENV=\"$WT/.digby/session/env.sh\"; export PATH=\"\$HOME/.local/bin:\$HOME/bin:/usr/local/bin:\$PATH\"; [ -f \"\$DIGBY_ENV\" ] && . \"\$DIGBY_ENV\" 2>/dev/null; "
run() { docker exec -w "$WT" $n bash -lc "$PREFIX$1"; }

# Fixture files, unpacked by the session user so it owns them.
mkdir -p "$FIX/src" "$FIX/vendor/smoke-dep" "$FIX/vendor/addon" "$FIX/app"
printf 'export function hello() { return "smoke"; }\n' > "$FIX/src/hello.js"
printf '\211PNG\r\n\032\n' > "$FIX/img.png"
echo '{"name":"smoke-dep","version":"1.0.0","main":"index.js","bin":{"smoke-dep":"cli.js"}}' > "$FIX/vendor/smoke-dep/package.json"
echo "module.exports = 'dep-ok';" > "$FIX/vendor/smoke-dep/index.js"
printf '#!/usr/bin/env node\nconsole.log("cli-ok");\n' > "$FIX/vendor/smoke-dep/cli.js"
echo '{"name":"smoke-app","version":"1.0.0","private":true,"dependencies":{"smoke-dep":"file:../vendor/smoke-dep-1.0.0.tgz"},"scripts":{"hello":"node -e \"console.log(42)\""}}' > "$FIX/app/package.json"
echo '{"targets":[{"target_name":"addon","sources":["addon.cc"]}]}' > "$FIX/vendor/addon/binding.gyp"
cat > "$FIX/vendor/addon/addon.cc" <<'EOF'
#include <node_api.h>
static napi_value Hello(napi_env env, napi_callback_info) {
  napi_value s; napi_create_string_utf8(env, "native-ok", NAPI_AUTO_LENGTH, &s); return s;
}
NAPI_MODULE_INIT() {
  napi_value fn; napi_create_function(env, "hello", NAPI_AUTO_LENGTH, Hello, nullptr, &fn);
  napi_set_named_property(env, exports, "hello", fn); return exports;
}
EOF
# lsp/session.ts' handshake, minimal: one `initialize` frame on stdin, then EOF (the server exits on it).
cat > "$FIX/lsp-init.sh" <<'EOF'
body='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":"file://'"$PWD"'","capabilities":{}}}'
{ printf 'Content-Length: %d\r\n\r\n%s' "${#body}" "$body"; sleep 3; } | timeout 60 "$1" --stdio 2>&1 | head -c 20000 || true
EOF
tar -C "$FIX" -cf - . | docker exec -i -w "$WT" $n tar -xf -

who=$(run 'echo "$(id -u):$(id -g):$(id -un):$HOME" && touch "$HOME/.probe"')
case "$who" in "1001:1001:"*":$SHOME") ;; *) fail "session identity/HOME: $who" ;; esac
run 'ssh -G example.invalid 2>/dev/null | grep -q "^user "' || fail 'ssh cannot resolve uid 1001'
run 'mkdir -p .digby/session && echo "export SMOKE_PERSIST=yes" >> "$DIGBY_ENV"'
[ "$(run 'echo "$SMOKE_PERSIST"')" = yes ] || fail '$DIGBY_ENV not sourced'

# tools.ts glob + grep (exact command shapes), then a commit.
globbed=$(run "(git ls-files -- ':(glob)**/*.js' 2>/dev/null; git ls-files --others --exclude-standard -- ':(glob)**/*.js' 2>/dev/null) | sort -u | head -300")
grep -qx index.js <<<"$globbed" && grep -qx src/hello.js <<<"$globbed" || fail "glob: $globbed"
grepped=$(run "git -c core.quotepath=off grep -nIE --untracked --full-name -e 'return \"smoke\"' -- ':(literal).' | cut -c1-500 | head -201; printf '\n[digby-grep-exit:%s]' \"\${PIPESTATUS[0]}\"")
grep -q '^src/hello.js:1:' <<<"$grepped" && grep -q '^\[digby-grep-exit:0\]$' <<<"$grepped" || fail "grep: $grepped"
run 'git add -A && git -c user.name=smoke -c user.email=smoke@example.invalid commit -qm "session commit"'
[ "$(run 'git rev-parse --abbrev-ref HEAD; git rev-list --count HEAD' | tr '\n' ' ')" = 'digby/smoke 2 ' ] || fail 'commit on the session branch'
[ -z "$(run "find $ROOT/repos/smoke.git -not -uid 1001 | head -3")" ] || fail 'mirror objects not owned by uid 1001'

# view-image.ts: stat size + base64 between markers.
got=$(run 'stat -L -c %s -- img.png; base64 -w0 -- img.png' | tr '\n' ' ')
[ "$got" = '8 iVBORw0KGgo=' ] || fail "stat/base64: $got"

# process.service.ts: a detached setsid runner, its readiness probe, ps/pgrep, kill by group.
P=/tmp/digby-proc/smoke/p1
cmd_b64=$(printf '%s' "node -e \"require('http').createServer((q,s)=>s.end('ok')).listen(18080,'127.0.0.1')\"" | base64 -w0)
runner_b64=$(printf 'echo $$ > "%s/pgid"\nbash "%s/cmd" < /dev/null > "%s/log" 2>&1\necho $? > "%s/exit"\n' "$P" "$P" "$P" "$P" | base64 -w0)
run "mkdir -p '$P'; printf %s $cmd_b64 | base64 -d > '$P/cmd'; printf %s $runner_b64 | base64 -d > '$P/run.sh'; nohup setsid bash '$P/run.sh' >/dev/null 2>&1 & disown 2>/dev/null || true; sleep 0.2"
ready=$(run "for i in \$(seq 1 30); do (exec 3<>/dev/tcp/127.0.0.1/18080) 2>/dev/null && curl -sf http://127.0.0.1:18080/ && break; sleep 1; done")
[ "$ready" = ok ] || fail "background server not ready: $ready"
[ "$(run "curl -s -m 20 -o /dev/null -w '%{http_code}' http://localhost:18080/")" = 200 ] || fail 'preview curl'
run "ps -eo pid=,pgid=,args= | grep -q '[c]reateServer' && pgrep -f '[c]reateServer' >/dev/null" || fail 'ps/pgrep'
run "PG=\$(cat '$P/pgid'); kill -0 -\"\$PG\" && kill -TERM -\"\$PG\" && for i in \$(seq 1 20); do kill -0 -\"\$PG\" 2>/dev/null || exit 0; sleep 0.25; done; exit 1" || fail 'kill by process group'

# python3, then offline package and native builds.
run 'python3 -c "import sqlite3, ssl, json, hashlib; print(sqlite3.sqlite_version)"' >/dev/null || fail python3
run 'python3 -c "import numpy, pandas, matplotlib, openpyxl, pyarrow, scipy, seaborn, statsmodels, pypdf, docx, xlrd, bs4, tabulate, PIL"' || fail 'data-analysis libraries (numpy, pandas, matplotlib, openpyxl, pyarrow, scipy, seaborn, statsmodels, pypdf, python-docx, xlrd, beautifulsoup4, tabulate, Pillow)'
run 'cd vendor/smoke-dep && npm pack --silent --pack-destination .. >/dev/null' || fail 'npm pack'
run 'cd app && npm install --offline --no-audit --no-fund --silent && rm -rf node_modules && npm ci --offline --no-audit --no-fund --silent' || fail 'npm ci (offline)'
[ "$(run 'cd app && node -p "require(\"smoke-dep\")" && npx --no-install smoke-dep && npm run --silent hello && yarn --offline run --silent hello' | tr '\n' ' ')" = 'dep-ok cli-ok 42 42 ' ] || fail 'installed dep / npx / npm run / yarn run'
run 'cd vendor/addon && node "$(npm root -g)/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild --nodedir=/usr/local --loglevel=error >/dev/null' || fail 'node-gyp build'
[ "$(run 'cd vendor/addon && node -p "require(\"./build/Release/addon.node\").hello()"')" = native-ok ] || fail 'native addon'

# ── 3. the coding agent's language servers (ENG-13) ─────────────────────────
[ -z "$(run 'ls -d node_modules/typescript 2>/dev/null')" ] || fail 'the smoke worktree must not carry its own TypeScript'
for srv in typescript-language-server pyright-langserver; do
  out=$(run "bash lsp-init.sh $srv")
  grep -q '"result":{"capabilities":' <<<"$out" && grep -q '"renameProvider"' <<<"$out" || fail "$srv did not answer initialize: $(head -c 400 <<<"$out")"
done
echo "language servers (uid 1001, no network): ok ($(run 'echo "typescript-language-server $(typescript-language-server --version), pyright $(node -p "require(\"/opt/digby-lsp/node_modules/pyright/package.json\").version"), bundled typescript $(node -p "require(\"/opt/digby-lsp/node_modules/typescript/package.json\").version")"'))"

echo "session (uid 1001, no network): ok ($(run 'echo "node $(node --version) npm $(npm --version) yarn $(yarn --version) corepack $(corepack --version) $(python3 --version) $(git --version | cut -d" " -f3 | sed "s/^/git /") $(g++ -dumpversion | sed "s/^/g++ /")"'))"

# ── 4. the chat code interpreter's sandbox (run_python) ─────────────────────
# chat-python-sandbox.ts chatPythonCreateArgs, flag for flag (HARDENED_CREATE_ARGS
# with the pid ceiling tightened to CHAT_PYTHON_LIMITS.pids, plus SANDBOX_ENV).
docker run -d --name $n-py --label digby.chat.python=chat-py-smoke --label digby.chat.python.chat=smoke \
  --init --user 1001:1001 --network none --read-only \
  --tmpfs /work:rw,nosuid,nodev,size=1g,uid=1001,gid=1001,mode=0700 \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m,mode=1777 \
  --memory 2g --memory-swap 2g --cpus 1 --pids-limit 256 \
  --cap-drop ALL --security-opt no-new-privileges --hostname sandbox -w /work \
  -e HOME=/work -e MPLBACKEND=Agg -e MPLCONFIGDIR=/tmp/matplotlib -e XDG_CACHE_HOME=/tmp/.cache \
  -e PYTHONDONTWRITEBYTECODE=1 -e PYTHONUNBUFFERED=1 -e OPENBLAS_NUM_THREADS=1 -e OMP_NUM_THREADS=1 \
  "$IMG" sleep infinity >/dev/null
docker exec $n-py mkdir -p /work/input /work/output
# Inputs arrive on stdin (docker cp cannot write into a tmpfs mount).
printf 'month,total\nJan,1200\nFeb,1350\nMar,990\n' | docker exec -i $n-py sh -c 'cat > "$1"' sh /work/input/sales.csv
py_out=$(docker exec -i -w /work $n-py timeout -k 3 60 python3 -u - <<'PY'
import numpy as np, pandas as pd, matplotlib.pyplot as plt, pyarrow, scipy, seaborn, statsmodels.api as sm, pypdf, docx, xlrd, bs4, tabulate, PIL  # noqa: F401
df = pd.read_csv('/work/input/sales.csv')
ax = df.plot(x='month', y='total', kind='bar'); plt.savefig('/work/output/chart.png')
df.to_excel('/work/output/sales.xlsx', index=False)
df.to_parquet('/work/output/sales.parquet')
assert pd.read_excel('/work/output/sales.xlsx')['total'].sum() == 3540
assert pd.read_parquet('/work/output/sales.parquet').shape == (3, 2)
import urllib.request
try:
    urllib.request.urlopen('http://example.com', timeout=3)
    print('NETWORK-REACHABLE')
except Exception:
    print('network-blocked')
try:
    open('/etc/digby-smoke', 'w')
    print('ROOT-WRITABLE')
except OSError:
    print('root-read-only')
print('total', int(np.sum(df['total'])))
PY
) || fail "chat sandbox program failed: $py_out"
[ "$(echo "$py_out" | tr '\n' ' ')" = 'network-blocked root-read-only total 3540 ' ] || fail "chat sandbox program output: $py_out"
[ "$(docker exec $n-py sh -c 'head -c 4 /work/output/chart.png | od -An -tx1 | tr -d " \n"')" = '89504e47' ] || fail 'chart.png is not a PNG'
listing=$(docker exec $n-py sh -c 'cd /work/output && find . -maxdepth 1 -type f -printf "%P\n" | sort | tr "\n" " "')
[ "$listing" = 'chart.png sales.parquet sales.xlsx ' ] || fail "chat sandbox outputs: $listing"
set +e
echo 'import time; time.sleep(30)' | docker exec -i -w /work $n-py timeout -k 3 2 python3 -u - >/dev/null 2>&1
rc=$?
set -e
[ "$rc" = 124 ] || fail "wall-clock kill answered $rc, not 124"
echo "chat code interpreter sandbox (no network, read-only root): ok ($(docker exec $n-py python3 -c 'import numpy, pandas, matplotlib, openpyxl, pyarrow, scipy, seaborn, statsmodels, pypdf, docx, xlrd, bs4, tabulate; print(f"numpy {numpy.__version__} pandas {pandas.__version__} scipy {scipy.__version__} matplotlib {matplotlib.__version__} seaborn {seaborn.__version__} statsmodels {statsmodels.__version__} openpyxl {openpyxl.__version__} pyarrow {pyarrow.__version__} pypdf {pypdf.__version__}")'))"

# ── 5. the LOCAL video-generation model seat (free/local, opt-in weights) ────
# digby-video-serve must answer the OpenAI-Videos contract the backend's LOCAL
# leg speaks (video-generate.ts DIGBY_VIDEO_LOCAL_URL) — with NO weights in the
# image: the selftest proves the full job lifecycle against a stub engine, and
# a live server on loopback (no external network) answers /health honestly,
# 503s every submit with the install hint, and 404s unknown jobs. The weights
# themselves are the operator's digby-video-install step (multi-GB, opt-in) —
# never a build-time layer and never a paid provider.
[ "$(sh_in "$IMG" 'digby-video-serve --selftest')" ] || fail 'video seat selftest produced no output'
sh_in "$IMG" 'digby-video-serve --selftest' >/dev/null || fail 'video seat selftest failed'
[ "$(sh_in "$IMG" 'python3 /opt/digby-video/engine.py --plan --prompt x --out /dev/null')" != '' ] || fail 'video engine --plan produced no output'
live=$(docker run --rm --network none --entrypoint sh "$IMG" -c '
  digby-video-serve --host 127.0.0.1 --port 8945 >/tmp/video-serve.log 2>&1 &
  srv=$!
  for i in $(seq 1 50); do curl -fsS http://127.0.0.1:8945/health >/dev/null 2>&1 && break; sleep 0.1; done
  echo "health=$(curl -fsS http://127.0.0.1:8945/health)"
  echo "submit=$(curl -sS -o /tmp/submit.body -w "%{http_code}" -H "Content-Type: application/json" -d "{\"model\":\"wan2.1-t2v-1.3b\",\"prompt\":\"a smoke test clip\",\"seconds\":\"5\",\"size\":\"832x480\"}" http://127.0.0.1:8945/videos) $(head -c 120 /tmp/submit.body)"
  echo "job404=$(curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8945/videos/deadbeef01)"
  kill $srv 2>/dev/null
  wait $srv 2>/dev/null
  exit 0')
echo "$live" | grep -q 'health={"ok": true, "installed": false' || fail "video seat health: $live"
echo "$live" | grep -q '^submit=503 ' || fail "video seat submit (no weights) must answer 503: $live"
echo "$live" | grep -q 'not installed' || fail "video seat 503 must carry the install hint: $live"
echo "$live" | grep -q '^job404=404' || fail "video seat unknown job must 404: $live"
echo "video-generation seat (local, no weights — honest 503 + contract): ok"
