import express, { Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { apiNoStore } from './middleware/api-no-store';
import { httpTelemetryMiddleware } from './utils/telemetry/http-middleware';
import { errorHandler, notFound } from './middleware/error-handler';
import { authenticate } from './middleware/auth';
import { denylistIpGuard, denylistIdentityGuard } from './middleware/security-denylist';
import { isRegisterAttempt, recordRegistrationBlocked } from './middleware/registration-signal';
import { RedisRateLimitStore } from './middleware/redis-rate-limit-store';
import { openApiJsonRouter, apiDocsRouter } from './modules/openapi/api-docs';
import authRoutes from './modules/auth/auth.routes';
import usersRoutes from './modules/users/users.routes';
import dashboardRoutes from './modules/dashboard/dashboard.routes';
import aiChatRoutes from './modules/ai-chat/ai-chat.routes';
import analyticsRoutes from './modules/analytics/analytics.routes';
import digbyRoutes from './modules/digby/digby.routes';
import digbyOpenRoutes from './modules/digby/digby-open.routes';
import publicShareRoutes from './modules/digby/public-share.routes';
import projectsRoutes from './modules/digby/projects.routes';
import childrenRoutes from './modules/digby/children.routes';
import sharingRoutes from './modules/digby/sharing.routes';
import documentsRoutes from './modules/digby/documents.routes';
import generatedFilesRoutes from './modules/digby/generated-files.routes';
import chatFilesRoutes from './modules/digby/chat-files.routes';
import chatTransferRoutes from './modules/digby/chat-transfer/chat-transfer.routes';
import messageActionsRoutes from './modules/digby/message-actions/message-actions.routes';
import promptTemplateRoutes from './modules/digby/prompts/prompt-templates.routes';
import userSkillRoutes from './modules/digby/skills/user-skills.routes';
import skillRegistryRoutes from './modules/digby/skills/skill-registry.routes';
import actionRuleRoutes from './modules/digby/action-rules/action-rules.routes';
import browserAgentRoutes from './modules/digby/browser-agent/browser-agent.routes';
import localFoldersRoutes from './modules/digby/computer-agent/local-folders.routes';
import assistantRoutes from './modules/digby/assistants/assistants.routes';
import chatCapabilityRoutes from './modules/digby/chat-capabilities/chat-capabilities.routes';
import namedAgentRoutes from './modules/digby/named-agents/named-agents.routes';
import meetingRoutes from './modules/digby/meetings/meetings.routes';
import { sharedChatsRoutes, sharedChatsOpenRoutes } from './modules/digby/shared-chats/shared-chats.routes';
import noteRoutes from './modules/digby/notes/notes.routes';
import telephonyRoutes from './modules/digby/telephony/telephony.routes';
import telephonyWebhookRoutes from './modules/digby/telephony/telephony-webhooks.routes';
import { TELEPHONY_WEBHOOK_PATH_RE, telephonyRawBody } from './modules/digby/telephony/telephony-webhooks';
import workSyncRoutes from './modules/digby/work-sync/work-sync.routes';
import generatedFilesPublicRoutes from './modules/digby/generated-files-public.routes';
import canvasRoutes from './modules/digby/canvas.routes';
import cappedCheckoutRoutes from './modules/digby/commerce/capped-checkout.routes';
import taskBoardRoutes from './modules/digby/task-board/task-board.routes';
import accountWatchRoutes from './modules/digby/proactive/account-watch.routes';
import usageReportRoutes from './modules/digby/usage-report.routes';
import instanceBackupRoutes from './modules/digby/migration/instance-backup.routes';
import homePanelsRoutes from './modules/digby/home-panels/home-panels.routes';
import { sovereignStrictMode } from './modules/digby/platform/sovereign-strict';
import { eventWatchAuthedRoutes, eventWatchWebhookRoutes } from './modules/digby/push-triggers/event-watch.routes';
import { userMcpOAuthAuthedRoutes, userMcpOAuthOpenRoutes } from './modules/digby/user-mcp/user-mcp.routes';
import codingRoutes from './modules/digby/coding/coding.routes';
import codingRolesRoutes from './modules/digby/coding/roles/coding-roles.routes';
import pluginRoutes from './modules/digby/plugins/plugins.routes';
import workspaceTargetRoutes from './modules/digby/coding/workspace/workspace-targets.routes';
import codingPublicRoutes from './modules/digby/coding/coding-public.routes';
import platformRoutes from './modules/digby/platform/platform.routes';
import { createRootOpenAiGatewayRouter } from './modules/digby/platform/platform-openai.routes';
import { a2aWellKnownRoutes, a2aJsonRpcRoutes } from './modules/digby/platform/a2a.routes';
import fleetRoutes from './modules/digby/fleet/fleet.routes';
import modelEndpointsRoutes from './modules/digby/model-endpoints/model-endpoints.routes';
import memoryStudioRoutes from './modules/digby/memory/memory-studio.routes';
import { listActiveRunIds } from './modules/digby/coding/live-runs';
import { buildRevision } from './modules/digby/platform/build-revision';
import { isProdInstance } from './modules/digby/platform/instance-targets';
import logger from './utils/logger';
import { isRetiring, markRetiring, retiringSinceIso } from './modules/digby/coding/retiring';
import { buildDrainStatus } from './modules/digby/chat-agent/drain-status';
import instancesRoutes, { instancesOpenRoutes } from './modules/digby/instances/instances.routes';
import cloudLinkRoutes from './modules/digby/cloud-link/cloud-link.routes';
import { webhookAuthedRoutes } from './modules/digby/webhook.routes';
import { pushRoutes } from './modules/digby/push/push.routes';
import { reportsRoutes } from './modules/digby/reports/reports.routes';
import { WEBHOOK_FIRE_PATH_RE, webhookFireLimiterKey } from './modules/digby/webhook.service';
import { inboundRawBody } from './modules/digby/inbound/raw-body';
import { INBOUND_WEBHOOK_PATH_RE } from './modules/digby/inbound/webhook-paths';
import { CLOUD_LINK_RECEIVE_PATH_RE, cloudLinkReceiveLimiterKey } from './modules/digby/cloud-link/cloud-link.service';
import { INSTANCE_PAIR_PATH_RE } from './modules/digby/instances/instances.service';
import { visitorAdminRoutes } from './modules/digby/visitors/visitor.routes';
import { observabilityAdminRoutes } from './modules/digby/observability/observability.routes';
import trainingDataRoutes from './modules/digby/training/training-data.routes';
import { orgAdminRoutes } from './modules/digby/org/org-admin.routes';
import { orgMembersRoutes } from './modules/digby/org/org-members.routes';
import { orgSsoRoutes } from './modules/digby/org/org-sso.routes';
import { orgSsoOpenRoutes } from './modules/digby/org/org-sso-open.routes';
import { scimRoutes } from './modules/digby/org/scim.routes';
import { scimTokenRoutes } from './modules/digby/org/scim-tokens.routes';
import { auditRoutes } from './modules/digby/org/audit.routes';
import { auditSinkRoutes } from './modules/digby/org/audit-sink.routes';
import { licenceRoutes } from './modules/digby/org/licence.routes';
import { orgBrandingRoutes } from './modules/digby/org/org-branding.routes';
import { orgSpendBudgetRoutes } from './modules/digby/org/org-spend-budget.routes';
import { brandingPackPublicRoutes, brandingPackAdminRoutes } from './modules/digby/branding/branding-pack.routes';
import obsidianVaultRoutes from './modules/digby/obsidian/obsidian-vault.routes';
import ntfyRoutes from './modules/digby/notifications/ntfy.routes';
import { clientIpForHash } from './modules/digby/visitors/visitor.service';
import { hashIp } from './modules/digby/visitors/ip-hash';
import { streamLimiterSkip, uploadLimiterSkip, guestStreamAttachLimiterSkip, guestStreamAttachLimiterKey, authLimiterKey } from './middleware/rate-limit-paths';
import { API_PREFIXES, mountApi } from './api-prefixes';
import { env } from './config/env';
import prisma from './config/database';
import redisClient from './config/redis';
import { configurePasswordChangeCutoffStore } from './modules/auth/password-change-cutoff';

const app: Express = express();

// Change-password (2026-10-12): the auth middlewares reject access tokens
// issued before a user's last password change. The cutoff lives in the shared
// Redis; injected here so the middleware never imports config/redis itself.
configurePasswordChangeCutoffStore(redisClient);

// Trust Cloudflare Tunnel proxy — allows correct IP from X-Forwarded-For
// Without this, express-rate-limit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
// and blocks ALL requests reaching the backend through Cloudflare.
app.set('trust proxy', 1);
// Express 5 flips the default query parser from 'extended' (qs) to 'simple'
// (node:querystring — no nested/array params). Pin 'extended' to preserve the
// Express 4 parsing behavior exactly across every route.
app.set('query parser', 'extended');

// Roadmap SEC-6: one OTLP server span + http.server.request.duration point per request, named by the ROUTE
// TEMPLATE (never the raw path). First, so every later middleware and handler runs inside the request's trace
// scope. A bare next() while telemetry export is off (utils/telemetry/http-middleware.ts).
app.use(httpTelemetryMiddleware);

// Middleware
app.use(helmet());
// Support comma-separated origins in FRONTEND_URL for multiple access points
const corsOrigins = env.NODE_ENV === 'production'
  ? (process.env.FRONTEND_URL
      ? process.env.FRONTEND_URL.split(',').map(s => s.trim())
      : ['http://localhost:8247'])
  : ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:8247'];

app.use(cors({
  origin: corsOrigins,
  credentials: true,
}));
// 75 MB: fits the largest allowed upload (50 MB file → ~67 MB base64 in the JSON
// body) with headroom, while capping the in-memory body an anonymous caller can
// force us to buffer (was 300 MB — a memory-DoS vector). All text endpoints are
// KB-scale. (2026-07-21 pre-launch audit)
// AGT-2 inbound channels: the signed provider webhooks (Slack, Discord,
// WhatsApp, inbound email) need their RAW bytes for signature verification and
// a far tighter size bound than 75 MB. inboundRawBody reads ONLY those four
// POST routes as a bounded Buffer (413 over the limit); the stream is then
// finished, so the parsers below skip them. Every other request passes through.
mountApi(app, '/inbound', inboundRawBody);
// SUP-7 telephony: the provider webhooks are signed over their RAW bytes too
// (Twilio form posts, Telnyx JSON) — bounded at 256 KB, read before express.json.
mountApi(app, '/telephony/webhooks', telephonyRawBody);
app.use(express.json({ limit: '75mb' }));
app.use(express.urlencoded({ extended: true, limit: '75mb' }));
// Express 5 / body-parser 2: req.body is UNDEFINED (not {}) when no parser
// matched. ~25 handlers destructure req.body unguarded and would TypeError→500
// on bodiless/wrong-content-type POSTs where Express 4 gave a clean 400.
// Restore the v4 invariant once, centrally.
app.use(((req, _res, next) => { req.body ??= {}; next(); }) as express.RequestHandler);
app.use(cookieParser());

// ── Security denylist: the UNIDENTIFIED half (goal 6c5459d9, todo 055b00d4) ──
// An ip/cidr ban must be answerable before any identity exists, so this runs
// ahead of EVERY api router: the traffic it exists to stop is exactly the
// traffic that never authenticates (an attacker hammering login, or spraying
// guest sessions).
//
// MOUNTED ON THE BARE `/api` ROOT, DELIBERATELY — NOT via `mountApi`.
// `mountApi(app, '', X)` mounts X under `/api/digby` only
// (api-prefixes.ts). The guard was originally mounted that way, which left
// `/api/auth/login`, `/api/auth/register`, `/api/auth/change-password`,
// `/api/users`, `/api/dashboard` and `/api/ai-chats` — every router mounted
// directly under `/api` rather than through `mountApi` — completely uncovered
// by an IP ban. Proven live on 2026-11-09 against production: with
// 203.0.113.7 banned, `/api/digby/models` answered 403 while
// `/api/auth/login` still answered 400 and `/api/users` still answered 401.
// Goal requirement 4 names signup and login explicitly, so this was a real
// coverage hole, not a cosmetic one. The `/api` root is not one of the two
// rename prefixes, so mounting here does not reintroduce prefix divergence;
// api-prefixes.test.ts still forbids any raw `/api/digby` or
// `/api/digby` mount.
//
// Safe in front of everything, by construction: it only ever DENIES, it never
// produces a subject from a private/loopback address or an untrusted
// X-Forwarded-For (client-ip.ts), it skips health/metrics outright so a bad ban
// cannot drain the box behind the ALB, and the underlying lookup FAILS OPEN —
// a database blip degrades to "bans unenforced", never to "everyone refused".
app.use('/api', denylistIpGuard);

/**
 * Cache safety for the API (hardening, 2026-11-18).
 *
 * Measured on the live instance: `GET /api/digby/chats` and
 * `GET /api/auth/me` returned a 200 with NO `Cache-Control` at all. Without an
 * explicit directive both browsers and shared proxies may apply HEURISTIC
 * freshness, so a per-user JSON body (chat list, account record) can be served
 * from cache — stale after logout, and cross-user behind a caching proxy that
 * keys on the URL alone (`Vary: Origin` does not separate two users on one
 * origin).
 *
 * Default every /api response to `no-store`. A route that deliberately wants
 * caching sets its own header in the handler, which runs AFTER this middleware
 * and therefore wins (e.g. GET /api/digby/branding/me sends
 * `private, max-age=60, must-revalidate` — verified live to survive this).
 */
app.use('/api', apiNoStore);

// Health check helper — checks DB and Redis connectivity
const checkDbConnectivity = async (): Promise<'connected' | 'error'> => {
  try {
    const result = await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('DB timeout')), 3000)
      ),
    ]);
    return 'connected';
  } catch {
    return 'error';
  }
};

