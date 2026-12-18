# syntax=docker/dockerfile:1
#
# digby-stt — local speech-to-text, built by Digby from source (replaces
# ghcr.io/achetronic/parakeet). Same server, same API, same port, so the
# backend is unchanged: POST /v1/audio/transcriptions on :5092 (OpenAI-shape
# multipart; `model` is ignored and the baked-in model answers).
#
#   1. src     — the Apache-2.0 parakeet server, pinned to one commit.
#   2. models  — the ASR ONNX assets EXPORTED HERE from NVIDIA's official
#                parakeet-tdt-0.6b-v3 checkpoint with the project's own
#                export script (no prebuilt model image), plus the Silero VAD
#                model pinned by sha256. Weights are baked in: an air-gapped
#                host never downloads anything at run time.
#   3. speaker — the speaker-embedding model for diarization: 3D-Speaker
#                CAM++ (Apache-2.0, ONNX as published by sherpa-onnx), pinned
#                by URL + sha256 exactly like the VAD. Baked in, never fetched
#                at run time.
#   4. build   — the Go binary (cgo; ONNX Runtime is loaded at run time) with
#                Digby's speaker diarization compiled in: speakers/ (the
#                diarizer: VAD -> windows -> embeddings -> clustering ->
#                speaker per word), overlay/ (the diarize=true handler and
#                GET /v1/audio/capabilities) and patches/ (the few lines that
#                wire them into the server; the build fails if they stop
#                applying to a new PARAKEET_COMMIT). Their unit tests run here.
#   5. runtime — Debian + ffmpeg (audio decode) + ORT + models + binary.
#
# Diarization is off per request unless the caller sends diarize=true, so a
# request without it is answered exactly as before.
#
# The model export is the slow, heavy stage (PyTorch/NeMo, ~2.5 GB checkpoint);
# it is a BUILD cost only — the runtime image carries just the int8 assets.
ARG DEBIAN_BASE=debian:bookworm-slim
ARG GO_BUILD_IMAGE=golang:1.25-bookworm
ARG PY_EXPORT_IMAGE=python:3.12-slim-bookworm
ARG PARAKEET_REPO=https://github.com/achetronic/parakeet.git
ARG PARAKEET_COMMIT=ad88abbf50d3b5a14b140663d41e82ffcd782d5a
ARG ONNXRUNTIME_VERSION=1.25.1
# Pin PyTorch to 2.15.0: PyTorch 2.16+ removed torch.jit.script, which NeMo ASR export imports.
ARG TORCH_VERSION=2.15.0
ARG TORCHAUDIO_VERSION=2.11.1
ARG SILERO_VAD_VERSION=v6.2.1
ARG SILERO_VAD_SHA256=1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3
# 3D-Speaker CAM++ zh/en "common advanced" speaker embedding (Apache-2.0,
# modelscope iic/speech_campplus_sv_zh_en_16k-common_advanced), the ONNX export
# sherpa-onnx publishes. 28 MB, 192-dim. An air-gapped build host points the
# URL at its own mirror; the sha256 still has to match.
ARG SPEAKER_MODEL_URL=https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx
ARG SPEAKER_MODEL_SHA256=53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b

# ── 1. pinned source ─────────────────────────────────────────────────────────
FROM ${DEBIAN_BASE} AS src
ARG PARAKEET_REPO
ARG PARAKEET_COMMIT
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; apt-get install -y --no-install-recommends ca-certificates git; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    git init -q /src; \
    git -C /src fetch -q --depth 1 "${PARAKEET_REPO}" "${PARAKEET_COMMIT}"; \
    git -C /src checkout -q FETCH_HEAD; \
    test "$(git -C /src rev-parse HEAD)" = "${PARAKEET_COMMIT}"

