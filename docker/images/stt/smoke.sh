#!/usr/bin/env bash
# Smoke test for digby-stt. Usage: smoke.sh <image>
# The server loads the baked-in models and answers the OpenAI-shape route the
# backend calls (POST /v1/audio/transcriptions, multipart) with HTTP 200 —
# using a generated 1 s WAV, with NO network access for the container.
#
# Diarization (CHAT-13): GET /v1/audio/capabilities reports it enabled, a
# diarize=true request answers the speaker-segment JSON, and — when the host
# can fetch parakeet's own two-voice test clip (pinned by commit + sha256) —
# that clip comes back as exactly two speakers alternating A, B, A, B. The
# clustering itself is unit-tested offline during the image build (go test).
set -euo pipefail
IMG=${1:?image}
n=digby-stt-smoke-$$; port=${SMOKE_PORT:-15092}; net=$n-net
PARAKEET_COMMIT=ad88abbf50d3b5a14b140663d41e82ffcd782d5a
CLIP_URL=https://raw.githubusercontent.com/achetronic/parakeet/$PARAKEET_COMMIT/testdata/diarization/2-speakers.wav
CLIP_SHA256=e292e4efc5584a3b023f08da0ef404f17cd91af7fc79b38b8d9de1fe1f1eb460
out=$(mktemp); clip=$(mktemp --suffix=.wav)
cleanup() { docker rm -f $n >/dev/null 2>&1 || true; docker network rm $net >/dev/null 2>&1 || true; rm -f "$wav" "$out" "$clip"; }
wav=$(mktemp --suffix=.wav); trap cleanup EXIT
python3 - "$wav" <<'PY'
import math, struct, sys, wave
w = wave.open(sys.argv[1], 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
w.writeframes(b''.join(struct.pack('<h', int(3000*math.sin(2*math.pi*440*i/16000))) for i in range(16000))); w.close()
PY
docker run -d --name $n -p 127.0.0.1:$port:5092 "$IMG" >/dev/null
for _ in $(seq 1 90); do
  code=$(curl -s -o "$out" -w '%{http_code}' -H 'Authorization: Bearer smoke' \
    -F "file=@$wav;type=audio/wav" -F model=whisper-1 -F response_format=text \
    "http://127.0.0.1:$port/v1/audio/transcriptions" || true)
  [ "$code" = 200 ] && break; sleep 2
done
[ "$code" = 200 ] || { echo "transcription returned $code"; docker logs $n | tail -30; exit 1; }
echo "stt: ok (HTTP 200, transcript: '$(head -c 80 "$out")')"

# ── diarization ──────────────────────────────────────────────────────────────
code=$(curl -s -o "$out" -w '%{http_code}' -H 'Authorization: Bearer smoke' "http://127.0.0.1:$port/v1/audio/capabilities")
[ "$code" = 200 ] || { echo "capabilities returned $code"; exit 1; }
python3 - "$out" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))["diarization"]
assert d["enabled"] is True and d["method"] == "embedding-clustering", d
assert "num_speakers" in d["hints"], d
PY
echo "stt: diarization advertised ($(head -c 160 "$out"))"

code=$(curl -s -o "$out" -w '%{http_code}' -H 'Authorization: Bearer smoke' \
  -F "file=@$wav;type=audio/wav" -F diarize=true -F num_speakers=2 \
  "http://127.0.0.1:$port/v1/audio/transcriptions")
[ "$code" = 200 ] || { echo "diarize=true returned $code: $(head -c 300 "$out")"; docker logs $n | tail -30; exit 1; }
python3 - "$out" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert isinstance(d["speakers"], list) and isinstance(d["segments"], list) and isinstance(d["turns"], list), d
for s in d["segments"]:
    assert set(s) == {"speaker", "start", "end", "text"} and s["speaker"].startswith("S"), s
PY
code=$(curl -s -o "$out" -w '%{http_code}' -H 'Authorization: Bearer smoke' \
  -F "file=@$wav;type=audio/wav" -F diarize=true -F num_speakers=99 \
  "http://127.0.0.1:$port/v1/audio/transcriptions")
[ "$code" = 400 ] || { echo "num_speakers=99 should be a 400, got $code"; exit 1; }
echo "stt: diarize=true answers speaker segments; bad hints are 400"

if curl -fsSL --max-time 60 -o "$clip" "$CLIP_URL" && echo "$CLIP_SHA256  $clip" | sha256sum -c - >/dev/null 2>&1; then
  code=$(curl -s -o "$out" -w '%{http_code}' -H 'Authorization: Bearer smoke' --max-time 600 \
    -F "file=@$clip;type=audio/wav" -F diarize=true \
    "http://127.0.0.1:$port/v1/audio/transcriptions")
  [ "$code" = 200 ] || { echo "two-voice diarization returned $code"; docker logs $n | tail -30; exit 1; }
  # Asserted on `turns` (who spoke when, straight from the diarizer) so the
  # check does not depend on how much of each voice the ASR transcribes.
  python3 - "$out" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d["speakers"] == ["S1", "S2"], d["speakers"]
def who(t):
    hits = [s["speaker"] for s in d["turns"] if s["start"] - 0.5 <= t <= s["end"] + 0.5]
    assert hits, f"no turn near {t}s: {d['turns']}"
    return hits[0]
a, b = who(7), who(22)
assert a != b and who(37) == a and who(52) == b, [who(7), who(22), who(37), who(52)]
for seg in d["segments"]:
    assert seg["speaker"] == who((seg["start"] + seg["end"]) / 2), seg
print("stt: two-voice clip -> " + ", ".join(f'{s["speaker"]} {s["start"]:.1f}-{s["end"]:.1f}' for s in d["turns"]))
PY
else
  echo "stt: two-voice clip not reachable from this host; skipped the accuracy check (clustering is unit-tested in the build)"
fi
