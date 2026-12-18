#!/usr/bin/env bash
# Smoke test for digby-lite (roadmap SEC-5). Usage: smoke.sh <image>
#  1. A fresh volume boots to healthy with NO configuration but an admin email:
#     secrets are generated into the volume (0600, root-only), migrations run
#     before the server, PostgreSQL runs as uid 999 and Node as uid 1001, and
#     only the public port listens on a non-loopback address.
#  2. The first admin registers and logs in; the setup checklist reports Lite
#     (coding sandbox "off"), and the coding surface answers 503 with why.
#  3. A Redis-backed path works on the in-process store: the per-account login
#     lockout (it FAILS OPEN on a store error, so a 429 here proves the store
#     counts, expires and answers), and the auth rate limiter counts down.
#  4. Restart: same secrets file, the old access token still verifies (JWT
#     secret reused), data survives, and the migrations are not re-applied.
#  5. docker stop: the supervisor stops Node, then PostgreSQL cleanly; exit 0.
set -euo pipefail
IMG=${1:?image}
n=digby-lite-smoke-$$; v=$n-data
EMAIL=admin@lite-smoke.test; PASS=correct-horse-battery-staple
cleanup() { docker rm -f $n >/dev/null 2>&1 || true; docker volume rm $v >/dev/null 2>&1 || true; rm -f /tmp/$n.body; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; docker logs --tail 200 $n >&2 || true; exit 1; }

wait_healthy() {
  for _ in $(seq 1 240); do
    case "$(docker inspect -f '{{.State.Health.Status}}' $n 2>/dev/null || echo gone)" in
      healthy) return 0 ;;
      gone|exited) fail 'container stopped' ;;
    esac
    [ "$(docker inspect -f '{{.State.Running}}' $n)" = true ] || fail 'container exited'
    sleep 2
  done
  fail 'not healthy after 8 minutes'
}

