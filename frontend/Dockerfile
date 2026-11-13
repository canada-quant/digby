# syntax=docker/dockerfile:1
# Build stage
FROM node:20-alpine AS build

WORKDIR /app

ARG NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
# The public origin this instance claims for itself — canonical URLs, OG/Twitter
# cards, sitemap, JSON-LD (L2 decoupling, todo 3c01f38c). Baked at BUILD time by
# the static routes; unset = the shipped digby.ai origin, byte-for-byte.
ARG NEXT_PUBLIC_SITE_URL=
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
# Thinking stays hidden (2026-10-04, lib/reasoning-visibility.ts): '1' restores the reasoning rows at build time.
ARG NEXT_PUBLIC_HIDE_REASONING_DISABLED=
ENV NEXT_PUBLIC_HIDE_REASONING_DISABLED=$NEXT_PUBLIC_HIDE_REASONING_DISABLED
ARG NEXT_PUBLIC_MINIMAL_VIEW_DISABLED=
ENV NEXT_PUBLIC_MINIMAL_VIEW_DISABLED=$NEXT_PUBLIC_MINIMAL_VIEW_DISABLED
# Google Ads tag (2026-10-04, lib/google-ads.ts): '1' turns the site-wide tag + the Sign-up conversion off.
#
# DEFAULTS TO OFF (todo 9a3e82af, 2026-11-06). This image is the PUBLIC /
# Self-Hosted / Enterprise build, and those tiers must be ad-free: the ids baked
# in here are DIGBY'S OWN GA4 + Ads accounts, so a bare `docker build` used to
# compile a stranger's instance to report into our ad accounts. Only the hosted
# digby.ai deployment turns them back on, and it does so EXPLICITLY by passing
# an empty value through docker-compose.app.yml (empty !== '1', so the tag
# loads there). A self-host / published image passes '1' and gets no tag at all.
# Pinned by frontend/lib/ad-build-posture.test.ts.
ARG NEXT_PUBLIC_GOOGLE_ADS_TAG_DISABLED=1
ENV NEXT_PUBLIC_GOOGLE_ADS_TAG_DISABLED=$NEXT_PUBLIC_GOOGLE_ADS_TAG_DISABLED
# Google Analytics GA4 on the same tag (2026-10-06, ticket 4bb5fe23): '1' drops only the G-NK7XPHC7FE config.
ARG NEXT_PUBLIC_GOOGLE_ANALYTICS_DISABLED=1
ENV NEXT_PUBLIC_GOOGLE_ANALYTICS_DISABLED=$NEXT_PUBLIC_GOOGLE_ANALYTICS_DISABLED
# First-party visitor analytics (2026-10-07, lib/visitor-analytics.ts): '1' turns the web capture off (no visitor id, no requests).
ARG NEXT_PUBLIC_VISITOR_ANALYTICS_DISABLED=
ENV NEXT_PUBLIC_VISITOR_ANALYTICS_DISABLED=$NEXT_PUBLIC_VISITOR_ANALYTICS_DISABLED
# Client UI error capture (ticket d4e643a5, lib/client-error-reporter.ts): '1' installs no window.onerror /
# unhandledrejection listeners and posts nothing.
ARG NEXT_PUBLIC_CLIENT_ERROR_REPORT_DISABLED=
ENV NEXT_PUBLIC_CLIENT_ERROR_REPORT_DISABLED=$NEXT_PUBLIC_CLIENT_ERROR_REPORT_DISABLED
# Meta Pixel kill switch (2026-10-07, frontend/lib/meta-pixel.ts): =1 → no pixel, no browser events.
# DEFAULTS TO OFF for the same reason as the Google tag above (todo 9a3e82af):
# a public/Self-Hosted/Enterprise build must not ship Digby's pixel id.
ARG NEXT_PUBLIC_META_PIXEL_DISABLED=1
ENV NEXT_PUBLIC_META_PIXEL_DISABLED=$NEXT_PUBLIC_META_PIXEL_DISABLED
# Wall-of-text repair on the live render (2026-10-06, ticket 6ee7a779): '1' turns it off.
ARG NEXT_PUBLIC_MARKDOWN_WALL_REPAIR_DISABLED=
ENV NEXT_PUBLIC_MARKDOWN_WALL_REPAIR_DISABLED=$NEXT_PUBLIC_MARKDOWN_WALL_REPAIR_DISABLED
# Stream drops (2026-10-20): '1' = a guest's dropped answer is "send again" (no reconnect through
# /session/:id/stream, app/crossmodel/guest-reconnect.ts); no window 'online' resync; no stream_drop /
# stream_resume beacons (lib/stream-drop-beacon.ts).
ARG NEXT_PUBLIC_GUEST_STREAM_RECONNECT_DISABLED=
ENV NEXT_PUBLIC_GUEST_STREAM_RECONNECT_DISABLED=$NEXT_PUBLIC_GUEST_STREAM_RECONNECT_DISABLED
ARG NEXT_PUBLIC_ONLINE_RESYNC_DISABLED=
ENV NEXT_PUBLIC_ONLINE_RESYNC_DISABLED=$NEXT_PUBLIC_ONLINE_RESYNC_DISABLED
ARG NEXT_PUBLIC_STREAM_DROP_BEACON_DISABLED=
ENV NEXT_PUBLIC_STREAM_DROP_BEACON_DISABLED=$NEXT_PUBLIC_STREAM_DROP_BEACON_DISABLED
# Ghost composer toggle (2026-10-22, lib/ghost-composer.ts): '1' hides the signed-in Ghost toggle beside the composer
# (no "start this chat in ghost mode" on home, no flip on an open chat); the side-panel switch and the guest toggle stay.
ARG NEXT_PUBLIC_GHOST_COMPOSER_TOGGLE_DISABLED=
ENV NEXT_PUBLIC_GHOST_COMPOSER_TOGGLE_DISABLED=$NEXT_PUBLIC_GHOST_COMPOSER_TOGGLE_DISABLED
# Instance kind for the pre-rendered public site (2026-10-20, lib/site/instance.ts):
# unset / 'prod' = production; 'selfhost' hides the digby.ai desktop installers.
ARG DIGBY_INSTANCE=
ENV DIGBY_INSTANCE=$DIGBY_INSTANCE

