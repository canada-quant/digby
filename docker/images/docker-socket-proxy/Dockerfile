# syntax=docker/dockerfile:1
#
# digby-docker-socket-proxy — Digby's own filtering proxy for the Docker
# socket (replaces tecnativa/docker-socket-proxy; same env-flag contract, so
# the compose files are unchanged). A small Go program (main.go) built into a
# static binary on an EMPTY base: the image holds nothing but this binary.
# The coding sandboxes reach the daemon only through it.
ARG GO_BUILD_IMAGE=golang:1.25-bookworm
FROM ${GO_BUILD_IMAGE} AS build
WORKDIR /src
COPY go.mod main.go main_test.go ./
RUN go vet ./... && go test ./... && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/docker-socket-proxy .

FROM scratch
COPY --from=build /out/docker-socket-proxy /docker-socket-proxy
# Section flags (1 = allowed). Unset flags default like the image this
# replaces: EVENTS, PING and VERSION on, everything else off.
EXPOSE 2375
# Runs as root: it must open the (root-owned) Docker socket mounted read-only.
ENTRYPOINT ["/docker-socket-proxy"]