# curl through the ONE published port.
api() { local method=$1 path=$2; shift 2; curl -sS -o /tmp/$n.body -w '%{http_code}' -X "$method" "http://127.0.0.1:$PORT$path" -H 'content-type: application/json' "$@"; }
body() { cat /tmp/$n.body; }
json() { python3 -c 'import json,sys
v=json.load(open(sys.argv[2]))
for k in sys.argv[1].split("."): v=v.get(k) if isinstance(v,dict) else None
print("" if v is None else (v if isinstance(v,str) else json.dumps(v)),end="")' "$1" /tmp/$n.body; }

# ── 1. first boot ───────────────────────────────────────────────────────────
docker run -d --name $n -p 127.0.0.1::8080 -v $v:/data -e SELFHOST_ADMIN_EMAIL=$EMAIL "$IMG" >/dev/null
PORT=$(docker port $n 8080/tcp | sed -n '1s/.*://p')
wait_healthy
echo "boot: healthy on :$PORT"

logs=$(docker logs $n 2>&1)
grep -q 'generated JWT_SECRET, JWT_REFRESH_SECRET, GOOGLE_TOKEN_ENCRYPTION_KEY, POSTGRES_PASSWORD' <<<"$logs" || fail 'secrets were not generated on first boot'
m=$(grep -n 'migrations applied' <<<"$logs" | head -1 | cut -d: -f1); b=$(grep -n '^backend  |' <<<"$logs" | head -1 | cut -d: -f1)
[ -n "$m" ] && [ -n "$b" ] && [ "$m" -lt "$b" ] || fail 'the backend started before the migrations finished'
if grep -Eiq 'Redis unavailable|failing open|degrading to per-process' <<<"$logs"; then fail 'a Redis consumer fell back'; fi

[ "$(docker exec $n stat -c '%a %u' /data/secrets/lite.env)" = '600 0' ] || fail 'secrets file is not 0600 root'
[ "$(docker exec $n stat -c '%a %u' /data/secrets)" = '700 0' ] || fail 'secrets dir is not 0700 root'
[ "$(docker exec $n grep -cE '^(JWT_SECRET|JWT_REFRESH_SECRET|GOOGLE_TOKEN_ENCRYPTION_KEY|POSTGRES_PASSWORD)=[0-9a-f]{48,}$' /data/secrets/lite.env)" = 4 ] || fail 'secrets file content'
if docker exec -u 1001 $n cat /data/secrets/lite.env >/dev/null 2>&1; then fail 'the app user can read the secrets file'; fi
[ "$(docker exec $n stat -c '%u %a' /data/postgres)" = '999 700' ] || fail 'PGDATA ownership'
SECRETS_SHA=$(docker exec $n sha256sum /data/secrets/lite.env | cut -d' ' -f1)

# Who runs what (no ps in the image: read /proc).
procs=$(docker exec $n bash -c 'for p in /proc/[0-9]*; do u=$(awk "/^Uid:/{print \$2}" $p/status 2>/dev/null); c=$(tr "\0" " " < $p/cmdline 2>/dev/null | cut -c1-80); [ -n "$c" ] && echo "$u $c"; done')
grep -Eq '^999 postgres' <<<"$procs" || fail "postgres is not uid 999: $procs"
# (Next renames its process to "next-server (vX)")
for s in '[^ ]*node dist/server\.js' 'next-server' '[^ ]*node dist/lite/proxy\.js'; do grep -Eq "^1001 $s" <<<"$procs" || fail "$s is not uid 1001: $procs"; done
grep -Eq '^0 node /app/backend/dist/lite/supervisor\.js' <<<"$procs" || fail "supervisor: $procs"
if grep -Eq '^0 ([^ ]*node (dist/server|server|dist/lite/proxy)\.js|next-server)' <<<"$procs"; then fail "a Node service runs as root: $procs"; fi

# Listening sockets: only :8080 on a non-loopback address (IPv4 127.0.0.1 = 0100007F, IPv6 ::1).
listeners=$(docker exec $n bash -c 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null; true' | awk '$4=="0A"{print $2}')
for l in $listeners; do
  addr=${l%:*}; port=$((16#${l##*:}))
  case "$addr" in 0100007F|00000000000000000000000001000000) continue ;; esac
  [ "$port" = 8080 ] || fail "port $port listens on a non-loopback address ($addr)"
done
for p in 4000 3000 5432; do grep -qi ":$(printf '%04X' $p)\$" <<<"$listeners" || fail "nothing listens on $p"; done
echo 'boot: secrets 0600, migrations before the server, uid 999/1001, only :8080 public'

[ "$(api GET /api/health)" = 200 ] || fail "health $(body)"
[ "$(json redis)" = connected ] && [ "$(json db)" = connected ] || fail "health payload $(body)"

# ── 2. first admin ──────────────────────────────────────────────────────────
[ "$(api POST /api/auth/register -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"firstName\":\"Smoke\"}")" = 201 ] || fail "register: $(body)"
[ "$(api POST /api/auth/login -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}")" = 200 ] || fail "login: $(body)"
TOKEN=$(json data.accessToken); [ -n "$TOKEN" ] || fail 'no access token'
[ "$(api GET /api/auth/me -H "authorization: Bearer $TOKEN")" = 200 ] || fail "me: $(body)"
grep -q '"role":"ADMIN"' /tmp/$n.body || fail "the configured admin email is not ADMIN: $(body)"
echo 'auth: first admin registered, logged in, role ADMIN'

[ "$(api GET /api/crossmodel/instance/setup -H "authorization: Bearer $TOKEN")" = 200 ] || fail "setup: $(body)"
grep -q '"key":"digby_lite"' /tmp/$n.body || fail 'setup checklist has no Digby Lite row'
grep -Eq '"key":"coding_sandbox","label":"[^"]*","group":"coding","state":"off"' /tmp/$n.body || fail "coding sandbox is not off: $(body | head -c 600)"
[ "$(api POST /api/crossmodel/coding/projects -H "authorization: Bearer $TOKEN" -d '{"name":"x","repoUrl":"https://example.com/x.git"}')" = 503 ] || fail "coding import did not answer 503: $(body)"
[ "$(json code)" = LITE_UNAVAILABLE ] || fail "coding refusal: $(body)"
echo 'ui: setup checklist reports Lite, coding answers 503 LITE_UNAVAILABLE'

# ── 3. Redis-backed paths on the in-process store ───────────────────────────
limit_left() { curl -sS -D - -o /tmp/$n.body -X POST "http://127.0.0.1:$PORT/api/auth/login" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$1\"}" | tr -d '\r' | awk -F': ' 'tolower($1)=="ratelimit-remaining"{print $2}'; }
r1=$(limit_left wrong-0)
locked=''
for i in 1 2 3 4 5 6 7; do
  code=$(api POST /api/auth/login -d "{\"email\":\"$EMAIL\",\"password\":\"wrong-$i\"}")
  if [ "$code" = 429 ]; then locked=$i; break; fi
  [ "$code" = 401 ] || fail "wrong password $i answered $code: $(body)"
done
# Failures count (401); from the 4th the account cools down 2^(n-4) s, so the
# next attempt is refused (429). A store that errored would FAIL OPEN: no 429.
[ -n "$locked" ] && [ "$locked" -ge 4 ] || fail "no lockout after repeated failures (the store failed open?): $(body)"
grep -Eq 'Too many failed (login|sign-in) attempts' /tmp/$n.body || fail "lockout message: $(body)"
wait_s=$(body | sed -n 's/.*Try again in \([0-9]*\) seconds\?.*/\1/p'); wait_s=${wait_s:-1}
r2=$(limit_left wrong-x)
[ -n "$r1" ] && [ -n "$r2" ] && [ "$r2" -lt "$r1" ] || fail "the auth rate limiter does not count ($r1 -> $r2)"
sleep $((wait_s + 2)) # the cooldown key's TTL expires
[ "$(api POST /api/auth/login -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}")" = 200 ] || fail "login after the cooldown: $(body)"
echo "redis: login lockout fired (attempt $((locked + 1))) and expired after ${wait_s}s; auth limiter counted $r1 -> $r2"

# ── 4. restart ──────────────────────────────────────────────────────────────
docker restart -t 60 $n >/dev/null
PORT=$(docker port $n 8080/tcp | sed -n '1s/.*://p') # a random host port can change across a restart
wait_healthy
[ "$(docker exec $n sha256sum /data/secrets/lite.env | cut -d' ' -f1)" = "$SECRETS_SHA" ] || fail 'secrets changed across a restart'
[ "$(api GET /api/auth/me -H "authorization: Bearer $TOKEN")" = 200 ] || fail "the pre-restart token no longer verifies: $(body)"
logs=$(docker logs $n 2>&1) # captured first: `docker logs | grep -q` would SIGPIPE under pipefail
grep -q 'No pending migrations to apply' <<<"$logs" || fail 'migrations re-ran or did not run on restart'
echo 'restart: secrets reused, old token valid, data kept'

# ── 5. clean stop ───────────────────────────────────────────────────────────
docker stop -t 60 $n >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' $n)" = 0 ] || fail "exit code $(docker inspect -f '{{.State.ExitCode}}' $n)"
logs=$(docker logs $n 2>&1 | tail -40)
grep -q 'database system is shut down' <<<"$logs" || fail 'PostgreSQL did not shut down cleanly'
echo 'stop: exit 0, PostgreSQL shut down cleanly'
echo "digby-lite smoke: ok ($(docker image inspect -f '{{.Size}}' "$IMG" | awk '{printf "%.0f MB", $1/1e6}'))"