# Shared branding core (2026-11-05, todo d2d32b57 — lib/branding/index.ts):
# a self-hosted operator rebrands by setting DIGBY_BRAND_* + DIGBY_BRANDING_DIR
# in .env; docker-compose.selfhost.yml forwards them here. They are read at
# BUILD time by the static routes (metadata, PWA manifest, login/site chrome),
# so a change needs `docker compose up -d --build frontend`. Asset FILES in the
# operator directory are served live at /branding/asset/* and can be swapped
# without a rebuild. Unset = the shipped Digby identity, byte-for-byte.
# L2 decoupling (todo 3c01f38c): the operator's OWN contact address for the
# login/chat-home footers and for /privacy and /terms.
# CONTRACT (corrected by the L2/R2–R7 review round 3; precision fix from its
# follow-up round): this key has a REQUEST-time half and a BUILD-time half, and
# only the first changes without a rebuild.
# REQUEST-time (no rebuild): the /privacy and /terms JSON-LD contact point and
# the footer address those pages render, read from the container environment
# per request. Their page-body operator sentence resolves at server start, so
# a changed value reaches it on the next server-process start (compose
# interpolates ${...} at container CREATION — edit .env, then `docker compose
# up -d frontend` to re-create; a bare `docker restart` keeps the old env).
# /help is force-dynamic but renders nothing from THIS key (it rebrands via
# DIGBY_BRAND_NAME).
# BUILD-time (needs `docker compose up -d --build frontend`): the login page,
# the chat-home footer and the pre-rendered marketing-site footer are
# statically prerendered — a fresh build of the exact tree confirms
# `○ /crossmodel (Static)` with the address baked into crossmodel.html — so a
# pulled image carries the value baked when the image was built. See
# lib/site/compose-env-contract.test.ts
# for the forwarding pin, and SELF_HOST.md's DIGBY_OPERATOR_CONTACT_EMAIL row.
# The ARG below is kept ONLY so a build-time default is expressible; unset =
# Cloud behaviour on Cloud, and on a self-host = no address is shown at all.
ARG DIGBY_OPERATOR_CONTACT_EMAIL=
ENV DIGBY_OPERATOR_CONTACT_EMAIL=$DIGBY_OPERATOR_CONTACT_EMAIL
ARG DIGBY_BRAND_NAME=
ENV DIGBY_BRAND_NAME=$DIGBY_BRAND_NAME
ARG DIGBY_BRAND_NAME_SHORT=
ENV DIGBY_BRAND_NAME_SHORT=$DIGBY_BRAND_NAME_SHORT
ARG DIGBY_BRAND_TAGLINE=
ENV DIGBY_BRAND_TAGLINE=$DIGBY_BRAND_TAGLINE
ARG DIGBY_BRAND_DESCRIPTION=
ENV DIGBY_BRAND_DESCRIPTION=$DIGBY_BRAND_DESCRIPTION
ARG DIGBY_BRAND_TITLE=
ENV DIGBY_BRAND_TITLE=$DIGBY_BRAND_TITLE
ARG DIGBY_BRAND_TITLE_SUFFIX=
ENV DIGBY_BRAND_TITLE_SUFFIX=$DIGBY_BRAND_TITLE_SUFFIX
ARG DIGBY_BRAND_LOGO_ALT=
ENV DIGBY_BRAND_LOGO_ALT=$DIGBY_BRAND_LOGO_ALT
ARG DIGBY_BRAND_LOGO=
ENV DIGBY_BRAND_LOGO=$DIGBY_BRAND_LOGO
ARG DIGBY_BRAND_LOGO_COMPACT=
ENV DIGBY_BRAND_LOGO_COMPACT=$DIGBY_BRAND_LOGO_COMPACT
ARG DIGBY_BRAND_LOGO_LIGHT=
ENV DIGBY_BRAND_LOGO_LIGHT=$DIGBY_BRAND_LOGO_LIGHT
ARG DIGBY_BRAND_LOGO_DARK=
ENV DIGBY_BRAND_LOGO_DARK=$DIGBY_BRAND_LOGO_DARK
ARG DIGBY_BRAND_SPINNER=
ENV DIGBY_BRAND_SPINNER=$DIGBY_BRAND_SPINNER
ARG DIGBY_BRAND_SPINNER_STATIC=
ENV DIGBY_BRAND_SPINNER_STATIC=$DIGBY_BRAND_SPINNER_STATIC
ARG DIGBY_BRAND_FAVICON_16=
ENV DIGBY_BRAND_FAVICON_16=$DIGBY_BRAND_FAVICON_16
ARG DIGBY_BRAND_FAVICON_32=
ENV DIGBY_BRAND_FAVICON_32=$DIGBY_BRAND_FAVICON_32
ARG DIGBY_BRAND_ICON_192=
ENV DIGBY_BRAND_ICON_192=$DIGBY_BRAND_ICON_192
ARG DIGBY_BRAND_ICON_512=
ENV DIGBY_BRAND_ICON_512=$DIGBY_BRAND_ICON_512
ARG DIGBY_BRAND_APPLE_TOUCH_ICON=
ENV DIGBY_BRAND_APPLE_TOUCH_ICON=$DIGBY_BRAND_APPLE_TOUCH_ICON
ARG DIGBY_BRAND_THEME_COLOR=
ENV DIGBY_BRAND_THEME_COLOR=$DIGBY_BRAND_THEME_COLOR
ARG DIGBY_BRAND_THEME_COLOR_DARK=
ENV DIGBY_BRAND_THEME_COLOR_DARK=$DIGBY_BRAND_THEME_COLOR_DARK
ARG DIGBY_BRAND_BACKGROUND_COLOR=
ENV DIGBY_BRAND_BACKGROUND_COLOR=$DIGBY_BRAND_BACKGROUND_COLOR
ARG DIGBY_BRAND_BACKGROUND_COLOR_DARK=
ENV DIGBY_BRAND_BACKGROUND_COLOR_DARK=$DIGBY_BRAND_BACKGROUND_COLOR_DARK
# The mounted operator asset directory (served live at /branding/asset/*).
ARG DIGBY_BRANDING_DIR=
ENV DIGBY_BRANDING_DIR=$DIGBY_BRANDING_DIR