# ── 2. models: export from the official NVIDIA checkpoint ───────────────────
FROM ${PY_EXPORT_IMAGE} AS models
ARG SILERO_VAD_VERSION
ARG SILERO_VAD_SHA256
ARG ONNXRUNTIME_VERSION
ARG TORCH_VERSION
ARG TORCHAUDIO_VERSION
COPY --from=src /src/export/asr /export/asr
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; apt-get install -y --no-install-recommends ca-certificates curl build-essential; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; export PIP_CERT=/etc/ssl/certs/ca-certificates.crt REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt; fi; \
    python -m venv /venv; \
    /venv/bin/pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu "torch==${TORCH_VERSION}" "torchaudio==${TORCHAUDIO_VERSION}"; \
    /venv/bin/pip install --no-cache-dir -r /export/asr/requirements.txt; \
    /venv/bin/python /export/asr/export.py --out /out/asr --device cpu; \
    mkdir -p /models/asr/int8 /models/vad; \
    cp /out/asr/encoder-local.int8.onnx /out/asr/decoder_joint-model.int8.onnx /out/asr/vocab.txt /out/asr/config.json /models/asr/int8/; \
    cp /out/asr/manifest.txt /models/asr/int8/ 2>/dev/null || true; \
    # Silero VAD (MIT) and the ONNX Runtime shared library both come from their
    # projects' own PyPI releases (mirrorable for an air-gapped build host);
    # the VAD file is checked against the same sha256 upstream pins.
    /venv/bin/pip download --no-deps --only-binary=:all: -d /wheels "silero-vad==${SILERO_VAD_VERSION#v}" "onnxruntime==${ONNXRUNTIME_VERSION}"; \
    /venv/bin/python -c "import zipfile,glob; zipfile.ZipFile(glob.glob('/wheels/silero_vad-*.whl')[0]).extract('silero_vad/data/silero_vad.onnx','/tmp/vad')"; \
    mv /tmp/vad/silero_vad/data/silero_vad.onnx /models/vad/silero_vad.onnx; \
    echo "${SILERO_VAD_SHA256}  /models/vad/silero_vad.onnx" | sha256sum -c -; \
    mkdir -p /ort/lib; \
    /venv/bin/python -c "import zipfile,glob,os; z=zipfile.ZipFile(glob.glob('/wheels/onnxruntime-*.whl')[0]); n=[x for x in z.namelist() if os.path.basename(x).startswith('libonnxruntime.so')][0]; open('/ort/lib/libonnxruntime.so','wb').write(z.read(n))"; \
    rm -rf /out /wheels /tmp/vad /root/.cache

# ── 3. speaker-embedding model (diarization) ────────────────────────────────
FROM ${DEBIAN_BASE} AS speaker
ARG SPEAKER_MODEL_URL
ARG SPEAKER_MODEL_SHA256
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; apt-get install -y --no-install-recommends ca-certificates curl; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    mkdir -p /models/speaker; \
    curl -fsSL --retry 3 -o /models/speaker/embedding.onnx "${SPEAKER_MODEL_URL}"; \
    echo "${SPEAKER_MODEL_SHA256}  /models/speaker/embedding.onnx" | sha256sum -c -

# ── 4. server binary ─────────────────────────────────────────────────────────
FROM ${GO_BUILD_IMAGE} AS build
# onnxruntime_go ships the ONNX Runtime C header and loads the library with
# dlopen at run time, so the build needs only cgo (no ORT tarball).
ENV CGO_ENABLED=1
WORKDIR /app
COPY --from=src /src/ ./
# Digby's diarization: only the .go files of speakers/ (its go.mod is for
# running the tests outside this tree), the server overlay, the wiring patch.
COPY speakers/*.go ./internal/speakers/
COPY overlay/ ./
COPY patches/ /tmp/digby-patches/
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    git apply --verbose /tmp/digby-patches/parakeet-speakers.patch; \
    go vet ./internal/speakers/ ./internal/server/; \
    go test ./internal/speakers/ ./internal/server/; \
    go build -trimpath -ldflags='-s -w' -o /out/parakeet .

# ── 5. runtime ───────────────────────────────────────────────────────────────
FROM ${DEBIAN_BASE}
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates ffmpeg; \
    rm -rf /var/lib/apt/lists/*
ENV LD_LIBRARY_PATH=/opt/onnxruntime/lib \
    ONNXRUNTIME_LIB=/opt/onnxruntime/lib/libonnxruntime.so \
    PARAKEET_PORT=5092 \
    PARAKEET_MODELS=/models \
    PARAKEET_MODEL_PRECISION=int8
COPY --from=models /ort/lib /opt/onnxruntime/lib
COPY --from=models /models /models
COPY --from=speaker /models/speaker /models/speaker
COPY --from=build /out/parakeet /app/parakeet
WORKDIR /app
EXPOSE 5092
ENTRYPOINT ["/app/parakeet"]
