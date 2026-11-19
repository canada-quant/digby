#!/usr/bin/env bash
# Smoke test for digby-caddy. Usage: smoke.sh <image> <path-to-Caddyfile>
# The repo's own Caddyfile validates and is served on :8080 (the upstreams are
# absent here, so a proxied path answers 502 — proof the config is live).
set -euo pipefail
IMG=${1:?image}; CF=$(cd "$(dirname "${2:?Caddyfile}")" && pwd)/$(basename "$2")
n=digby-caddy-smoke-$$; port=${SMOKE_PORT:-18081}
trap 'docker rm -f $n >/dev/null 2>&1 || true' EXIT
docker run --rm -v "$CF":/etc/caddy/Caddyfile:ro "$IMG" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker run -d --name $n -v "$CF":/etc/caddy/Caddyfile:ro -p 127.0.0.1:$port:8080 "$IMG" >/dev/null
for _ in $(seq 1 20); do code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/health" || true); [ "$code" = 502 ] && break; sleep 0.5; done
[ "$code" = 502 ] || { echo "expected 502 from an absent upstream, got $code"; docker logs $n; exit 1; }
echo "caddy: ok ($(docker run --rm "$IMG" caddy version | awk '{print $1}'))"
