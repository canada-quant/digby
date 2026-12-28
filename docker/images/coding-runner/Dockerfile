# syntax=docker/dockerfile:1
#
# digby-coding-runner — the coding-session sandbox, built by Digby (no
# third-party application image). Drop-in for node:20, the default
# CODING_RUNNER_IMAGE (backend/src/modules/digby/coding/container.service.ts)
# and, through it, the shared dev container's image (dev-container.service.ts):
#   - Debian 12 (bookworm), like node:20;
#   - the same packages node:20 adds to Debian (its buildpack-deps:bookworm
#     layers: git, openssh-client, curl, procps, python3, gcc/g++/make and the
#     -dev libraries native modules build against, ...), so anything a repo's
#     own commands use from node:20 is here too;
#   - Node.js 20 from the nodejs.org release tarball, sha256-pinned, plus the
#     yarn 1 and corepack node:20 ships;
#   - netcat-openbsd, which the dev container's tssh helper needs (node:20 has
#     none, so its boot script installs it at run time);
#   - the coding agent's language servers (typescript-language-server with a
#     bundled TypeScript, and pyright-langserver), sha512-pinned npm tarballs —
#     node:20 has none, and on it the lsp_* tools are not offered at all
#     (backend/src/modules/digby/coding/lsp/availability.ts);
#   - a data-analysis set for the chat code interpreter (run_python —
#     backend/src/modules/digby/code-interpreter.ts, whose sandbox runs THIS
#     image with no network: coding/chat-python-sandbox.ts): numpy, pandas,
#     matplotlib, openpyxl and pyarrow, every wheel sha256-pinned in
#     data-requirements.txt and installed with `pip --require-hashes` in a
#     build stage (pip never reaches this image). Ported from public
#     canada-quant/digby b0e2d93 / #106 — so publishing this one image turns on
#     both the lsp_* tools and run_python;
#   - the LOCAL video-generation model SEAT (docs/CODING_RUNNER_IMAGE.md §
#     "The video-generation model seat"): digby-video-serve, an
#     OpenAI-Videos-API server (stdlib-only) the Video generator seat's LOCAL
#     leg reaches at DIGBY_VIDEO_LOCAL_URL — free/local ONLY, no provider key,
#     no paid path. The multi-GB weights and torch are deliberately NOT in the
#     image: digby-video-install is the operator's explicit opt-in local action
#     (an Apache-2.0 model from Hugging Face; until it runs, every submit
#     answers an honest 503 "not installed" and the seat chain falls through).
#     OFF by default: nothing here changes behavior until
#     DIGBY_VIDEO_LOCAL_URL names a server.
#
# Users: the harness creates session containers with --user 1001:1001 and adds
# the uid-1001 passwd row as root (session-user-row.ts); the shared dev container
# runs its boot script as the image's DEFAULT user and needs root for it. So the
# default user stays root, as in node:20, and node (uid/gid 1000) exists as in
# node:20. The uid-1001 row is baked in too (the same row the harness adds; its
# getent guard makes that a no-op here).
ARG DEBIAN_BASE=debian:bookworm-slim