COPY package*.json ./
# npm cache mount: package downloads persist across deploys on the box's
# builder (bounded by deploy-blue-green.sh's until=24h prune) — a lockfile
# change no longer means a full re-download.
RUN --mount=type=cache,id=npm-frontend,target=/root/.npm npm ci

# DEPLOY_SHA (2026-09-08 split-brain incident): busts the source layers on
# every deploy so BOTH web boxes rebuild from the same rsync'd source — a
# stale cached copy layer on one box served an OLD bundle whose chunk names
# the other box didn't have, and the ALB mixed them (unstyled pages, ~50% of
# asset requests 404). npm deps caching above is untouched (still fast).
#
# It is ALSO this bundle's source-revision provenance (ticket b37bf85f): the
# same ARG feeds NEXT_PUBLIC_DEPLOY_SHA (client error reports) and the
# org.opencontainers.image.revision label below, so "which commit built this
# image?" is answerable with `docker image inspect` and from /api/health.
# Self-host supplies it from docker-compose.selfhost.yml; the published images
# supply `github.sha`; a plain `docker build` leaves it 'dev' (no fake sha).
ARG DEPLOY_SHA=dev
ENV NEXT_PUBLIC_DEPLOY_SHA=$DEPLOY_SHA
LABEL org.opencontainers.image.revision=$DEPLOY_SHA \
      org.opencontainers.image.source=https://github.com/canada-quant/digby \
      org.opencontainers.image.title="digby-frontend"