const checkRedisConnectivity = async (): Promise<'connected' | 'error'> => {
  try {
    await redisClient.ping();
    return 'connected';
  } catch {
    return 'error';
  }
};

const buildHealthResponse = async () => {
  const [dbStatus, redisStatus] = await Promise.all([
    checkDbConnectivity(),
    checkRedisConnectivity(),
  ]);
  const isHealthy = dbStatus === 'connected' && redisStatus === 'connected';
  // inflightRuns (2026-09-11): detached CHAT runs (supervisor wakes, owner
  // questions, chat-surface lanes) live in THIS process and die with it — the
  // blue-green deploy reads this on the OLD color and waits for 0 before
  // stopping it (deploy-blue-green.sh drain). Registry read is synchronous.
  let inflightRuns = 0;
  try { inflightRuns = listActiveRunIds().length; } catch { /* health must never fail on the registry */ }
  return {
    status: isHealthy ? 'healthy' : 'unhealthy',
    timestamp: new Date().toISOString(),
    db: dbStatus,
    redis: redisStatus,
    uptime: process.uptime(),
    inflightRuns,
    // Source revision this container was BUILT from (ticket b37bf85f) — the
    // answer to "is this instance up to date?" without a host-side git read.
    // Read from DEPLOY_SHA, so the worker and relay containers (same image,
    // same build arg) report the identical value. null = this build carries no
    // revision (an unstamped local build), stated honestly rather than guessed.
    revision: buildRevision(),
    httpStatus: isHealthy ? 200 : 503,
  };
};

