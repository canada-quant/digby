#!/usr/bin/env bash
# Smoke test for digby-docker-socket-proxy. Usage: smoke.sh <image>
# With the flags docker-compose.selfhost.yml sets, every call Digby's coding
# sandboxes make works — including `docker exec` (an HTTP upgrade carrying a
# body), stdin, exit codes and `docker cp` — and everything else is refused.
set -euo pipefail
IMG=${1:?image}
n=digby-dsp-smoke-$$; port=${SMOKE_PORT:-23750}; H=tcp://127.0.0.1:$port
cleanup() { docker rm -f $n >/dev/null 2>&1 || true; docker -H "$H" rm -f $n-sbx >/dev/null 2>&1 || docker rm -f $n-sbx >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --name $n -p 127.0.0.1:$port:2375 -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -e CONTAINERS=1 -e EXEC=1 -e IMAGES=1 -e INFO=1 -e POST=1 \
  -e NETWORKS=0 -e VOLUMES=0 -e SWARM=0 -e SYSTEM=0 -e SECRETS=0 -e CONFIGS=0 -e PLUGINS=0 -e NODES=0 "$IMG" >/dev/null
for _ in $(seq 1 20); do docker -H "$H" version >/dev/null 2>&1 && break; sleep 0.5; done
must()    { "$@" >/dev/null 2>&1 || { echo "expected ALLOW: $*"; exit 1; }; }
mustnot() { if "$@" >/dev/null 2>&1; then echo "expected DENY: $*"; exit 1; fi; }
must docker -H "$H" info
must docker -H "$H" run -d --name $n-sbx ${SMOKE_RUNNER_IMAGE:-debian:bookworm-slim} sleep 120
[ "$(docker -H "$H" exec $n-sbx sh -c 'echo out')" = out ] || { echo 'exec output'; exit 1; }
[ "$(echo piped | docker -H "$H" exec -i $n-sbx cat)" = piped ] || { echo 'exec stdin'; exit 1; }
set +e; docker -H "$H" exec $n-sbx sh -c 'exit 7'; rc=$?; set -e; [ $rc = 7 ] || { echo "exec exit code $rc"; exit 1; }
f=$(mktemp); echo payload > "$f"; must docker -H "$H" cp "$f" $n-sbx:/tmp/p; rm -f "$f"
[ "$(docker -H "$H" exec $n-sbx cat /tmp/p)" = payload ] || { echo 'cp'; exit 1; }
must docker -H "$H" update --memory 256m --memory-swap 256m $n-sbx
must docker -H "$H" restart -t 1 $n-sbx
mustnot docker -H "$H" network ls
mustnot docker -H "$H" volume ls
mustnot docker -H "$H" system df
mustnot docker -H "$H" swarm init
must docker -H "$H" rm -f $n-sbx
echo "socket proxy ACL: ok"
