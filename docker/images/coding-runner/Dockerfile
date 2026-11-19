# syntax=docker/dockerfile:1
#
# digby-coding-runner — the coding-session sandbox, built by Digby (no
# third-party application image). Drop-in for node:20, the default
# CODING_RUNNER_IMAGE (backend/src/modules/crossmodel/coding/container.service.ts)
# and, through it, the shared dev container's image (dev-container.service.ts):
#   - Debian 12 (bookworm), like node:20;
#   - the same packages node:20 adds to Debian (its buildpack-deps:bookworm
#     layers: git, openssh-client, curl, procps, python3, gcc/g++/make and the
#     -dev libraries native modules build against, ...), so anything a repo's
#     own commands use from node:20 is here too;
#   - Node.js 20 from the nodejs.org release tarball, sha256-pinned, plus the
#     yarn 1 and corepack node:20 ships;
#   - netcat-openbsd, which the dev container's tssh helper needs (node:20 has
#     none, so its boot script installs it at run time).
#
# Users: the harness creates session containers with --user 1001:1001 and adds
# the uid-1001 passwd row as root (session-user-row.ts); the shared dev container
# runs its boot script as the image's DEFAULT user and needs root for it. So the
# default user stays root, as in node:20, and node (uid/gid 1000) exists as in
# node:20. The uid-1001 row is baked in too (the same row the harness adds; its
# getent guard makes that a no-op here).
ARG DEBIAN_BASE=debian:bookworm-slim
FROM ${DEBIAN_BASE}

ARG NODE_VERSION=20.20.2
# sha256 from https://nodejs.org/dist/v20.20.2/SHASUMS256.txt (the release's own list).
ARG NODE_SHA256_X64=df770b2a6f130ed8627c9782c988fda9669fa23898329a61a871e32f965e007d
ARG NODE_SHA256_ARM64=73093db209e4e9e09dd7d15a47aeaab1b74833830df03efa5f942a1122c5fa71
ARG YARN_VERSION=1.22.22
# sha512 = the npm registry's published dist.integrity for yarn@1.22.22
# (`npm view yarn@1.22.22 dist.integrity`, base64 → hex). Its files are
# byte-identical to node:20's /opt/yarn-v1.22.22.
ARG YARN_SHA512=a6b2f7906b721bba3d67d4aff083df04dad64c399707841b7acf00f6b133b7ac24255f2652fa22ae3534329dc6180534e98d17432037ff6fd140556e2bb3137e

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

COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node"]