/**
 * The public health payload (ticket b37bf85f).
 *
 * `revision` — the commit this container was BUILT from — is the self-host
 * operator's answer to "is this instance up to date?", and it is reported on
 * NON-production instances only. Digby's public production endpoint keeps its
 * existing payload byte-for-byte: the production boxes' sha is already on the
 * authenticated fleet surfaces, and this endpoint is unauthenticated, so there
 * is nothing to gain by publishing it here and something to lose.
 */
const healthPayload = (health: Awaited<ReturnType<typeof buildHealthResponse>>) => ({
  status: health.status,
  timestamp: health.timestamp,
  db: health.db,
  redis: health.redis,
  uptime: health.uptime,
  inflightRuns: health.inflightRuns,
  ...(sovereignStrictMode() ? { sovereignStrict: true } : {}),
  ...(isProdInstance() ? {} : { revision: health.revision, apiPrefixes: API_PREFIXES }),
});

// Health check (both paths — /health for direct backend access, /api/health for frontend proxy)
app.get('/health', async (req, res) => {
  const health = await buildHealthResponse();
  res.status(health.httpStatus).json(healthPayload(health));
});
app.get('/api/health', async (req, res) => {
  const health = await buildHealthResponse();
  res.status(health.httpStatus).json(healthPayload(health));
});

// Drain status (feedback 56159c5a): the blue-green deploy script polls the OLD
// color's backend on its localhost-bound port during the post-flip drain
// window and waits (bounded) for its in-flight detached chat runs to finish
// before teardown. Unauthenticated like /health — the payload is a bare count
// and the container port publishes to 127.0.0.1 only (docker-compose.app.yml),
// never proxied by nginx. Counts only chat:* live-run keys: the web process
// owns detached chat runs (coding runs execute in the worker tier).
// `activeRuns` also counts in-flight LATE cross-check reconciles (2026-09-18):
// the run has already finished and released its slot, but the detached
// reconcile still has a message to revise — tearing the colour down mid-wait
// left rows `pendingCrossCheck: true` forever. Broken out as `chatRuns` /
// `lateCrossChecks` for the deploy log.
// WI-G (2026-09-25): the payload also carries PER-RUN detail — `runs[]` of
// {runId, chatId, startedAt, isSupervisorWake, lastToolAt, …} — and ONE
// aggregate the script can grep, `extensionEligible`: true only while this
// process is retiring AND every remaining chat run is a supervisor-class wake
// still making tool calls (chat-agent/drain-status.ts). The script's bounded
// one-time retiring-budget extension keys on that flag (default OFF there).
app.get('/drain-status', (req, res) => {
  res.json(buildDrainStatus());
});
// Retire (2026-09-18 — the deploy-replay tax, coding/retiring.ts): the deploy
// script POSTs here the moment the drain begins so this OLD colour stops
// STARTING machine-triggered chat runs (they park/queue for the new colour)
// and the drain can actually converge on the runs already in flight. Same
// posture as the GET above — localhost-bound container port, never proxied
// by nginx; idempotent; the flag is process-local and dies with the process.
app.post('/drain-status/retire', (req, res) => {
  const since = markRetiring();
  const chatRuns = listActiveRunIds().filter((k) => k.startsWith('chat:')).length;
  logger.info(`drain: this process is now RETIRING (since ${since.toISOString()}) — ${chatRuns} chat run(s) in flight will finish; no new machine runs start here`);
  res.json({ retiring: true, retiringSince: since.toISOString(), activeRuns: chatRuns });
});