COPY . .
# NO Next incremental-cache mount here (removed 2026-09-08): a per-box
# persistent .next/cache made chunk output box-dependent — the OTHER half of
# the split-brain. Determinism across boxes beats incremental build speed.
RUN npm run build

# ── L2 decoupling: a Self-Hosted image must not SHIP production installers ───
# (todo 3c01f38c; docs/SELFHOST_RELEASE_AUDIT_2026-11-10.md §1)
#
# The signed desktop apps and the two update feeds are DIGBY'S OWN artefacts:
# the apps sign into digby.ai, and each feed's `url` is an absolute
# https://digby.ai/... origin. `lib/site/instance.ts` already HIDES their links
# on a self-host, but the FILES still shipped — `COPY --from=build /app/public`
# below copies public/ wholesale, and frontend/.dockerignore excludes none of
# them, so /Digby.dmg, /Digby-Setup.exe, /DigbyAgent.pkg, /desktop-latest.json
# and /windows-latest.json answered on every operator's instance (a hidden link
# is not a removed file). A .dockerignore rule cannot express this — it is not
# conditional and would break the Cloud image.
#
# PRUNED HERE, IN THE BUILD STAGE, ON PURPOSE — and in TWO places:
#
#   1. `public/` — the tree the runtime stage copies explicitly.
#   2. `.next/standalone/**/public` — Next's output-file TRACER has already
#      copied public/ into the standalone bundle by now. lib/site/og.tsx does
#      `readFileSync(process.cwd(), 'public', …)`, a dynamic read the tracer
#      cannot resolve, so it conservatively drags the WHOLE tree in (~150 MB,
#      including every artifact below). The runtime stage's FIRST copy is
#      `COPY --from=build /app/.next/standalone ./`, and Docker COPY MERGES
#      directories — a later `COPY …/app/public ./public` cannot delete a file
#      that the traced copy has already put there. Pruning only `public/` was
#      therefore COSMETIC and left all six files in the pulled image.
#      (Found by independent review after the first merge; the behavioural
#      test now reproduces this layout and would catch a regression.)
#      next.config.ts also gains a `./public/**` trace exclusion, which stops
#      the wasted ~150 MB copy at the source — belt and braces, since the
#      documented rebuild path is a bare `docker build`.
#
# CONDITIONAL, so Cloud is untouched: docker-compose.app.yml (the hosted
# digby.ai deploy) passes no DIGBY_INSTANCE, so the test below is false there
# and the image is byte-for-byte unchanged. docker-compose.selfhost.yml passes
# DIGBY_INSTANCE=selfhost as a build arg (same ARG is already declared above for
# lib/site/instance.ts, so no new knob). Empty / 'prod' = production.
#
# ALL SIX artifacts are pruned, including digby-imessage-agent.tar.gz. An
# earlier revision kept that one, arguing it is a SOURCE tarball the self-host
# serves from its own origin (the Mac-agent one-liner in
# frontend/lib/instance-setup.ts). That is a real consequence: a self-hosted
# operator who wants the Your-Mac card's install one-liner to work must publish
# their own tarball at /digby-imessage-agent.tar.gz (NEXT_PUBLIC_IMESSAGE_* /
# their own build — see docs/SELF_HOST.md). The release-audit requirement names
# it explicitly, so the literal instruction wins; the trade-off is documented
# rather than silently decided in-lane.
RUN if [ -n "${DIGBY_INSTANCE:-}" ] && [ "${DIGBY_INSTANCE}" != "prod" ]; then \
      rm -f public/Digby.dmg \
            public/Digby-Setup.exe \
            public/DigbyAgent.pkg \
            public/digby-imessage-agent.tar.gz \
            public/desktop-latest.json \
            public/windows-latest.json; \
      rm -rf .next/standalone/public .next/standalone/*/public; \
    fi

# Production stage — uses Next.js standalone output (minimal footprint)
FROM node:20-alpine AS production

WORKDIR /app

ENV NODE_ENV=production
# Shared branding core (2026-11-05, todo d2d32b57) — RUNTIME half only.
# Every DIGBY_BRAND_* VALUE is baked at BUILD time in the build stage above
# (page metadata, PWA manifest, social cards). The one runtime knob is the
# operator asset DIRECTORY: /branding/asset/* streams files from it per
# request, so a logo or spinner can be swapped without rebuilding the image.
#
# ARG must be re-declared IN THIS STAGE: a build-stage ARG does not cross a
# `FROM` boundary, so without this line the ENV expands to empty in a plain
# `docker build` (docker-compose supplies it, which is why it looked fine).
ARG DIGBY_BRANDING_DIR=
ENV DIGBY_BRANDING_DIR=$DIGBY_BRANDING_DIR

# Source revision (ticket b37bf85f) — RE-DECLARED for the same reason as
# DIGBY_BRANDING_DIR above: an ARG does not cross a `FROM` boundary, and a LABEL
# set only in the build stage is NOT on the image an operator pulls. The label
# here is what `docker image inspect <frontend>` answers, so it must be in the
# FINAL stage. (The value is also compiled into the bundle as
# NEXT_PUBLIC_DEPLOY_SHA by the build stage.)
#
# NO DEFAULT, deliberately — two reasons:
#   • ONE `ARG DEPLOY_SHA=dev` in this file, in the build stage where it busts
#     the source layers. scripts/deploy/blue-green-speedups.test.sh pins exactly
#     that (deploy invariant #6), and a second `=dev` here would be a second
#     source of truth for the bust key.
#   • A build that passes no `--build-arg` then reports an EMPTY revision label
#     rather than asserting `dev`, which matches the backend's empty default:
#     unknown is stated as unknown, never as a plausible-looking value.
# compose/build-arg supplies it on every sanctioned path, so in practice this is
# the same commit the backend image reports.
ARG DEPLOY_SHA
# ENV as well as LABEL: the ticket asks for the revision to be readable INSIDE
# the running frontend container, not only off the image. `docker exec <frontend>
# printenv DEPLOY_SHA` then answers without a registry round-trip or a bundle
# grep, matching the backend/worker/relay containers (same mechanism).
ENV DEPLOY_SHA=$DEPLOY_SHA
LABEL org.opencontainers.image.revision=$DEPLOY_SHA \
      org.opencontainers.image.source=https://github.com/canada-quant/digby \
      org.opencontainers.image.title="digby-frontend"

COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# /help reads the synced docs from disk at request time (content/help is
# generated-but-committed; standalone tracing can't see the runtime fs reads)
COPY --from=build /app/content ./content

RUN addgroup -g 1001 -S nodejs && \
    adduser -S nextjs -u 1001 && \
    chown -R nextjs:nodejs /app

USER nextjs

EXPOSE 3000

CMD ["node", "server.js"]
