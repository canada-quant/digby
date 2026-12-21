# mcp-connectors: every Digby MCP connector in one image and one process
# (docs/MCP_GATEWAY.md). Build from the REPOSITORY ROOT:
#
#   docker build -f mcp/connectors/Dockerfile -t digby-mcp-connectors .
#
# Each connector compiles in its own package with its own lockfile, exactly as
# its standalone image does, so type-checking is unchanged. The runtime ships
# their dist/ folders beside ONE production node_modules from
# mcp/connectors/package.json, which declares every connector's dependencies
# with the same ranges (src/deps.test.ts enforces that).

# ── build ────────────────────────────────────────────────────────────────────
FROM node:24-alpine AS build
WORKDIR /build

COPY mcp/servers/github/package.json mcp/servers/github/package-lock.json mcp/servers/github/tsconfig.json servers/github/
COPY mcp/servers/google/package.json mcp/servers/google/package-lock.json mcp/servers/google/tsconfig.json servers/google/
COPY mcp/servers/slack/package.json mcp/servers/slack/package-lock.json mcp/servers/slack/tsconfig.json servers/slack/
COPY mcp/servers/asana/package.json mcp/servers/asana/package-lock.json mcp/servers/asana/tsconfig.json servers/asana/
COPY mcp/servers/discord/package.json mcp/servers/discord/package-lock.json mcp/servers/discord/tsconfig.json servers/discord/
COPY mcp/servers/x/package.json mcp/servers/x/package-lock.json mcp/servers/x/tsconfig.json servers/x/
COPY mcp/connectors/package.json mcp/connectors/package-lock.json mcp/connectors/tsconfig.json connectors/
RUN for d in servers/github servers/google servers/slack servers/asana servers/discord servers/x connectors; do \
      (cd "$d" && npm ci --no-audit --no-fund) || exit 1; \
    done

COPY mcp/servers/github/src servers/github/src
COPY mcp/servers/google/src servers/google/src
COPY mcp/servers/slack/src servers/slack/src
COPY mcp/servers/asana/src servers/asana/src
COPY mcp/servers/discord/src servers/discord/src
COPY mcp/servers/x/src servers/x/src
COPY mcp/connectors/src connectors/src
RUN for d in servers/github servers/google servers/slack servers/asana servers/discord servers/x connectors; do \
      (cd "$d" && npm run build) || exit 1; \
    done

# ── runtime ──────────────────────────────────────────────────────────────────
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production

# One node_modules at /app serves every package below it (Node resolves upward).
COPY mcp/connectors/package.json mcp/connectors/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# package.json beside each dist/ carries "type": "module".
COPY mcp/connectors/package.json connectors/package.json
COPY --from=build /build/connectors/dist connectors/dist
COPY mcp/servers/github/package.json servers/github/package.json
COPY --from=build /build/servers/github/dist servers/github/dist
COPY mcp/servers/google/package.json servers/google/package.json
COPY --from=build /build/servers/google/dist servers/google/dist
COPY mcp/servers/slack/package.json servers/slack/package.json
COPY --from=build /build/servers/slack/dist servers/slack/dist
COPY mcp/servers/asana/package.json servers/asana/package.json
COPY --from=build /build/servers/asana/dist servers/asana/dist
COPY mcp/servers/discord/package.json servers/discord/package.json
COPY --from=build /build/servers/discord/dist servers/discord/dist
COPY mcp/servers/x/package.json servers/x/package.json
COPY --from=build /build/servers/x/dist servers/x/dist

USER node
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8000/health >/dev/null || exit 1
ENTRYPOINT ["node", "connectors/dist/server.js"]