// API Documentation — the GENERATED spec (scripts/generate-openapi.ts; drift
// guard: src/modules/openapi/openapi.test.ts). Public, route metadata only.
app.use('/api', openApiJsonRouter); // GET /api/openapi.json
app.use('/api-docs', apiDocsRouter); // Swagger UI (scoped CSP exception inside; dev/self-host)
app.use('/api/docs', apiDocsRouter); // same UI under /api/* so prod nginx routes it to the backend

// ── Rate Limiting ───────────────────────────────────────────────────────────
// All limiters count in shared Redis (RedisRateLimitStore, fail-open): the
// default MemoryStore is per-process, so blue+green doubled every limit and
// each deploy reset the counters — the auth brute-force guard included.
// The stream endpoint hits 4 paid AI APIs per request — protect against abuse
const streamRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 25,                   // 25 queries per 10 minutes per IP
  message: { error: 'Too many queries. Please wait a moment before trying again.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:stream:'),
  // Only apply to /stream. The old `?testBypass=true` escape was publicly
  // discoverable → anyone could bypass the limiter and abuse the paid AI APIs
  // (2026-07-21 pre-launch audit). Removed entirely. The matcher also covers
  // /stream/ and /STREAM, which the router routes to the same handler
  // (middleware/rate-limit-paths.ts, 2026-10-20 — an exact match was a bypass).
  skip: streamLimiterSkip,
});
mountApi(app, '', streamRateLimit);

// Upload rate limiting (memory-DoS protection). /upload is optionalAuthenticate
// (anonymous attachments are a supported UX) and buffers each file in memory,
// so an unauthenticated flood of large uploads could OOM the backend. Cap per-IP
// upload frequency; the multer fileSize limit caps each file's size. (2026-07-21)
const uploadRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 30,                   // 30 uploads per 10 minutes per IP
  message: { error: 'Too many file uploads. Please wait a moment before trying again.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: uploadLimiterSkip, // /upload, /upload/ and /UPLOAD (middleware/rate-limit-paths.ts)
  store: new RedisRateLimitStore('rl:upload:'),
});
mountApi(app, '', uploadRateLimit);

// Guest stream reattach (stream drops, 2026-10-20): GET /session/:sessionId/stream
// is OPEN (an anonymous EventSource) and holds a long-lived response, so cap
// connects per CLIENT. A reconnecting tab backs off 1/2/4/8/16 s then every 15 s
// (≤ ~45 per 10 min); 300 leaves room for several guests behind one NAT after a
// deploy cut every stream at once. Path-scoped like the limiters above — the
// matcher covers the trailing-slash / letter-case forms the router also routes —
// and keyed on the hashed hops-anchored client ip (the visit-events rule), never
// req.ip: that is the ALB node, so every guest on a node shared one bucket and one
// client could drain it for all of them (review 2026-10-20). The GLOBAL ceiling
// bounds a rotating X-Forwarded-For where QUOTA_TRUSTED_PROXY_HOPS is unset.
const guestStreamAttachClientRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 300,                  // 300 reattaches per 10 minutes per client
  message: { error: 'Too many reconnects. Please wait a moment and reload.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => guestStreamAttachLimiterKey(req as any),
  skip: guestStreamAttachLimiterSkip,
  store: new RedisRateLimitStore('rl:gattach:'),
});
const guestStreamAttachGlobalRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 20_000,               // all clients together
  message: { error: 'Too many reconnects. Please wait a moment and reload.' },
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: () => 'global',
  skip: guestStreamAttachLimiterSkip,
  store: new RedisRateLimitStore('rl:gattachall:'),
});
mountApi(app, '', guestStreamAttachClientRateLimit, guestStreamAttachGlobalRateLimit);

// Auth endpoint rate limiting (brute-force protection). Keyed per CLIENT — the
// hashed hops-anchored client ip (authLimiterKey, middleware/rate-limit-paths.ts)
// — never express-rate-limit's default req.ip: with `trust proxy 1` behind two
// proxy hops that is the first proxy, so every user routed through it shared one
// bucket and ~20 sign-ins locked them all out for 15 minutes. The per-ACCOUNT
// half of the brute-force guard is the login lockout (auth/login-lockout.ts).
const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,                   // 20 login/register attempts per 15 minutes per client
  message: { error: 'Too many authentication attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => authLimiterKey(req as any),
  handler: (req, res, _next, options) => {
    if (isRegisterAttempt(req)) recordRegistrationBlocked(req, 'rate_limited', (req.body as any)?.email);
    res.status(options.statusCode).json(options.message);
  },
  store: new RedisRateLimitStore('rl:auth:'),
});
app.use('/api/auth/login', authRateLimit);
// Directory sign-in (roadmap SEC-7) guesses a password exactly like /login does.
app.use('/api/auth/ldap/login', authRateLimit);
app.use('/api/auth/register', authRateLimit);
// Change-password re-auths with the current password: a stolen access token
// must not buy unlimited guesses at it (2026-10-12; same bucket per IP).
app.use('/api/auth/change-password', authRateLimit);
app.use('/api/auth/forgot-password', authRateLimit);
app.use('/api/auth/reset-password', authRateLimit);
app.use('/api/auth/google/start', authRateLimit);
app.use('/api/auth/claim-first-admin', authRateLimit);

