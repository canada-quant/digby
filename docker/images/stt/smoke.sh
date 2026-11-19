#!/usr/bin/env bash
# Smoke test for digby-stt. Usage: smoke.sh <image>
# The server loads the baked-in models and answers the OpenAI-shape route the
# backend calls (POST /v1/audio/transcriptions, multipart) with HTTP 200 —
# using a generated 1 s WAV, with NO network access for the container.
set -euo pipefail
IMG=${1:?image}
n=digby-stt-smoke-$$; port=${SMOKE_PORT:-15092}; net=$n-net
cleanup() { docker rm -f $n >/dev/null 2>&1 || true; docker network rm $net >/dev/null 2>&1 || true; rm -f "$wav"; }
wav=$(mktemp --suffix=.wav); trap cleanup EXIT
python3 - "$wav" <<'PY'
import math, struct, sys, wave
w = wave.open(sys.argv[1], 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
w.writeframes(b''.join(struct.pack('<h', int(3000*math.sin(2*math.pi*440*i/16000))) for i in range(16000))); w.close()
PY
docker run -d --name $n -p 127.0.0.1:$port:5092 "$IMG" >/dev/null
for _ in $(seq 1 90); do
  code=$(curl -s -o /tmp/stt-smoke.out -w '%{http_code}' -H 'Authorization: Bearer smoke' \
    -F "file=@$wav;type=audio/wav" -F model=whisper-1 -F response_format=text \
    "http://127.0.0.1:$port/v1/audio/transcriptions" || true)
  [ "$code" = 200 ] && break; sleep 2
done
[ "$code" = 200 ] || { echo "transcription returned $code"; docker logs $n | tail -30; exit 1; }
echo "stt: ok (HTTP 200, transcript: '$(head -c 80 /tmp/stt-smoke.out)')"