# ── pydata: the chat code interpreter's hash-pinned Python libraries ─────────
# pip runs here only: `--require-hashes` refuses any file whose sha256 is not in
# data-requirements.txt, `--only-binary=:all:` never builds from source and
# `--no-deps` never pulls an unlisted package (the file lists the whole
# dependency closure). The final image copies the installed tree.
FROM ${DEBIAN_BASE} AS pydata
COPY data-requirements.txt /tmp/data-requirements.txt
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates python3 python3-pip; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    python3 -m pip install --no-cache-dir --disable-pip-version-check --break-system-packages \
      --cert /etc/ssl/certs/ca-certificates.crt \
      --require-hashes --only-binary=:all: --no-deps \
      --target /opt/digby-pydata -r /tmp/data-requirements.txt; \
    rm -rf /var/lib/apt/lists/*

FROM ${DEBIAN_BASE}

ARG NODE_VERSION=24.22.3
# sha256 from https://nodejs.org/dist/v24.22.3/SHASUMS256.txt (the release's own list).
ARG NODE_SHA256_X64=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb
ARG NODE_SHA256_ARM64=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c
ARG YARN_VERSION=1.22.22
# sha512 = the npm registry's published dist.integrity for yarn@1.22.22
# (`npm view yarn@1.22.22 dist.integrity`, base64 → hex). Its files are
# byte-identical to node:24's /opt/yarn-v1.22.22.
ARG YARN_SHA512=a6b2f7906b721bba3d67d4aff083df04dad64c399707841b7acf00f6b133b7ac24255f2652fa22ae3534329dc6180534e98d17432037ff6fd140556e2bb3137e

# The image's own revision. Bump it on ANY change to this directory: the
# production tag is node<NODE_VERSION>-r<DIGBY_RUNNER_REVISION> (image-tag.sh),
# container.service.ts DIGBY_CODING_RUNNER_IMAGE names exactly that tag, and
# coding/runner-image.test.ts fails when the two drift — so a changed image can
# never be switched on under the tag of an older push.
ARG DIGBY_RUNNER_REVISION=2

LABEL org.opencontainers.image.title="digby-coding-runner" \
      org.opencontainers.image.description="Digby coding-session sandbox (node:24 superset)" \
      ai.digby.runner.revision="${DIGBY_RUNNER_REVISION}"

ENV NODE_VERSION=${NODE_VERSION} \
    YARN_VERSION=${YARN_VERSION}

RUN set -eux; \
    groupadd --gid 1000 node; \
    useradd --uid 1000 --gid node --shell /bin/bash --create-home node; \
    groupadd --gid 1001 digby; \
    useradd --uid 1001 --gid digby --home-dir /tmp --no-create-home --shell /bin/bash --comment 'Digby session' digby

# Optional build secret `extra_ca`: a PEM bundle trusted DURING THE BUILD ONLY
# (building behind a TLS-inspecting proxy). It is removed before the layer is
# committed and never reaches the final image:
#   docker build --secret id=extra_ca,src=/path/to/ca.pem docker/images/coding-runner
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg netbase sq wget \
      git mercurial openssh-client subversion procps \
      autoconf automake bzip2 default-libmysqlclient-dev dpkg-dev file g++ gcc \
      imagemagick libbz2-dev libc6-dev libcurl4-openssl-dev libdb-dev libevent-dev \
      libffi-dev libgdbm-dev libglib2.0-dev libgmp-dev libjpeg-dev libkrb5-dev \
      liblzma-dev libmagickcore-dev libmagickwand-dev libmaxminddb-dev \
      libncurses5-dev libncursesw5-dev libpng-dev libpq-dev libreadline-dev \
      libsqlite3-dev libssl-dev libtool libwebp-dev libxml2-dev libxslt1-dev \
      libyaml-dev make patch unzip xz-utils zlib1g-dev \
      netcat-openbsd; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    case "$(dpkg --print-architecture)" in \
      amd64) node_arch=x64; node_sha=${NODE_SHA256_X64} ;; \
      arm64) node_arch=arm64; node_sha=${NODE_SHA256_ARM64} ;; \
      *) echo "no pinned Node.js build for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
    echo "${node_sha}  /tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; \
    ln -s /usr/local/bin/node /usr/local/bin/nodejs; \
    curl -fsSL -o /tmp/yarn.tgz "https://registry.npmjs.org/yarn/-/yarn-${YARN_VERSION}.tgz"; \
    echo "${YARN_SHA512}  /tmp/yarn.tgz" | sha512sum -c -; \
    mkdir -p "/opt/yarn-v${YARN_VERSION}"; \
    tar -xzf /tmp/yarn.tgz -C "/opt/yarn-v${YARN_VERSION}" --strip-components=1 --no-same-owner; \
    ln -s "/opt/yarn-v${YARN_VERSION}/bin/yarn" /usr/local/bin/yarn; \
    ln -s "/opt/yarn-v${YARN_VERSION}/bin/yarnpkg" /usr/local/bin/yarnpkg; \
    rm -f /tmp/node.tar.xz /tmp/yarn.tgz; \
    rm -f /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates --fresh >/dev/null; \
    rm -rf /var/lib/apt/lists/*; \
    node --version; npm --version; yarn --version

# Language servers for the coding agent's lsp_* tools (ENG-13,
# backend/src/modules/digby/coding/lsp/): typescript-language-server, the
# TypeScript it drives when a repository has no node_modules/typescript of its
# own, and pyright. npm registry tarballs, sha512-pinned like yarn above (the
# registry's dist.integrity, base64 → hex). None of the three has a runtime
# dependency (pyright's only one, fsevents, is macOS-only), so they unpack side
# by side under /opt/digby-lsp/node_modules, where the server's own module
# resolution finds the bundled TypeScript; only the two server binaries go on
# PATH. typescript-language-server stays on 5.x (6.x needs Node 22);
# TypeScript stays on 6.0 (7.x, the native port, ships no tsserver.js).
ARG TS_LS_VERSION=5.3.0
ARG TS_LS_SHA512=e69ba87f164780574062d7cda66c0202f82d698820f30ad49c7df49bb65edd0ba0b8877944d45a74a012a4ea720f14f251d005e751638537639ed2f0fc4b9671
ARG TYPESCRIPT_VERSION=6.0.3
ARG TYPESCRIPT_SHA512=cb64efbb14993c3c906a490544f6472859be28a56a222b1d83dfc26709bd7edbca5cb3fc3515a3dfcfce0e335baf8dd2b285ea36e022b047f519d0b1a9671d07
ARG PYRIGHT_VERSION=1.1.414
ARG PYRIGHT_SHA512=14f6596f9d637a90d7e1e3fb4c460378d16d984dd683092411c269bc7dff426512b23d04032dcb5eefb10784ff1560de8edb179427c5affadb5858f0bb0b97c3

RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    lsp=/opt/digby-lsp/node_modules; \
    fetch() { \
      curl -fsSL -o "/tmp/$1.tgz" "https://registry.npmjs.org/$1/-/$1-$2.tgz"; \
      echo "$3  /tmp/$1.tgz" | sha512sum -c -; \
      mkdir -p "$lsp/$1"; \
      tar -xzf "/tmp/$1.tgz" -C "$lsp/$1" --strip-components=1 --no-same-owner; \
      rm -f "/tmp/$1.tgz"; \
    }; \
    fetch typescript-language-server "${TS_LS_VERSION}" "${TS_LS_SHA512}"; \
    fetch typescript "${TYPESCRIPT_VERSION}" "${TYPESCRIPT_SHA512}"; \
    fetch pyright "${PYRIGHT_VERSION}" "${PYRIGHT_SHA512}"; \
    chmod 0755 "$lsp/typescript-language-server/lib/cli.mjs" "$lsp/pyright/langserver.index.js"; \
    ln -s "$lsp/typescript-language-server/lib/cli.mjs" /usr/local/bin/typescript-language-server; \
    ln -s "$lsp/pyright/langserver.index.js" /usr/local/bin/pyright-langserver; \
    rm -f /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates --fresh >/dev/null; \
    typescript-language-server --version; \
    test -f "$lsp/typescript/lib/tsserver.js"; \
    node -p "'pyright ' + require('$lsp/pyright/package.json').version"

# The data-analysis libraries (the pydata stage above), on Debian's python3 path
# through a .pth file so no Python version is hard-coded here. Smoke-tested by
# smoke.sh section 4 (imports, a chart, an xlsx and a parquet round trip under
# the chat sandbox's own container flags).
COPY --from=pydata /opt/digby-pydata /opt/digby-pydata
RUN set -eux; \
    site="$(python3 -c 'import site; print(site.getsitepackages()[0])')"; \
    mkdir -p "$site"; \
    echo /opt/digby-pydata > "$site/digby-pydata.pth"; \
    python3 -c 'import numpy, pandas, matplotlib, openpyxl, pyarrow, scipy, seaborn, statsmodels, pypdf, docx, xlrd, bs4, tabulate, PIL; print("pydata", numpy.__version__, pandas.__version__, scipy.__version__, matplotlib.__version__, seaborn.__version__, statsmodels.__version__, openpyxl.__version__, pyarrow.__version__, pypdf.__version__)'

# The LOCAL video-generation model seat (the runner image's free/local video
# path): the stdlib-only server + the opt-in installer on PATH, the render
# engine under the model dir the installer fills. Serving needs NO pip
# packages — the render subprocess runs in the installer's own venv — and the
# build-time selftest proves the contract (submit / poll / content / busy /
# animate refusal / oversize / thread-start recovery) with no network and no
# weights. The weights are NOT here: see digby-video-install (the operator's
# explicit opt-in local action).
COPY --chmod=0755 digby-video-serve digby-video-install /usr/local/bin/
COPY --chmod=0644 digby-video-engine.py /opt/digby-video/engine.py
ENV DIGBY_VIDEO_MODEL_DIR=/opt/digby-video
RUN set -eux; digby-video-serve --selftest

COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node"]