// Per-chat webhook fire rate limiting (2026-08-23): POST /webhooks/:chatId/fire
// is public (per-chat `dgw_` bearer token, not a session JWT) and every fire can
// start a paid AI run — cap per CHAT+IP (chatId parsed from the path; route
// params are not populated at this mount point) so one noisy monitor can't burn
// the owner's run budget and online token-guessing stays throttled per source.
// 30/5min leaves a 5-min health probe huge headroom. The skip predicate means
// the keyGenerator only ever sees fire paths.
const webhookFireRateLimit = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 30,                  // 30 fires per 5 minutes per chat
  message: { error: 'Too many webhook fires for this chat — slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:webhook:'),
  // Key = chatId + caller IP (webhookFireLimiterKey, hardening round 2):
  // keying by chatId alone counted pre-auth 401s into ONE shared bucket, so
  // anyone who knew a chatId could lock out that chat's legitimate webhook.
  // The IP suffix keeps per-chat fairness per caller while an attacker only
  // exhausts their own bucket. WEBHOOK_FIRE_PATH_RE is case-insensitive +
  // tolerates a trailing slash so it covers exactly the paths Express's
  // default router also matches (see webhook.service.ts — an exact-match
  // regex here was a limiter bypass).
  keyGenerator: (req) => webhookFireLimiterKey(req.path, req.ip),
  skip: (req) => !WEBHOOK_FIRE_PATH_RE.test(req.path),
});
mountApi(app, '', webhookFireRateLimit);

// AGT-2 inbound channel webhooks: public by session (each provider SIGNS its
// requests; the handlers verify), and every accepted message can start a paid
// run — cap per caller IP in front of the per-sender limiter
// (inbound/rate-limit.ts) and the per-chat queue cap. Generous: Slack and Meta
// deliver from shared egress pools, and a 401 still counts (online signature
// guessing stays throttled per source).
const inboundWebhookRateLimit = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 600,                 // 600 webhook calls per 5 minutes per IP
  message: { error: 'Too many requests.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:inbound:'),
  skip: (req) => !INBOUND_WEBHOOK_PATH_RE.test(req.path),
});
mountApi(app, '', inboundWebhookRateLimit);

// SUP-7 telephony webhooks: public by session, signature-gated in the handler;
// a call or text can cost money, so cap per caller IP (a 401 / 403 still counts).
const telephonyWebhookRateLimit = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 600,                 // 600 webhook calls per 5 minutes per IP (provider egress is shared)
  message: { error: 'Too many requests.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:telephony:'),
  skip: (req) => !TELEPHONY_WEBHOOK_PATH_RE.test(req.path),
});
mountApi(app, '', telephonyWebhookRateLimit);

// Cloud→edge receive rate limiting (Digby Edge Phase 5): POST
// /cloud-link/receive is tunnel-only (JWT + ADMIN + x-cloud-relay header)
// and every accepted call can start a paid AI run on the edge — cap per
// TARGET CHAT+IP (chatId read from the parsed body; express.json ran above)
// so one noisy cloud-side integration can't burn the edge owner's run budget.
// 30/5min mirrors the webhook fire limiter.
const cloudLinkReceiveRateLimit = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 30,                  // 30 receives per 5 minutes per chat
  message: { error: 'Too many cloud messages for this chat — slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:cloudlink:'),
  keyGenerator: (req) => cloudLinkReceiveLimiterKey(req.body?.chatId, req.ip),
  skip: (req) => req.method !== 'POST' || !CLOUD_LINK_RECEIVE_PATH_RE.test(req.path),
});
mountApi(app, '', cloudLinkReceiveRateLimit);

// Instance pairing (Digby Edge Phase 3): POST /instances/pair/complete is OPEN
// (self-authenticating via the single-use code — the pairing edge holds no JWT)
// and every complete consumes a code or fails with a uniform 401; POST
// /instances/pair/redeem (device activation, JWT+ADMIN) parks a claim from the
// same 8-char code namespace. Tight per-IP cap on BOTH so online code-guessing
// stays throttled (8-char codes, 10-min TTL).
const instancePairRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 20,                   // 20 completes/redeems per 10 minutes per IP
  message: { error: 'Too many pairing attempts. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:instpair:'),
  skip: (req) => !INSTANCE_PAIR_PATH_RE.test(req.path),
});
mountApi(app, '', instancePairRateLimit);

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/ai-chats', aiChatRoutes);
app.use('/api/analytics', analyticsRoutes);

// First-party visitor analytics (owner 2026-10-07): POST /visit-events is OPEN (anonymous visitors) and every call
// writes rows — cap it per CLIENT (the hashed client ip, never the raw ip as a Redis key; the same trust rule as the
// guest quota key, QUOTA_TRUSTED_PROXY_HOPS) and with a GLOBAL ceiling, so a rotating X-Forwarded-For cannot fill
// the table. A capped beacon just loses page views — nothing user-facing depends on it.
const visitEventsClientRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 240,                  // 240 batches per 10 minutes per client (a batch carries ≤ 50 events)
  message: { error: 'Too many analytics events.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:visit:'),
  keyGenerator: (req) => `c:${hashIp(clientIpForHash(req as any)) ?? 'noip'}`,
  skip: (req) => req.path !== '/visit-events',
});
const visitEventsGlobalRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 20_000,               // all clients together
  message: { error: 'Too many analytics events.' },
  standardHeaders: false,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:visitall:'),
  keyGenerator: () => 'global',
  skip: (req) => req.path !== '/visit-events',
});
mountApi(app, '', visitEventsClientRateLimit, visitEventsGlobalRateLimit);

