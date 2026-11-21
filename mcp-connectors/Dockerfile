# mcp-connectors: every Digby MCP connector in one image and one process
# (docs/MCP_GATEWAY.md). Build from the REPOSITORY ROOT:
#
#   docker build -f mcp-connectors/Dockerfile -t digby-mcp-connectors .
#
# Each connector compiles in its own package with its own lockfile, exactly as
# its standalone image does, so type-checking is unchanged. The runtime ships
# their dist/ folders beside ONE production node_modules from
# mcp-connectors/package.json, which declares every connector's dependencies
# with the same ranges (src/deps.test.ts enforces that).

# ── build ────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /build

COPY github-mcp/package.json github-mcp/package-lock.json github-mcp/tsconfig.json github-mcp/
COPY google-mcp/package.json google-mcp/package-lock.json google-mcp/tsconfig.json google-mcp/
COPY slack-mcp/package.json slack-mcp/package-lock.json slack-mcp/tsconfig.json slack-mcp/
COPY asana-mcp/package.json asana-mcp/package-lock.json asana-mcp/tsconfig.json asana-mcp/
COPY discord-mcp/package.json discord-mcp/package-lock.json discord-mcp/tsconfig.json discord-mcp/
COPY x-mcp/package.json x-mcp/package-lock.json x-mcp/tsconfig.json x-mcp/
COPY mcp-connectors/package.json mcp-connectors/package-lock.json mcp-connectors/tsconfig.json mcp-connectors/
RUN for d in github-mcp google-mcp slack-mcp asana-mcp discord-mcp x-mcp mcp-connectors; do \
      (cd "$d" && npm ci --no-audit --no-fund) || exit 1; \
    done

COPY github-mcp/src github-mcp/src
COPY google-mcp/src google-mcp/src
COPY slack-mcp/src slack-mcp/src
COPY asana-mcp/src asana-mcp/src
COPY discord-mcp/src discord-mcp/src
COPY x-mcp/src x-mcp/src
COPY mcp-connectors/src mcp-connectors/src
RUN for d in github-mcp google-mcp slack-mcp asana-mcp discord-mcp x-mcp mcp-connectors; do \
      (cd "$d" && npm run build) || exit 1; \
    done

# ── runtime ──────────────────────────────────────────────────────────────────
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

# One node_modules at /app serves every package below it (Node resolves upward).
COPY mcp-connectors/package.json mcp-connectors/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# package.json beside each dist/ carries "type": "module".
COPY mcp-connectors/package.json mcp-connectors/package.json
COPY --from=build /build/mcp-connectors/dist mcp-connectors/dist
COPY github-mcp/package.json github-mcp/package.json
COPY --from=build /build/github-mcp/dist github-mcp/dist
COPY google-mcp/package.json google-mcp/package.json
COPY --from=build /build/google-mcp/dist google-mcp/dist
COPY slack-mcp/package.json slack-mcp/package.json
COPY --from=build /build/slack-mcp/dist slack-mcp/dist
COPY asana-mcp/package.json asana-mcp/package.json
COPY --from=build /build/asana-mcp/dist asana-mcp/dist
COPY discord-mcp/package.json discord-mcp/package.json
COPY --from=build /build/discord-mcp/dist discord-mcp/dist
COPY x-mcp/package.json x-mcp/package.json
COPY --from=build /build/x-mcp/dist x-mcp/dist

USER node
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8000/health >/dev/null || exit 1
ENTRYPOINT ["node", "mcp-connectors/dist/server.js"]
