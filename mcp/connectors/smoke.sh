#!/usr/bin/env bash
# Smoke test for the mcp-connectors image: start it with every connector
# enabled, then through /<name>/mcp list each connector's MCP tools (no provider
# call is made, so a fake provider token is enough), and check that a wrong key
# is refused and that an old hostname still reaches its connector.
#
#   mcp/connectors/smoke.sh <image>
set -euo pipefail

IMAGE=${1:?usage: smoke.sh <image>}
NAME=digby-mcp-connectors-smoke-$$
PORT=18800
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8000" \
  -e MCP_CONNECTORS=all \
  -e GITHUB_MCP_API_KEY=k-github -e GOOGLE_MCP_API_KEY=k-google -e SLACK_MCP_API_KEY=k-slack \
  -e ASANA_MCP_API_KEY=k-asana -e DISCORD_MCP_API_KEY=k-discord -e X_MCP_API_KEY=k-x \
  "$IMAGE" >/dev/null

for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
  sleep 0.5
done
health=$(curl -fsS "http://127.0.0.1:$PORT/health") || { docker logs "$NAME"; echo "FAIL: /health never answered"; exit 1; }
echo "health: $health"
[ "$health" = '{"ok":true,"connectors":["github","google","slack","asana","discord","x"]}' ] || { echo "FAIL: unexpected /health"; exit 1; }

list() { # list <connector> <key> <token-header> → prints the HTTP status, body to /tmp/body
  curl -s -o /tmp/body -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/$1/mcp" \
    -H "x-api-key: $2" -H "$3: fake-token" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
}

fail=0
for spec in github:x-github-token:github_list_repos google:x-google-token:gmail_list_messages \
            slack:x-slack-token:slack_list_channels asana:x-asana-token:asana_get_user \
            discord:x-discord-token:discord_get_bot_info x:x-x-token:x_get_user_profile; do
  IFS=: read -r n hdr tool <<<"$spec"
  code=$(list "$n" "k-$n" "$hdr")
  count=$(grep -o '"name":"[a-z0-9_]*"' /tmp/body | wc -l | tr -d ' ')
  if [ "$code" = 200 ] && grep -q "\"name\":\"$tool\"" /tmp/body; then echo "ok   $n: $count tools"; else echo "FAIL $n: HTTP $code"; head -c 300 /tmp/body; echo; fail=1; fi
  bad=$(list "$n" wrong "$hdr")
  [ "$bad" = 401 ] || { echo "FAIL $n: a wrong key got HTTP $bad, want 401"; fail=1; }
done

legacy=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Host: github-mcp:8000' "http://127.0.0.1:$PORT/mcp" -H 'content-type: application/json' -d '{}')
if [ "$legacy" = 401 ]; then echo "ok   legacy hostname github-mcp reaches the GitHub connector (its key check answered)"; else echo "FAIL legacy hostname: HTTP $legacy"; fail=1; fi

user=$(docker exec "$NAME" id -u)
if [ "$user" != 0 ]; then echo "ok   runs as uid $user"; else echo "FAIL: runs as root"; fail=1; fi

[ "$fail" = 0 ] || { docker logs "$NAME"; exit 1; }
echo "mcp-connectors smoke: PASS"