// Client error ingest (ticket d4e643a5, 2026-11-06): POST /client-error is OPEN (a crashing tab may be signed
// out). Same two-budget shape as /visit-events — per CLIENT (hashed hops-anchored ip + CA ip, the visit-events
// rule; never the raw ip as a Redis key, and never express-rate-limit's req.ip, the ALB node) plus a GLOBAL
// ceiling — so a client rotating its reported URL/build sha cannot fill app_error_logs. The controller ALSO
// signature-throttles (one row per signature per 5 min), so this is the outer bound only.
const clientErrorClientRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 60,                   // 60 client-error reports per 10 minutes per client
  message: { error: 'Too many error reports.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:clienterr:'),
  keyGenerator: (req) => `c:${hashIp(clientIpForHash(req as any)) ?? 'noip'}`,
  skip: (req) => req.path !== '/client-error',
});
const clientErrorGlobalRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 5_000,                // all clients together (a fleet-wide breakage is still bounded)
  message: { error: 'Too many error reports.' },
  standardHeaders: false,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:clienterrall:'),
  keyGenerator: () => 'global',
  skip: (req) => req.path !== '/client-error',
});
mountApi(app, '', clientErrorClientRateLimit, clientErrorGlobalRateLimit);

// ── /api/digby mount order — the ordering contract ──────────────────────
// Every mount below goes through `mountApi` (api-prefixes.ts), which keeps the
// `/api/digby` prefix and mount order centrally defined and enforced by
// `api-prefixes.test.ts`. Never write raw `app.use('/api/digby', …)` here.
//
// ONE app-level authenticate guard verifies each request exactly once. It
// replaced the per-router `router.use(authenticate)` that re-verified the JWT
// on every fall-through router (8x for /coding/*) — the stacked-middleware
// footgun behind the 2026-07-23 duplicate-cm_access-cookie nginx 502.
//
//   1. OPEN routers first. They must NEVER add `router.use(authenticate)` (or
//      any middleware that can end a request): non-matching requests must fall
//      through cleanly to the guard. Anonymous-capable routes carry per-route
//      optionalAuthenticate (SSE/EventSource endpoints authenticate via the
//      cm_access cookie or ?token= and self-check req.user?.id → 401); the
//      integration sub-routers (google, github, x, xero, slack, asana, plaid,
//      imessage, telegram) self-authenticate PER-ROUTE inside the open router,
//      so their per-route auth still runs exactly once.
//   2. The single guard.
//   3. AUTHED routers after it. New authenticated routers mount here, with NO
//      internal authenticate; rejectChild stays (it reads the guard's req.user).
// The two prefixes interleave in this list, which is harmless: a request carries
// exactly one prefix, so each prefix sees its own mounts in the same order.
mountApi(app, '', publicShareRoutes); // public share links — no auth at all
mountApi(app, '', codingPublicRoutes); // Digby Code SSE/preview (query-token) — optionalAuthenticate + handler self-check
mountApi(app, '', generatedFilesPublicRoutes); // generated-file download (query-token — chat markdown links send no Authorization header)
// ── Security denylist: the UNIDENTIFIED half — ALREADY RAN ───────────────────
// `app.use('/api', denylistIpGuard)` is mounted near the top of this file,
// BEFORE /api/auth, so by the time control reaches this line every request has
// already been through the ip/cidr check exactly once. Do NOT mount the guard
// again here: a second mount under `mountApi` would only cover the
// `/api/digby` prefix (leaving the auth/users routers uncovered,
// which was the 2026-11-09 defect) and would double the lookup on the prefixes
// it did cover. `security-denylist.mount-order.test.ts` pins this shape.
mountApi(app, '', digbyOpenRoutes); // stream/upload/feedback/OAuth/webhooks — open posture
mountApi(app, '', sharedChatsOpenRoutes); // CHAT-14 — a shared chat's live room (SSE, ?token=); the handler self-checks 401 / 403 kid / 404 no access
mountApi(app, '', eventWatchWebhookRoutes); // real-time push event watch webhooks; verified by channel token/state
mountApi(app, '', userMcpOAuthOpenRoutes); // MCP OAuth 2.1 callback; HMAC-signed single-use state + PKCE S256
mountApi(app, '', telephonyWebhookRoutes); // SUP-7 — telephony provider webhooks (Twilio / Telnyx): open by session, signature-verified + replay-guarded in the handler, 404 for a number that is not ours
// Phase 3 Enterprise SSO/SAML (todo 3ad2b010) — the OPEN half. A federated user
// is by definition not signed in yet, so these MUST precede the guard; every
// callback still has to present a single-use `state` this server issued.
mountApi(app, '', orgSsoOpenRoutes);
// Phase 3 Enterprise SCIM 2.0 (todo 76113a98) — the token-authenticated half.
// An IdP's provisioning client presents a per-ORG bearer token instead of a user
// session, so these MUST precede the guard (which would reject it as no-user).
// Tenancy comes from the token, never from the URL: no route here accepts an org
// parameter, so a token for org A has no syntactic way to name org B — the
// strongest form of the 404-not-403 rule (see scim.routes.ts).
//
// The limiter bounds total SCIM request rate per source. It is defence in depth,
// not the anti-guessing control: a token is 24 random bytes (192 bits), so online
// guessing is infeasible regardless of rate. The cap is set generously enough that
// a full directory sync (hundreds of users) is unaffected.
const scimRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  message: { detail: 'Too many provisioning requests', status: '429' },
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:scim:'),
});
mountApi(app, '/scim/v2', scimRateLimit, scimRoutes);
// Phase 2 Cloud brandings packs (todo 61dc8aaf) — PUBLIC half: every visitor,
// logged out included, must see an active seasonal skin, so the active-pack read
// and its asset bytes sit BEFORE the guard. Both routes are read-only and can
// only reach the ONE pack with status='active'.
mountApi(app, '', brandingPackPublicRoutes);
mountApi(app, '', instancesOpenRoutes); // Digby Edge Phase 3 — instance pair/complete + self-revoke (self-authenticating, uniform 401)
// P3 — external platform API + scoped agent tokens. Path-scoped mount in the
// OPEN section: the router self-authenticates per-route (user JWT OR scoped
// dgt_ agent token — see middleware/agent-auth.ts), so the single guard
// (user-JWT-only) never sees — and never rejects — an agent token.
// Root OpenAI-compatible Gateway API (SOTA Phase 2A): serves /v1/models,
// /v1/chat/completions, and /v1/responses behind IP denylist + authenticatePlatform
// (`dgt_` scoped API keys or user JWT) so OpenAI SDKs & IDEs work with zero custom path.
app.use('/v1', denylistIpGuard, createRootOpenAiGatewayRouter());
// External A2A Protocol (SOTA Phase 5B): Agent Card discovery + authenticated JSON-RPC task endpoint.
app.use('/.well-known', denylistIpGuard, a2aWellKnownRoutes);
app.use('/a2a', denylistIpGuard, a2aJsonRpcRoutes);
mountApi(app, '/platform', platformRoutes);
mountApi(app, '', authenticate); // ── THE single guard ──
// ── Security denylist: the IDENTIFIED half ──────────────────────────────────
// An account/email ban only becomes checkable once req.user exists, so this
// sits immediately after the guard and before every authed router. It does not
// repeat the ip/cidr check — denylistIpGuard already ran for this request.
mountApi(app, '', denylistIdentityGuard);
mountApi(app, '', digbyRoutes);
mountApi(app, '', childrenRoutes); // Digby Kids — parent manages child sub-accounts
// CHAT-11 — assistants (build / share / org gallery / start a chat); every query
// scoped by ownership or share. Mounted BEFORE projectsRoutes on purpose: that
// router (and several after it) carries a blanket router.use(rejectChild), and a
// Digby Kids account must still reach list / read / start-a-chat for assistants
// its parent or an admin shared. Every write route carries its own rejectChild.
mountApi(app, '', assistantRoutes);
// F1 (owner 2026-11-22, "everything is a chat") — chat capabilities (template /
// let others reach this chat / watch my inbox & calendar / share with my team /
// background) + the template list and start-from-template. Same posture as
// assistantRoutes (kids reach the template list and start-a-chat; every
// capability route carries rejectChild), so it is mounted beside it, BEFORE
// projectsRoutes' blanket rejectChild.
mountApi(app, '', chatCapabilityRoutes);
mountApi(app, '', projectsRoutes);
mountApi(app, '', sharingRoutes);
mountApi(app, '', documentsRoutes);
mountApi(app, '', generatedFilesRoutes); // agent-generated files (list/delete + Bearer download)
mountApi(app, '', chatFilesRoutes); // persistent per-chat uploads (list/download/inline)
mountApi(app, '', chatTransferRoutes); // CHAT-5 — export one chat (Markdown / Digby JSON, owner-only) + import Digby / ChatGPT / Claude files
mountApi(app, '', messageActionsRoutes); // CHAT-2 — regenerate / edit-and-resend (owner-only; re-run through GET /stream) + branch from any message
mountApi(app, '', promptTemplateRoutes); // CHAT-9 — the caller's saved prompts (/commands in the composer); per-route rejectChild
mountApi(app, '', userSkillRoutes); // ENG-6 — the caller's SKILL.md skills (Account → Skills; loaded on demand by the agent); per-route rejectChild
mountApi(app, '', skillRegistryRoutes); // ENG-20 — the signed skill registry (browse / install / update), skills Digby proposed (review), and the registry admin (publish / import / export / revoke; admin-gated per handler); per-route rejectChild
mountApi(app, '', actionRuleRoutes); // SUP-1 — the caller's approval rules (Account → Approvals: allow / ask / hand-off + custom rules); per-route rejectChild
mountApi(app, '', namedAgentRoutes); // SUP-2 — the caller's named agents ("Agents": responsibilities, tools, memory, schedules, tighten-only rules, hand-off, pause / stop, the activity feed); owner-only, per-route rejectChild
mountApi(app, '', meetingRoutes); // SUP-4 — meetings: send a named agent to a Google Meet / Zoom / Teams meeting (now or by its calendar opt-in), transcripts, summaries, per-agent meeting settings; owner-only, per-route rejectChild
mountApi(app, '', noteRoutes); // CHAT-15 — notes: the caller's markdown notes (list / search / CRUD, revision history with restore and undo, attach to chats); owner-only, per-route rejectChild
mountApi(app, '', obsidianVaultRoutes); // Opt-in Obsidian Vault Sync plugin (bidirectional Notes + read-only Memory mirror); owner-only, per-route rejectChild
mountApi(app, '', telephonyRoutes); // SUP-7 — telephony: Account → Phone (verify your number, your own Digby line), an agent's phone settings, call transcripts, Admin → Phone (provider status, numbers, caps, metadata-only log); per-route rejectChild
mountApi(app, '', workSyncRoutes); // AGT-8 — permission-aware work sync: the caller's "Sync my files" sources (Microsoft 365 / Google Drive) and the admin's org work sources; per-route rejectChild, admin routes checked in the handler
mountApi(app, '', browserAgentRoutes); // AGT-4 — browser agent: saved logins, private sign-in form, saved-login confirm, in-app takeover (owner-only); per-route rejectChild
mountApi(app, '', localFoldersRoutes); // G19 Cowork Mode — scoped local-folder allowlist CRUD (per-user context-store; owner-only, per-route rejectChild)
mountApi(app, '', sharedChatsRoutes); // CHAT-14 — live shared conversations: people (owner-managed), invites, leave, presence; per-route rejectChild
mountApi(app, '', canvasRoutes);
mountApi(app, '', cappedCheckoutRoutes); // capped checkout / commerce limits; owner-only, per-route rejectChild
mountApi(app, '', taskBoardRoutes); // state-only user task board & home action feed; owner-only, per-route rejectChild
mountApi(app, '', accountWatchRoutes); // account-level ambient mail, calendar & personal context watch; owner-only, per-route rejectChild
mountApi(app, '', usageReportRoutes); // User-scoped token & usage reporting (Account → Usage); owner-only, per-route rejectChild
mountApi(app, '', instanceBackupRoutes); // portable self-host account backup & restore; owner-only, per-route rejectChild
mountApi(app, '', homePanelsRoutes); // live home panels; owner-only, per-route rejectChild
mountApi(app, '', eventWatchAuthedRoutes); // real-time push event watch management; owner-only, per-route rejectChild
mountApi(app, '', userMcpOAuthAuthedRoutes); // MCP OAuth 2.1 flow start; owner-only, per-route rejectChild
mountApi(app, '', codingRoutes); // Digby Code — agentic coding tab
mountApi(app, '', codingRolesRoutes); // ENG-8 — admin worker-role definitions (built-ins + instance overrides / custom roles); admin-gated per handler, rejectChild
mountApi(app, '', pluginRoutes); // ENG-9 — admin instance plugins (list / enable / disable what is in DIGBY_PLUGINS_DIR); admin-gated per handler, rejectChild
mountApi(app, '', workspaceTargetRoutes); // ENG-11 / SEC-9 — workspace targets (admin CRUD, ssh host-key pin, tests, defaults) + the session / folder target pick; admin-gated / owner-gated per handler, rejectChild
mountApi(app, '', fleetRoutes); // Fleet Management — supervisor settings/overview/thread/queue/log
mountApi(app, '', modelEndpointsRoutes); // Digby Edge — admin custom model endpoint registry
mountApi(app, '', memoryStudioRoutes); // Phase 3B (G14) — Memory, Knowledge Graph & Style Studio (bi-temporal KG list/expire, procedural learnings review/edit, writing-style profile); owner-only, per-route rejectChild
mountApi(app, '', instancesRoutes); // Digby Edge Phase 3 — cloud-side instance pairing management (ADMIN)
mountApi(app, '', cloudLinkRoutes); // Digby Edge Phase 3 — edge-side cloud link (ADMIN)
mountApi(app, '/push', pushRoutes); // mobile push-token registration (M1) — behind the guard; rejectChild (Digby Kids never push)
mountApi(app, '', ntfyRoutes); // self-hosted ntfy push notification channel; owner-only, per-route rejectChild
mountApi(app, '/reports', reportsRoutes); // content reports (M2-prep 1.2/1.4) — behind the guard; rejectChild; GET+review are admin-gated
mountApi(app, '', webhookAuthedRoutes); // per-chat webhook token lifecycle (owner-only); the OPEN fire router lives in digby-open.routes.ts
mountApi(app, '', visitorAdminRoutes); // first-party visitor analytics — Account → Admin → Users & traffic (admin-gated per handler); the OPEN POST /visit-events lives in digby-open.routes.ts
mountApi(app, '', observabilityAdminRoutes); // SEC-6 — telemetry export status (OTLP / Langfuse), read-only; Account → Admin → Jobs (admin-gated per handler)
mountApi(app, '', trainingDataRoutes); // ENG-17 — training trajectories: admin export / stream / stats to LOCAL storage + each person's opt-in (rejectChild; admin-gated per handler)
mountApi(app, '', orgAdminRoutes); // Phase 2 Cloud — tenant abuse kill switch + free-tier daily limit (admin-gated per handler)
// Phase 3 Enterprise RBAC (todo c45f065e) — ORG-SCOPED, not instance-admin: every
// handler is gated on the caller's `memberships.role` for the `:orgId` in its own
// path (org-access.ts), so these reach one workspace each, never the whole deployment.
mountApi(app, '', orgMembersRoutes);
// Phase 3 Enterprise SSO/SAML (todo 3ad2b010) — the ADMIN half: per-org IdP CRUD,
// OWNER-only via the `sso:manage` capability (never `org:update`, which ADMIN holds).
mountApi(app, '', orgSsoRoutes);
// Phase 3 Enterprise SCIM 2.0 (todo 76113a98) — the HUMAN half: an OWNER mints,
// rotates and revokes the provisioning credentials above. Behind the guard and
// gated per handler on the `scim:manage` capability (OWNER alone: a SCIM token can
// create accounts, so mint rights must not sit with ADMIN — see org-access.ts).
mountApi(app, '', scimTokenRoutes);
// Phase 3 Enterprise audit-log export (todo 39002154) — READ/EXPORT half. Gated
// per handler: `audit:read` (OWNER+ADMIN — reading history confers no new power)
// for the stream/export, `audit:manage` (OWNER alone) for the retention window.
// Append-only: there is no PUT/PATCH/DELETE on an EVENT here, and the DB trigger
// refuses one anyway (see the migration).
mountApi(app, '', auditRoutes);
// Phase 3 Enterprise audit-log export — the SIEM/webhook CHANNEL, OWNER-only
// (`audit:manage`): the signing secret is where the tenant's security evidence is
// delivered, so pointing it elsewhere is an ownership act.
mountApi(app, '', auditSinkRoutes);
// Phase 3 Enterprise licence management (todo 0c7fedb5) — READ (`licence:read`:
// OWNER/ADMIN/BILLING, because seats and support terms are commercial facts the
// payer must see) and MANAGE (`licence:manage`: OWNER alone, because installing a
// token decides which enterprise surfaces the tenant may configure at all).
// OFFLINE by design: verification is an Ed25519 check against a compiled-in public
// key, so this whole surface works on a zero-egress air-gapped instance. An
// UNLICENSED tenant is a normal 200 ('unlicensed'), not an error — that is the
// state in which the AGPL product is complete and nothing is gated.
mountApi(app, '', licenceRoutes);
// Phase 3 Enterprise per-ORGANIZATION white-label branding (todo 9a19e00a). Two
// families in one router: `/orgs/:orgId/branding/…` (the admin console, every
// handler funnelled through requireOrgCapability → 404-not-403 for non-members)
// and `/branding/me…` (the runtime overlay read, which derives the org from the
// CALLER's own membership — the frontend has no org context, so there is no org
// parameter to tamper with). Mutations are gated on the `branding.whitelabel`
// entitlement, which was registered-but-unwired until this route file; reads stay
// on `branding:read` so a lapsed contract cannot black out the settings page.
mountApi(app, '', orgBrandingRoutes);
// SOTA Phase 2B + 2C: per-org/team/member USD spend budgets, chargeback CSV/JSON export, and DLP egress policy.
mountApi(app, '', orgSpendBudgetRoutes);
// Phase 2 Cloud branding packs (todo 61dc8aaf) — ADMIN half: upload → validate →
// preview → activate → rollback. Behind the guard AND gated per handler on
// isAdminViewer (the owner-email fallback never applies on a self-host instance).
mountApi(app, '', brandingPackAdminRoutes);

// 404 handler
app.use(notFound);

// Error handler (must be last)
app.use(errorHandler);

export default app;