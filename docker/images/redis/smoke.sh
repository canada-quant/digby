#!/usr/bin/env bash
# Smoke test for digby-redis. Usage: smoke.sh <image> [legacy-image]
# UPGRADE: a /data volume written by the image this replaces (redis:7-alpine,
# Redis 7.4: RDB v12 base + incr AOF) loads unchanged, with the stack's exact
# command; the server runs as uid 999.
set -euo pipefail
IMG=${1:?image}; LEGACY=${2:-redis:7-alpine}
n=digby-redis-smoke-$$; v=$n-data
CMD=(redis-server --appendonly yes --maxmemory 256mb --maxmemory-policy allkeys-lru)
cleanup() { docker rm -f $n-old $n-new >/dev/null 2>&1 || true; docker volume rm $v >/dev/null 2>&1 || true; }
trap cleanup EXIT
ready() { for _ in $(seq 1 30); do docker exec "$1" redis-cli ping >/dev/null 2>&1 && return 0; sleep 1; done; docker logs "$1"; return 1; }
docker run -d --name $n-old -v $v:/data "$LEGACY" "${CMD[@]}" >/dev/null
ready $n-old
docker exec $n-old sh -c 'redis-cli set k1 v1 >/dev/null; redis-cli hset h f2 b >/dev/null; redis-cli rpush l x y z >/dev/null; redis-cli xadd s "*" f v >/dev/null; redis-cli set ttlkey t EX 3600 >/dev/null; redis-cli bgrewriteaof >/dev/null; sleep 2; redis-cli set after-rewrite yes >/dev/null'
docker stop $n-old >/dev/null
docker run -d --name $n-new -v $v:/data "$IMG" "${CMD[@]}" >/dev/null
ready $n-new
c() { docker exec $n-new redis-cli "$@"; }
[ "$(c dbsize)" = 6 ] && [ "$(c get k1)" = v1 ] && [ "$(c hget h f2)" = b ] && [ "$(c llen l)" = 3 ] && [ "$(c xlen s)" = 1 ] && [ "$(c get after-rewrite)" = yes ] || { echo 'data not loaded intact'; c keys '*'; exit 1; }
[ "$(c ttl ttlkey)" -gt 3000 ] || { echo 'ttl lost'; exit 1; }
[ "$(docker exec $n-new sh -c 'grep ^Uid /proc/1/status' | awk '{print $2}')" = 999 ] || { echo 'server not uid 999'; exit 1; }
echo "upgrade from $LEGACY: ok ($(docker exec $n-new redis-server --version | awk '{print $3}'))"

# NETWORK CLIENT: another container reaches the server over the network with no
# password, as the backend and worker do (compose network / Kubernetes Service).
# A server in protected mode answers loopback but drops this client.
net=$n-net
docker network create $net >/dev/null
trap 'cleanup; docker rm -f $n-net-srv $n-net-cli >/dev/null 2>&1 || true; docker network rm $net >/dev/null 2>&1 || true' EXIT
docker run -d --name $n-net-srv --network $net "$IMG" "${CMD[@]}" >/dev/null
ready $n-net-srv
out=$(docker run --rm --name $n-net-cli --network $net --entrypoint redis-cli "$IMG" -h $n-net-srv ping 2>&1 || true)
[ "$out" = PONG ] || { echo "network client refused (protected mode?): $out"; docker logs $n-net-srv; exit 1; }
[ "$(docker exec $n-net-srv redis-cli config get protected-mode | tail -1)" = no ] || { echo 'protected-mode is not off by default'; exit 1; }
echo "network client: ok (protected-mode off by default)"
