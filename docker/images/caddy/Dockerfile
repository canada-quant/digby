# syntax=docker/dockerfile:1
#
# digby-caddy — the edge proxy, built from Caddy's source by Digby (replaces
# caddy:2-alpine). Stock Caddy modules only — the Caddyfile uses plain
# reverse_proxy / header / path matchers, and automatic HTTPS works the same
# when an operator puts a domain in place of :8080. Same paths as the image it
# replaces: /etc/caddy/Caddyfile, data in /data (certificates), config in
# /config, so the existing digby_caddy_data volume is reused as-is.
ARG GO_BUILD_IMAGE=golang:1.26-bookworm
ARG DEBIAN_BASE=debian:bookworm-slim

FROM ${GO_BUILD_IMAGE} AS build
ARG CADDY_VERSION=v2.11.9
# Optional build secret `extra_ca` (TLS-inspecting proxy), build stage only.
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    # A one-file main module (the way Caddy's own builds do it) so the binary
    # reports its real version: stock modules only, nothing added.
    mkdir -p /build && cd /build; \
    printf '%s\n' 'package main' '' 'import (' '	caddycmd "github.com/caddyserver/caddy/v2/cmd"' '	_ "github.com/caddyserver/caddy/v2/modules/standard"' ')' '' 'func main() { caddycmd.Main() }' > main.go; \
    go mod init digby/caddy; \
    go get "github.com/caddyserver/caddy/v2@${CADDY_VERSION}"; \
    go mod tidy; \
    CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/caddy .; \
    /out/caddy version

FROM ${DEBIAN_BASE}
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates media-types; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /etc/caddy /data /config /srv
COPY --from=build /out/caddy /usr/bin/caddy
ENV XDG_CONFIG_HOME=/config XDG_DATA_HOME=/data
VOLUME /data /config
EXPOSE 8080 80 443 443/udp
WORKDIR /srv
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
