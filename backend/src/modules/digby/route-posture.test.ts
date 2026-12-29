/**
 * Route-posture tests for the single app-level `authenticate` guard.
 *
 * Mounts the REAL crossmodel route files in the exact app.ts order — open
 * routers → `app.use('/api/digby', authenticate)` → authed routers — and
 * drives them over real HTTP (supertest is not a dependency; app.listen(0) +
 * fetch is hermetic). Controllers and the integration sub-routers are mocked
 * (every controller method answers 200 { ok: true }) so a test can distinguish
 * "reached the handler" from "the guard 401d"; middleware/auth, auth-cookie,
 * and validate run for real, with only utils/jwt + utils/logger mocked.
 *
 * What this pins (the refactor's invariants):
 *  - authed routes still 401 without a token (never weakened),
 *  - open/SSE endpoints (stream, stream/register, profile/stream, feedback,
 *    public share links, coding stream ?token=) stay reachable anonymously,
 *  - a deep authed request (/coding/*, behind all 8 authed routers) runs
 *    authenticate EXACTLY ONCE — one JWT verify, one cm_access Set-Cookie.
 *
 * Rate limiters (scoped to /stream and /upload in app.ts) are app-level
 * concerns and deliberately omitted; they don't affect auth posture.
 */

import express, { Express } from 'express';
import cookieParser from 'cookie-parser';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { authenticate } from '../../middleware/auth';
import { verifyAccessToken } from '../../utils/jwt';

// ── Mocks (factories must be self-contained — no outer-scope references) ─────
jest.mock('../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));

// P3: platform.routes (mounted below) pulls config/database + error-handler +
// agent-auth → config/env, which calls process.exit(1) without env vars and
// kills the whole jest worker at import time. No test hits /platform endpoints
// over HTTP (only mount-order is asserted), so load-time stand-ins suffice.
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
// platform.routes also pulls middleware/redis-rate-limit-store → config/redis
// → config/env (same import-time exit); the store is never exercised here.
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(
      public statusCode: number,
      public message: string,
      public isOperational = true,
    ) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
jest.mock('../../middleware/agent-auth', () => ({
  __esModule: true,
  authenticatePlatform: (_req: any, _res: any, next: any) => next(),
  requireScope: () => (_req: any, _res: any, next: any) => next(),
  rejectAgentToken: (_req: any, _res: any, next: any) => next(),
  hashAgentToken: (t: string) => t,
  AGENT_TOKEN_PREFIX: 'dgt_',
  // zod v4 builds z.enum() EAGERLY at schema-construction (import) time —
  // platform.validation's z.enum(AGENT_TOKEN_SCOPES) throws on a mock that
  // omits the array (v3 tolerated it lazily). The REAL array lives in
  // agent-auth; mirror it so the mounted routes load.
  AGENT_TOKEN_SCOPES: [
    'chats:read', 'chats:write', 'folders:read', 'folders:write',
    'schedules:write', 'code:run',
  ],
}));
jest.mock('./platform/platform.service', () => ({ __esModule: true }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

jest.mock('./digby.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
// Client-error ingest (ticket d4e643a5) is a NAMED controller export that
// digby-open.routes imports from its own module, so the Proxy above does
// not reach it. Same stand-in shape, both export forms — this suite pins AUTH
// POSTURE, and the real handler (logger/scan/throttle) is exercised end-to-end
// by client-errors/client-error.endpoint.test.ts.
jest.mock('./client-errors/client-error.controller', () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    default: { report: handler },
    clientErrorController: { report: handler },
    // express requires a callable middleware; a no-op keeps the route loadable
    // (this suite pins auth posture, and the real 16 KB cap is exercised by
    // client-errors/client-error.endpoint.test.ts).
    clientErrorBodyParser: (_req: any, _res: any, next: any) => next(),
  };
});
jest.mock('./sharing.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./projects.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./canvas.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./children.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./documents.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./coding/coding.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./coding/coding-stream.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./confirmations.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./coding/coding-preview.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
jest.mock('./upload.controller', () => ({
  uploadMiddleware: (_req: any, _res: any, next: any) => next(),
  processUpload: (_req: any, res: any) => res.status(200).json({ ok: true }),
}));
// Generated files (agent document tools): the download twin lives on a
// pre-guard query-token router; list/delete + Bearer download behind the guard.
jest.mock('./generated-files.controller', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (_req: any, res: any) => res.status(200).json({ ok: true }) }),
}));
// Per-chat inbound webhooks (2026-08-23): named exports — the fire handler
// (open router) and the owner-only lifecycle handlers (authed router).
jest.mock('./webhook.controller', () => ({
  __esModule: true,
  fireWebhook: (_req: any, res: any) => res.status(200).json({ ok: true }),
  getChatWebhook: (_req: any, res: any) => res.status(200).json({ ok: true }),
  createChatWebhook: (_req: any, res: any) => res.status(200).json({ ok: true }),
  deleteChatWebhook: (_req: any, res: any) => res.status(200).json({ ok: true }),
}));
// Inbound channels (AGT-2): named handler exports — the provider webhooks
// (open router, signature-verified INSIDE the handler) and the user routes
// (per-route authenticate + rejectChild). Posture is under test, not the
// handlers (inbound/inbound.controller.test.ts drives those over HTTP).
jest.mock('./inbound/inbound.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    slackEvents: ok, discordInteractions: ok, whatsappVerify: ok, whatsappWebhook: ok, inboundEmail: ok,
    slackInteractivity: ok, teamsMessages: ok, // SUP-3: offer buttons (Slack signature) + Teams activities (Bot Framework JWT)
    signalWebhook: ok, matrixEvents: ok, homeassistantWebhook: ok, // Self-host gateways (token/HMAC verified inside handler)
    listChannels: ok, createPairingCode: ok, updateChannel: ok, unlinkChannel: ok,
    imessageInbound: ok, imessageInboundConfig: ok,
  };
});
// Saved prompts (CHAT-9): named handler exports — the real router, zod schemas
// and rejectChild run; the handlers answer 200 (the service is covered by
// prompts/prompt-templates.routes.test.ts).
jest.mock('./prompts/prompt-templates.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return { __esModule: true, listPrompts: ok, createPrompt: ok, getPrompt: ok, updatePrompt: ok, deletePrompt: ok };
});
// User skills (ENG-6): same shape — the real router, zod schemas and
// rejectChild run; the handlers answer 200 (the service is covered by
// skills/user-skills.routes.test.ts).
jest.mock('./skills/user-skills.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    listSkills: ok, createSkill: ok, importSkill: ok, importSkillFromUrl: ok, getSkillHub: ok, postSkillHubPreview: ok, getSkill: ok, updateSkill: ok, deleteSkill: ok,
    getSkillRoi: ok, recordSkillRoiOutcome: ok, getSkillCurator: ok, postSkillCuratorAction: ok, postSkillCuratorMerge: ok, postSkillCuratorDismissOverlap: ok, postSkillPin: ok, learnSkillFromChat: ok,
    listSkillRevisionsHandler: ok, rollbackSkillRevisionHandler: ok, listRevisionsForSkillHandler: ok, listReferencesForSkillHandler: ok,
    previewSkillBlueprintHandler: ok, getSkillHygieneHandler: ok, exportSkillBlueprintHandler: ok,
  };
});
// Skill registry + suggestions + registry admin (ENG-20): the real router, zod
// schemas and rejectChild run; the USER handlers answer 200 (the services are
// covered by skills/skill-registry.*.test.ts); the ADMIN handlers are the real
// ones, whose admin check answers 403 before anything is read.
jest.mock('./skills/skill-registry.controller', () => {
  const actual = jest.requireActual('./skills/skill-registry.controller');
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true, ...actual,
    listRegistry: ok, getRegistrySkill: ok, installSkill: ok, updateInstall: ok, uninstallSkill: ok,
    listSkillSuggestions: ok, getSkillSuggestion: ok, updateSkillSuggestion: ok, acceptSkillSuggestion: ok, rejectSkillSuggestion: ok, deleteSkillSuggestion: ok,
  };
});
// Approval rules (SUP-1): same shape — the real router, zod schemas and
// rejectChild run; the handlers answer 200 (the service is covered by
// action-rules/action-rules.routes.test.ts).
jest.mock('./action-rules/action-rules.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return { __esModule: true, listRules: ok, createRule: ok, getRule: ok, updateRule: ok, deleteRule: ok };
});
// Assistants (CHAT-11): same shape — the real router, zod schemas and
// rejectChild run; the handlers answer 200 (the service and the access matrix
// are covered by assistants/assistants.routes.test.ts).
jest.mock('./assistants/assistants.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    list: ok, gallery: ok, meta: ok, groups: ok, create: ok, get: ok, update: ok, remove: ok,
    duplicate: ok, shares: ok, share: ok, unshare: ok, startChat: ok,
  };
});

// Chat capabilities (F1, owner 2026-11-22 "everything is a chat")
jest.mock('./chat-capabilities/chat-capabilities.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return { __esModule: true, getCapabilities: ok, changeCapability: ok, templates: ok, fromTemplate: ok };
});
// G14 Memory, Knowledge Graph & Style Studio: real router, zod schemas and rejectChild run.
jest.mock('./memory/memory-studio.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    getKnowledgeGraphHandler: ok,
    expireKnowledgeGraphEdgeHandler: ok,
    listLearningsHandler: ok,
    patchLearningHandler: ok,
    getWritingStyleHandler: ok,
    putWritingStyleHandler: ok,
    getFactHistoryHandler: ok,
  };
});

// Named agents (SUP-2): same shape — the real router, zod schemas and
// rejectChild run; the handlers answer 200 (the service, owner-only tenancy and
// the run semantics are covered by named-agents/named-agents.routes.test.ts).
jest.mock('./named-agents/named-agents.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    list: ok, meta: ok, activity: ok, create: ok, get: ok, update: ok, remove: ok, handoff: ok, pause: ok, resume: ok, stop: ok,
    addSchedule: ok, updateSchedule: ok, removeSchedule: ok, memories: ok, addMemory: ok, removeMemory: ok, shareMemory: ok,
    // SUP-3: channel bindings + channel-shareable memory
    updateMemory: ok, channels: ok, addChannel: ok, updateChannel: ok, removeChannel: ok,
    // SUP-5: proactive work + findings
    proactive: ok, updateProactive: ok, runProactive: ok, findings: ok, updateFinding: ok,
    // SUP-8: the mobile widgets' counts-only summary
    widgetSummary: ok,
  };
});
// SUP-6 team agents: the same shape (their handlers live in named-agents/team/team.controller.ts).
jest.mock('./named-agents/team/team.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    openThread: ok, team: ok, publish: ok, unpublish: ok, updateTeam: ok, addMember: ok, updateMember: ok, removeMember: ok,
    learnings: ok, createLearning: ok, reviewLearning: ok, removeLearning: ok, analytics: ok,
  };
});

// Meetings (SUP-4): same shape — the real router, zod schemas and rejectChild
// run; the handlers answer 200 (the service, owner-only tenancy, the start /
// leave lifecycle and the settings are covered by meetings/meetings.routes.test.ts).
jest.mock('./meetings/meetings.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return { __esModule: true, meta: ok, admin: ok, list: ok, start: ok, upcoming: ok, getSettings: ok, putSettings: ok, get: ok, leave: ok, localStart: ok, localLines: ok, localFinish: ok };
});

// Telephony (SUP-7): the signed-in routes — the real router, zod schemas and
// rejectChild run; the handlers answer 200 (the service, tenancy and the admin
// checks are covered by telephony/telephony.routes.test.ts) — and the OPEN
// provider webhooks, whose handlers verify the provider signature inside
// (telephony/telephony-webhooks.test.ts drives those over HTTP).
jest.mock('./telephony/telephony.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    me: ok, startVerify: ok, confirmVerify: ok, removePhone: ok, updateMyLine: ok, myActivity: ok, call: ok, agentPhone: ok, updateAgentPhone: ok,
    adminOverview: ok, adminSettings: ok, adminAddNumber: ok, adminUpdateNumber: ok, adminRemoveNumber: ok, adminLogs: ok,
  };
});
jest.mock('./telephony/telephony-webhooks', () => ({
  __esModule: true,
  telephonyWebhook: () => (_req: any, res: any) => res.status(200).json({ ok: true }),
}));

// Notes (CHAT-15): same shape — the real router, zod schemas and rejectChild
// run; the handlers answer 200 (owner-only tenancy, member reads, revisions,
// conflicts and attach are covered by notes/notes.routes.chat15.test.ts).
// Work sync (AGT-8): same shape — the real router, zod schemas and rejectChild
// run; the handlers answer 200 (own-source tenancy, admin-only, air-gap and the
// purge paths are covered by work-sync/work-sync.routes.agt8.test.ts).
jest.mock('./work-sync/work-sync.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return { __esModule: true, status: ok, enable: ok, update: ok, remove: ok, resync: ok, saveEnterpriseCred: ok, testEnterpriseCred: ok, deleteEnterpriseCred: ok, adminList: ok, adminTargets: ok, adminCreate: ok, adminUpdate: ok, adminRecrawl: ok, adminRemove: ok };
});

jest.mock('./notes/notes.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return { __esModule: true, list: ok, create: ok, get: ok, update: ok, remove: ok, revisions: ok, revision: ok, restore: ok, undo: ok, chatNotes: ok, chatNote: ok, attach: ok, detach: ok };
});

// Shared conversations (CHAT-14): same shape — the real routers, zod schemas and
// rejectChild run; the handlers answer 200 (membership / tenancy are covered by
// shared-chats/shared-chats.routes.test.ts over real HTTP with a stateful store).
jest.mock('./shared-chats/chat-members.controller', () => {
  const ok = (_req: any, res: any) => res.status(200).json({ ok: true });
  return {
    __esModule: true,
    people: ok, invite: ok, setRole: ok, remove: ok, settings: ok, sharedWithMe: ok, accept: ok, decline: ok, leave: ok, presence: ok, live: ok,
  };
});

// Push registration (M1): the REAL routes + middleware run (that's the
// posture under test) but the DB-touching service layer is stubbed — same
// pattern as every controller mock above.
jest.mock('./push/push.service', () => ({
  __esModule: true,
  registerPushToken: jest.fn().mockResolvedValue(undefined),
  unregisterPushToken: jest.fn().mockResolvedValue(undefined),
  pushTransportsConfigured: jest.fn(() => ({ expo: true, apns: false, fcm: false })),
}));
// Mobile push preferences (SUP-8): same router, real routes + middleware, stubbed storage.
jest.mock('./push/mobile-push', () => ({
  __esModule: true,
  ...jest.requireActual('./push/mobile-push'),
  loadMobilePushPrefs: jest.fn().mockResolvedValue({}),
  saveMobilePushPrefs: jest.fn().mockResolvedValue({}),
}));
// Browser Web Push (AGT-1): the /push/web/* routes share the push router —
// real routes + middleware, stubbed service layer.
jest.mock('./push/web-push.service', () => ({
  __esModule: true,
  getWebPushConfig: jest.fn().mockResolvedValue({ available: true, publicKey: 'stub', sovereign: false }),
  listWebPushSubscriptions: jest.fn().mockResolvedValue([]),
  saveWebPushSubscription: jest.fn().mockResolvedValue({ id: 'wp-stub' }),
  removeWebPushSubscriptionByEndpoint: jest.fn().mockResolvedValue(true),
  removeWebPushSubscriptionById: jest.fn().mockResolvedValue(true),
  notifyWebPush: jest.fn().mockResolvedValue({ sent: 0, pruned: 0, failed: 0 }),
  validateSubscriptionInput: jest.fn(() => ({ ok: true })),
}));

// Content reports (M2-prep): same pattern — real routes/middleware, stubbed
// service (the DB layer is not under posture test).
jest.mock('./reports/reports.service', () => ({
  __esModule: true,
  createContentReport: jest.fn().mockResolvedValue({ id: 'r-stub' }),
  listContentReports: jest.fn().mockResolvedValue([]),
  resolveContentReport: jest.fn().mockResolvedValue({ resolved: true }),
  REPORT_REASONS: [
    'hate_speech', 'harassment', 'sexual_content', 'violence', 'self_harm',
    'dangerous_acts', 'misinformation', 'illegal', 'spam', 'other',
  ],
  REPORT_SURFACES: ['mobile', 'web'],
}));

// First-party visitor analytics (owner 2026-10-07): the OPEN beacon handler + the admin reads — handlers mocked
// (posture, not the service, is under test); the real routes / middleware run.
jest.mock('./visitors/visitor.controller', () => ({
  __esModule: true,
  postVisitEvents: (_req: any, res: any) => res.status(200).json({ ok: true }),
  getTrafficSources: (_req: any, res: any) => res.status(200).json({ ok: true }),
  getTrafficUsers: (_req: any, res: any) => res.status(200).json({ ok: true }),
  getTrafficFlow: (_req: any, res: any) => res.status(200).json({ ok: true }),
}));

// Integration sub-routers → empty Routers. Their PER-ROUTE authenticate is
// unchanged by this refactor (they live in the open router, before the guard),
// and importing the real ones would pull env-dependent services into the test.
jest.mock('./google/google-oauth.routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('./microsoft/microsoft-oauth.routes', () => ({ __esModule: true, default: require('express').Router() })); // AGT-3: posture pinned in microsoft/microsoft-route-posture.test.ts
jest.mock('./github/github-oauth.routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('./x/x-oauth.routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('./xero/xero-oauth.routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('./slack/slack-oauth.routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('./asana/asana-oauth.routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('./plaid/plaid.routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('./imessage/imessage.routes', () => ({ __esModule: true, default: require('express').Router() }));
jest.mock('./telegram/telegram.routes', () => ({ __esModule: true, default: require('express').Router() }));

jest.mock('./platform/user-usage-report.service', () => ({
  __esModule: true,
  getUserUsageReport: jest.fn().mockResolvedValue({
    window: '7d',
    since: '2026-12-22T00:00:00.000Z',
    until: '2026-12-29T00:00:00.000Z',
    bucketUnit: 'day',
    retentionDays: 30,
    totals: {
      tokensIn: 0, tokensCached: 0, tokensOut: 0, tokensTotal: 0, cacheHitPct: null,
      usd: 0, runs: 0, interactiveTokens: 0, automatedTokens: 0, interactiveUsd: 0, automatedUsd: 0,
      interactivePct: 0, automatedPct: 0, activeSessionsCount: 0, activeSchedulesCount: 0,
    },
    series: [],
    byEntityKind: [],
    byTrigger: [],
    byProject: [],
    byAgent: [],
    sessions: [],
    totalSessionsCount: 0,
    allowance: null,
  }),
}));

import publicShareRoutes from './public-share.routes';
import usageReportRoutes from './usage-report.routes';
import codingPublicRoutes from './coding/coding-public.routes';
import generatedFilesPublicRoutes from './generated-files-public.routes';
import digbyOpenRoutes from './digby-open.routes';
import modelEndpointsRoutes from './model-endpoints/model-endpoints.routes';
import memoryStudioRoutes from './memory/memory-studio.routes';
import digbyRoutes from './digby.routes';
import childrenRoutes from './children.routes';
import projectsRoutes from './projects.routes';
import platformRoutes from './platform/platform.routes';
import sharingRoutes from './sharing.routes';
import documentsRoutes from './documents.routes';
import generatedFilesRoutes from './generated-files.routes';
import canvasRoutes from './canvas.routes';
import codingRoutes from './coding/coding.routes';
import codingRolesRoutes from './coding/roles/coding-roles.routes';
import pluginRoutes from './plugins/plugins.routes';
import workspaceTargetRoutes from './coding/workspace/workspace-targets.routes';
import { webhookAuthedRoutes } from './webhook.routes';
import promptTemplateRoutes from './prompts/prompt-templates.routes';
import userSkillRoutes from './skills/user-skills.routes';
import skillRegistryRoutes from './skills/skill-registry.routes';
import actionRuleRoutes from './action-rules/action-rules.routes';
import assistantRoutes from './assistants/assistants.routes';
import chatCapabilityRoutes from './chat-capabilities/chat-capabilities.routes';
import namedAgentRoutes from './named-agents/named-agents.routes';
import meetingRoutes from './meetings/meetings.routes';
import noteRoutes from './notes/notes.routes';
import telephonyRoutes from './telephony/telephony.routes';
import telephonyWebhookRoutes from './telephony/telephony-webhooks.routes';
import workSyncRoutes from './work-sync/work-sync.routes';
import { sharedChatsRoutes, sharedChatsOpenRoutes } from './shared-chats/shared-chats.routes';
import { pushRoutes } from './push/push.routes';
import { reportsRoutes } from './reports/reports.routes';
import { visitorAdminRoutes } from './visitors/visitor.routes';
import trainingDataRoutes from './training/training-data.routes';

const mockedVerify = verifyAccessToken as jest.Mock;
const ADULT = { userId: 'u1', email: 'a@b.c', role: 'USER' };

/** Mirror of app.ts's /api/digby mount order (the ordering contract). */
function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/digby', publicShareRoutes);
  app.use('/api/digby', codingPublicRoutes);
  app.use('/api/digby', generatedFilesPublicRoutes); // query-token download twin — pre-guard
  app.use('/api/digby', digbyOpenRoutes);
  app.use('/api/digby', sharedChatsOpenRoutes); // CHAT-14 live room (SSE, ?token=) — open posture, handler self-checks (mirrors app.ts)
  app.use('/api/digby', telephonyWebhookRoutes); // SUP-7 telephony provider webhooks — open posture, signature-verified in the handler (mirrors app.ts)
  app.use('/api/digby/platform', platformRoutes); // P3 — self-authenticates (user JWT or scoped dgt_ token)
  app.use('/api/digby', authenticate); // ── the single guard ──
  // CHAT-11 assistants — post-guard and BEFORE every blanket-rejectChild router (app.ts mounts it right after
  // childrenRoutes, ahead of projectsRoutes; modelEndpointsRoutes, mounted early here, also carries one).
  app.use('/api/digby', assistantRoutes);
  app.use('/api/digby', chatCapabilityRoutes);
  app.use('/api/digby', modelEndpointsRoutes); // admin model registry (mounted like app.ts — the ghost-endpoint posture pins ride it)
  app.use('/api/digby', memoryStudioRoutes); // G14 Memory, Knowledge Graph & Style Studio — post-guard, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', usageReportRoutes); // User-scoped usage reporting (Account → Usage) — post-guard, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', digbyRoutes);
  app.use('/api/digby', childrenRoutes);
  app.use('/api/digby', projectsRoutes);
  app.use('/api/digby', sharingRoutes);
  app.use('/api/digby', documentsRoutes);
  app.use('/api/digby', generatedFilesRoutes); // list/delete + Bearer download — post-guard
  app.use('/api/digby', promptTemplateRoutes); // CHAT-9 saved prompts — post-guard, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', userSkillRoutes); // ENG-6 user skills — post-guard, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', skillRegistryRoutes); // ENG-20 skill registry / suggestions / registry admin — post-guard, per-route rejectChild, admin-gated per handler (mirrors app.ts)
  app.use('/api/digby', actionRuleRoutes); // SUP-1 approval rules — post-guard, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', namedAgentRoutes); // SUP-2 named agents — post-guard, owner-only, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', meetingRoutes); // SUP-4 meetings — post-guard, owner-only, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', noteRoutes); // CHAT-15 notes — post-guard, owner-only (members read a shared chat's attached notes), per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', telephonyRoutes); // SUP-7 telephony — post-guard, owner / admin-gated, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', workSyncRoutes); // AGT-8 work sync — post-guard, own sources / admin-only org sources, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', sharedChatsRoutes); // CHAT-14 shared conversations — post-guard, per-route rejectChild (mirrors app.ts)
  app.use('/api/digby', canvasRoutes);
  app.use('/api/digby', codingRoutes);
  app.use('/api/digby', codingRolesRoutes); // ENG-8 admin worker roles — post-guard, rejectChild, admin-gated per handler (mirrors app.ts)
  app.use('/api/digby', pluginRoutes); // ENG-9 admin instance plugins — post-guard, rejectChild, admin-gated per handler (mirrors app.ts)
  app.use('/api/digby', workspaceTargetRoutes); // ENG-11 workspace targets — post-guard, rejectChild, admin- / owner-gated per handler (mirrors app.ts)
  app.use('/api/digby', webhookAuthedRoutes); // webhook token lifecycle — owner-only, behind the guard (the OPEN fire router rides inside digbyOpenRoutes)
  app.use('/api/digby/push', pushRoutes); // mobile push registration — behind the guard (mirrors app.ts)
  app.use('/api/digby/reports', reportsRoutes); // content reports (M2-prep) — behind the guard (mirrors app.ts)
  app.use('/api/digby', visitorAdminRoutes); // visitor analytics admin reads — behind the guard (mirrors app.ts)
  app.use('/api/digby', trainingDataRoutes); // ENG-17 training trajectories — post-guard, rejectChild, admin-gated per handler (mirrors app.ts)
  return app;
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1'); // explicit host: the fetch targets 127.0.0.1 (port-0 wildcard binds can collide across jest workers)
  await new Promise<void>((resolve) => server.on('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockedVerify.mockImplementation((token: string) => {
    if (token === 'good-token') return ADULT;
    if (token === 'child-token') return { ...ADULT, isChild: true };
    throw new Error('bad token');
  });
});

/** Count cm_access Set-Cookie headers on a real HTTP response. */
function cmAccessCookies(res: globalThis.Response): string[] {
  const getSetCookie = (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie;
  return getSetCookie.call(res.headers).filter((c) => c.startsWith('cm_access='));
}

const bearer = { authorization: 'Bearer good-token' };

describe('app-level authenticate guard — authed posture preserved', () => {
  it('401s a no-token request to an authed route (GET /chats)', async () => {
    const res = await fetch(`${base}/api/digby/chats`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
  });

  it('401s an invalid Bearer token on an authed route', async () => {
    const res = await fetch(`${base}/api/digby/chats`, {
      headers: { authorization: 'Bearer nope' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid or expired token' });
  });

  it('401s a no-token request to children management (GET /children)', async () => {
    const res = await fetch(`${base}/api/digby/children`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
  });

  it('runs authenticate EXACTLY ONCE on a deep authed route (one verify, one cm_access cookie)', async () => {
    const res = await fetch(`${base}/api/digby/coding/projects`, { headers: bearer });
    expect(res.status).toBe(200);
    // The deep route sits behind all 8 authed routers — pre-refactor this
    // verified the JWT 8 times. Now: exactly one verify, one sliding re-issue.
    expect(mockedVerify).toHaveBeenCalledTimes(1);
    expect(mockedVerify).toHaveBeenCalledWith('good-token');
    expect(cmAccessCookies(res)).toHaveLength(1);
  });

  it('accepts the httpOnly cm_access cookie (no Bearer) on an authed route', async () => {
    const res = await fetch(`${base}/api/digby/chats`, {
      headers: { cookie: 'cm_access=good-token' },
    });
    expect(res.status).toBe(200);
    expect(mockedVerify).toHaveBeenCalledTimes(1);
    expect(cmAccessCookies(res)).toHaveLength(1);
  });

  it('keeps rejectChild wired off the guard: a child token is 403d from the adult workspace', async () => {
    const res = await fetch(`${base}/api/digby/projects`, {
      headers: { authorization: 'Bearer child-token' },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  // Saved prompts (CHAT-9): behind the single guard, adult-only.
  const PROMPT_ID = '123e4567-e89b-12d3-a456-426614174000';
  const PROMPT_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/prompts'],
    ['POST', '/api/digby/prompts', { name: 'Standup', command: 'standup', body: 'Summarize {{day}}' }],
    ['GET', `/api/digby/prompts/${PROMPT_ID}`],
    ['PATCH', `/api/digby/prompts/${PROMPT_ID}`, { name: 'Renamed' }],
    ['DELETE', `/api/digby/prompts/${PROMPT_ID}`],
  ];
  const promptFetch = (method: string, path: string, body: unknown, auth?: string) =>
    fetch(`${base}${path}`, {
      method,
      headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

  it('saved prompts (CHAT-9): 401 without a token on every route', async () => {
    for (const [method, path, body] of PROMPT_ROUTES) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('saved prompts (CHAT-9): a child token is 403d on every route', async () => {
    for (const [method, path, body] of PROMPT_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('saved prompts (CHAT-9): an adult token reaches every handler', async () => {
    for (const [method, path, body] of PROMPT_ROUTES) {
      expect((await promptFetch(method, path, body, 'good-token')).status).toBe(200);
    }
  });

  // User skills (ENG-6): behind the single guard, adult-only.
  const SKILL_ID = '123e4567-e89b-12d3-a456-426614174001';
  const SKILL_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/skills'],
    ['GET', '/api/digby/skills/hygiene'],
    ['POST', '/api/digby/skills/blueprint/preview', { content: '---\nname: a\ndescription: d\n---\nbody\n' }],
    ['GET', `/api/digby/skills/${SKILL_ID}/blueprint`],
    ['POST', '/api/digby/skills', { name: 'release-notes', description: 'Write release notes.', body: '1. List PRs' }],
    ['POST', '/api/digby/skills/import', { content: '---\nname: a\ndescription: d\n---\nbody\n' }],
    ['GET', '/api/digby/skills/revisions'],
    ['POST', '/api/digby/skills/revisions/srev_000000001_abcd1234_deadbeef/rollback', { mode: 'undo' }],
    ['GET', `/api/digby/skills/${SKILL_ID}/revisions`],
    ['GET', `/api/digby/skills/${SKILL_ID}/references`],
    ['GET', `/api/digby/skills/${SKILL_ID}`],
    ['PATCH', `/api/digby/skills/${SKILL_ID}`, { description: 'Renamed' }],
    ['DELETE', `/api/digby/skills/${SKILL_ID}`],
  ];

  it('user skills (ENG-6): 401 without a token on every route', async () => {
    for (const [method, path, body] of SKILL_ROUTES) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('user skills (ENG-6): a child token is 403d on every route', async () => {
    for (const [method, path, body] of SKILL_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('user skills (ENG-6): an adult token reaches every handler', async () => {
    for (const [method, path, body] of SKILL_ROUTES) {
      expect((await promptFetch(method, path, body, 'good-token')).status).toBe(200);
    }
  });

  // Approval rules (SUP-1): behind the single guard, adult-only.
  const RULE_ID = '123e4567-e89b-12d3-a456-426614174002';
  const ACTION_RULE_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/action-rules'],
    ['POST', '/api/digby/action-rules', { scope: 'category', match: 'email_send', decision: 'ask' }],
    ['GET', `/api/digby/action-rules/${RULE_ID}`],
    ['PATCH', `/api/digby/action-rules/${RULE_ID}`, { decision: 'handoff' }],
    ['DELETE', `/api/digby/action-rules/${RULE_ID}`],
  ];

  it('approval rules (SUP-1): 401 without a token on every route', async () => {
    for (const [method, path, body] of ACTION_RULE_ROUTES) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('approval rules (SUP-1): a child token is 403d on every route (kids cannot change confirmations)', async () => {
    for (const [method, path, body] of ACTION_RULE_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('approval rules (SUP-1): an adult token reaches every handler', async () => {
    for (const [method, path, body] of ACTION_RULE_ROUTES) {
      expect((await promptFetch(method, path, body, 'good-token')).status).toBe(200);
    }
  });

  // Memory, Knowledge Graph & Style Studio (G14): behind the single guard, adult-only.
  const MEMORY_STUDIO_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/memory-studio/knowledge-graph'],
    ['DELETE', '/api/digby/memory-studio/knowledge-graph/edges/edg_1234567890abcdef'],
    ['GET', '/api/digby/memory-studio/learnings'],
    ['PATCH', '/api/digby/memory-studio/learnings/lrn_1234567890ab', { status: 'active' }],
    ['GET', '/api/digby/memory-studio/style'],
    ['PUT', '/api/digby/memory-studio/style', { tone: 'direct', signOff: 'Thanks,' }],
    ['GET', '/api/digby/memory-studio/facts/history?key=location'],
  ];

  it('memory studio (G14): 401 without a token, 403 for a child, 200 for an adult', async () => {
    for (const [method, p, body] of MEMORY_STUDIO_ROUTES) {
      expect((await promptFetch(method, p, body)).status).toBe(401);
      const child = await promptFetch(method, p, body, 'child-token');
      expect(child.status).toBe(403);
      expect(await child.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
      expect((await promptFetch(method, p, body, 'good-token')).status).toBe(200);
    }
  });

  // Assistants (CHAT-11): behind the single guard (guests never reach them).
  // A Digby Kids account may LIST, READ and START A CHAT (the service narrows
  // a kid to its parent's / an admin's shares); every other route refuses it.
  const ASSISTANT_ID = '123e4567-e89b-12d3-a456-426614174003';
  const SHARE_ID = '123e4567-e89b-12d3-a456-426614174004';
  const ASSISTANT_KID_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/assistants'],
    ['GET', `/api/digby/assistants/${ASSISTANT_ID}`],
    ['POST', `/api/digby/assistants/${ASSISTANT_ID}/chats`],
  ];
  const ASSISTANT_ADULT_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/assistants/gallery?q=writer&limit=12'],
    ['GET', '/api/digby/assistants/meta'],
    ['GET', '/api/digby/assistants/groups'],
    ['POST', '/api/digby/assistants', { name: 'Brand writer', instructions: 'Write in our voice.', starters: ['Draft a post'] }],
    ['PATCH', `/api/digby/assistants/${ASSISTANT_ID}`, { description: 'Renamed' }],
    ['DELETE', `/api/digby/assistants/${ASSISTANT_ID}`],
    ['POST', `/api/digby/assistants/${ASSISTANT_ID}/duplicate`],
    ['GET', `/api/digby/assistants/${ASSISTANT_ID}/shares`],
    ['POST', `/api/digby/assistants/${ASSISTANT_ID}/shares`, { email: 'friend@example.com' }],
    ['DELETE', `/api/digby/assistants/${ASSISTANT_ID}/shares/${SHARE_ID}`],
  ];

  it('assistants (CHAT-11): 401 without a token on every route (guests have none)', async () => {
    for (const [method, path, body] of [...ASSISTANT_KID_ROUTES, ...ASSISTANT_ADULT_ROUTES]) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('assistants (CHAT-11): a child token is 403d on every create / edit / share / delete / duplicate / gallery route', async () => {
    for (const [method, path, body] of ASSISTANT_ADULT_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('assistants (CHAT-11): a child token reaches list / read / start-a-chat (scoped to parent or admin shares in the service)', async () => {
    for (const [method, path, body] of ASSISTANT_KID_ROUTES) {
      expect((await promptFetch(method, path, body, 'child-token')).status).toBe(200);
    }
  });

  it('assistants (CHAT-11): an adult token reaches every handler', async () => {
    for (const [method, path, body] of [...ASSISTANT_KID_ROUTES, ...ASSISTANT_ADULT_ROUTES]) {
      expect((await promptFetch(method, path, body, 'good-token')).status).toBe(200);
    }
  });

  // Chat capabilities (F1, owner 2026-11-22 "everything is a chat")
  const CAP_CHAT_ID = '123e4567-e89b-12d3-a456-426614174011';
  const CAP_TEMPLATE_ID = '123e4567-e89b-12d3-a456-426614174012';
  const CAPABILITY_KID_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/templates'],
    ['POST', `/api/digby/chats/from-template/${CAP_TEMPLATE_ID}`],
  ];
  const CAPABILITY_ADULT_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', `/api/digby/chats/${CAP_CHAT_ID}/capabilities`],
    ['POST', `/api/digby/chats/${CAP_CHAT_ID}/capabilities`, { kind: 'background.pause' }],
    ['POST', `/api/digby/chats/${CAP_CHAT_ID}/capabilities`, { kind: 'reach.connect', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L' }],
  ];

  it('chat capabilities (F1): 401 without a token on every route', async () => {
    for (const [method, p, body] of [...CAPABILITY_KID_ROUTES, ...CAPABILITY_ADULT_ROUTES]) {
      expect([method, p, (await promptFetch(method, p, body)).status]).toEqual([method, p, 401]);
    }
  });

  it('chat capabilities (F1): a child token is 403d on every capability route', async () => {
    for (const [method, p, body] of CAPABILITY_ADULT_ROUTES) {
      const res = await promptFetch(method, p, body, 'child-token');
      expect([method, p, res.status]).toEqual([method, p, 403]);
    }
  });

  it('chat capabilities (F1): a child token reaches the template list and start-from-template', async () => {
    for (const [method, p, body] of CAPABILITY_KID_ROUTES) {
      expect([method, p, (await promptFetch(method, p, body, 'child-token')).status]).toEqual([method, p, 200]);
    }
  });

  it('chat capabilities (F1): an adult token reaches every handler', async () => {
    for (const [method, p, body] of [...CAPABILITY_KID_ROUTES, ...CAPABILITY_ADULT_ROUTES]) {
      expect([method, p, (await promptFetch(method, p, body, 'good-token')).status]).toEqual([method, p, 200]);
    }
  });

  // Named agents (SUP-2): behind the single guard, adult-only on EVERY route.
  const AGENT_ID = '123e4567-e89b-12d3-a456-426614174005';
  const AGENT_SCHEDULE_ID = '123e4567-e89b-12d3-a456-426614174006';
  const AGENT_MEMORY_ID = '123e4567-e89b-12d3-a456-426614174007';
  const NAMED_AGENT_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/named-agents'],
    ['GET', '/api/digby/named-agents/meta'],
    ['GET', `/api/digby/named-agents/activity?agentId=${AGENT_ID}&limit=20`],
    ['POST', '/api/digby/named-agents', { name: 'Inbox triage', instructions: 'Sort my inbox.' }],
    ['GET', `/api/digby/named-agents/${AGENT_ID}`],
    ['PATCH', `/api/digby/named-agents/${AGENT_ID}`, { description: 'Sorts my inbox' }],
    ['DELETE', `/api/digby/named-agents/${AGENT_ID}`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/handoff`, { task: 'Summarise yesterday' }],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/pause`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/resume`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/stop`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/schedules`, { prompt: 'Triage', kind: 'recurring', intervalMinutes: 60 }],
    ['PATCH', `/api/digby/named-agents/${AGENT_ID}/schedules/${AGENT_SCHEDULE_ID}`, { enabled: false }],
    ['DELETE', `/api/digby/named-agents/${AGENT_ID}/schedules/${AGENT_SCHEDULE_ID}`],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/memories`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/memories`, { key: 'tone', value: 'brief' }],
    ['DELETE', `/api/digby/named-agents/${AGENT_ID}/memories/${AGENT_MEMORY_ID}`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/memories/${AGENT_MEMORY_ID}/share`],
    // SUP-3 — channel bindings and channel-shareable memory: the same posture (Digby Kids cannot bind).
    ['PATCH', `/api/digby/named-agents/${AGENT_ID}/memories/${AGENT_MEMORY_ID}`, { channelShareable: true }],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/channels`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/channels`, { provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L' }],
    ['PATCH', `/api/digby/named-agents/${AGENT_ID}/channels/bnd-1`, { mode: 'watch' }],
    ['DELETE', `/api/digby/named-agents/${AGENT_ID}/channels/bnd-1`],
    // SUP-5 — proactive work and its findings: the same posture (Digby Kids cannot enable it).
    ['GET', `/api/digby/named-agents/${AGENT_ID}/proactive`],
    ['PUT', `/api/digby/named-agents/${AGENT_ID}/proactive`, { enabled: true, sources: { mail: true } }],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/proactive/run`],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/findings?status=open&limit=20`],
    // SUP-8
    ['GET', '/api/digby/named-agents/widget-summary'],
    ['PATCH', `/api/digby/named-agents/${AGENT_ID}/findings/${AGENT_MEMORY_ID}`, { status: 'done' }],
    // SUP-6 — team agents (publish, roles, per-app identity, learnings, analytics): the same posture (Digby Kids cannot publish or join).
    ['POST', `/api/digby/named-agents/${AGENT_ID}/thread`],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/team`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/publish`, { organizationId: AGENT_SCHEDULE_ID }],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/unpublish`],
    ['PATCH', `/api/digby/named-agents/${AGENT_ID}/team`, { defaultRole: 'collaborator', identities: { connector_google: 'user' } }],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/team/members`, { identifier: 'ana@example.com', role: 'collaborator' }],
    ['PATCH', `/api/digby/named-agents/${AGENT_ID}/team/members/${AGENT_MEMORY_ID}`, { role: 'manager', acknowledgeManager: true }],
    ['DELETE', `/api/digby/named-agents/${AGENT_ID}/team/members/${AGENT_MEMORY_ID}`],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/learnings?status=proposed&limit=20`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/learnings`, { key: 'tone', value: 'brief' }],
    ['PATCH', `/api/digby/named-agents/${AGENT_ID}/learnings/${AGENT_MEMORY_ID}`, { action: 'approve' }],
    ['DELETE', `/api/digby/named-agents/${AGENT_ID}/learnings/${AGENT_MEMORY_ID}`],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/analytics?days=30`],
  ];

  it('named agents (SUP-2): 401 without a token on every route (guests have none)', async () => {
    for (const [method, path, body] of NAMED_AGENT_ROUTES) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('named agents (SUP-2): a child token is 403d on every route', async () => {
    for (const [method, path, body] of NAMED_AGENT_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('named agents (SUP-2): an adult token reaches every handler', async () => {
    for (const [method, path, body] of NAMED_AGENT_ROUTES) {
      expect((await promptFetch(method, path, body, 'good-token')).status).toBe(200);
    }
  });

  // Meetings (SUP-4): behind the single guard, adult-only on EVERY route.
  const MEETING_ID = '123e4567-e89b-12d3-a456-426614174008';
  const MEETING_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/meetings/meta'],
    ['PUT', '/api/digby/meetings/admin', { announceOnJoin: true }],
    ['POST', '/api/digby/meetings/local/start', { title: 'Local sync' }],
    ['POST', `/api/digby/meetings/local/${MEETING_ID}/lines`, { lines: [{ speaker: 'You', text: 'Hello' }] }],
    ['POST', `/api/digby/meetings/local/${MEETING_ID}/finish`],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/meetings?limit=10`],
    ['POST', `/api/digby/named-agents/${AGENT_ID}/meetings`, { url: 'https://meet.google.com/abc-defg-hij', title: 'Weekly sync' }],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/meetings/upcoming`],
    ['GET', `/api/digby/named-agents/${AGENT_ID}/meeting-settings`],
    ['PUT', `/api/digby/named-agents/${AGENT_ID}/meeting-settings`, { autoJoin: true, leadMinutes: 2 }],
    ['GET', `/api/digby/meetings/${MEETING_ID}?after=0`],
    ['POST', `/api/digby/meetings/${MEETING_ID}/leave`, { postSummary: false }],
  ];

  it('meetings (SUP-4): 401 without a token on every route (guests have none)', async () => {
    for (const [method, path, body] of MEETING_ROUTES) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('meetings (SUP-4): a child token is 403d on every route', async () => {
    for (const [method, path, body] of MEETING_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('meetings (SUP-4): an adult token reaches every handler', async () => {
    for (const [method, path, body] of MEETING_ROUTES) {
      expect([method, path, (await promptFetch(method, path, body, 'good-token')).status]).toEqual([method, path, 200]);
    }
  });

  // Shared conversations (CHAT-14): behind the single guard, adult-only on EVERY route.
  const SHARED_CHAT_ID = '123e4567-e89b-12d3-a456-426614174008';
  const SHARED_MEMBER_ID = '123e4567-e89b-12d3-a456-426614174009';
  const SHARED_CHAT_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/shared-chats'],
    ['POST', `/api/digby/shared-chats/${SHARED_CHAT_ID}/accept`],
    ['POST', `/api/digby/shared-chats/${SHARED_CHAT_ID}/decline`],
    ['POST', `/api/digby/shared-chats/${SHARED_CHAT_ID}/leave`],
    ['GET', `/api/digby/chats/${SHARED_CHAT_ID}/people`],
    ['POST', `/api/digby/chats/${SHARED_CHAT_ID}/people`, { identifier: 'ana@example.com', role: 'participant' }],
    ['PATCH', `/api/digby/chats/${SHARED_CHAT_ID}/people/${SHARED_MEMBER_ID}`, { role: 'viewer' }],
    ['DELETE', `/api/digby/chats/${SHARED_CHAT_ID}/people/${SHARED_MEMBER_ID}`],
    ['PUT', `/api/digby/chats/${SHARED_CHAT_ID}/share-settings`, { participantsUseOwnerTools: true }],
    ['POST', `/api/digby/chats/${SHARED_CHAT_ID}/presence`, { typing: true }],
  ];

  it('shared conversations (CHAT-14): 401 without a token on every authed route', async () => {
    for (const [method, path, body] of SHARED_CHAT_ROUTES) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('shared conversations (CHAT-14): a child token is 403d on every route', async () => {
    for (const [method, path, body] of SHARED_CHAT_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('shared conversations (CHAT-14): an adult token reaches every handler', async () => {
    for (const [method, path, body] of SHARED_CHAT_ROUTES) {
      expect((await promptFetch(method, path, body, 'good-token')).status).toBe(200);
    }
  });

  it('shared conversations (CHAT-14): the live room SSE stays on the open router (EventSource ?token=) — its handler self-checks', async () => {
    const res = await fetch(`${base}/api/digby/chats/${SHARED_CHAT_ID}/live`);
    expect(res.status).toBe(200); // reached the (mocked) handler, which answers 401 itself in production
  });

  // Notes (CHAT-15): behind the single guard, adult-only on EVERY route.
  const NOTE_ID = '123e4567-e89b-12d3-a456-42661417400c';
  const NOTE_REV_ID = '123e4567-e89b-12d3-a456-42661417400a';
  const NOTE_CHAT_ID = '123e4567-e89b-12d3-a456-42661417400b';
  const NOTE_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/notes?q=milk&pinned=true'],
    ['POST', '/api/digby/notes', { title: 'Groceries', body: '- eggs' }],
    ['GET', `/api/digby/notes/${NOTE_ID}`],
    ['PUT', `/api/digby/notes/${NOTE_ID}`, { body: '- eggs\n- milk', expectedVersion: 1 }],
    ['DELETE', `/api/digby/notes/${NOTE_ID}`],
    ['GET', `/api/digby/notes/${NOTE_ID}/revisions`],
    ['GET', `/api/digby/notes/${NOTE_ID}/revisions/${NOTE_REV_ID}`],
    ['POST', `/api/digby/notes/${NOTE_ID}/revisions/${NOTE_REV_ID}/restore`, { expectedVersion: 2 }],
    ['POST', `/api/digby/notes/${NOTE_ID}/undo`, { version: 2 }],
    ['GET', `/api/digby/chats/${NOTE_CHAT_ID}/notes`],
    ['GET', `/api/digby/chats/${NOTE_CHAT_ID}/notes/${NOTE_ID}`],
    ['POST', `/api/digby/chats/${NOTE_CHAT_ID}/notes`, { noteId: NOTE_ID }],
    ['DELETE', `/api/digby/chats/${NOTE_CHAT_ID}/notes/${NOTE_ID}`],
  ];

  // Work sync (AGT-8): behind the single guard, adult-only on EVERY route.
  const WS_ID = '123e4567-e89b-12d3-a456-42661417400d';
  const WORK_SYNC_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/work-sync/status'],
    ['POST', '/api/digby/work-sync/personal', { provider: 'microsoft' }],
    ['PATCH', `/api/digby/work-sync/personal/${WS_ID}`, { paused: true }],
    ['POST', `/api/digby/work-sync/personal/${WS_ID}/resync`],
    ['DELETE', `/api/digby/work-sync/personal/${WS_ID}`],
    ['GET', '/api/digby/work-sync/admin/sources'],
    ['GET', '/api/digby/work-sync/admin/targets?provider=microsoft&q=finance'],
    ['POST', '/api/digby/work-sync/admin/sources', { provider: 'google', target: { sharedDriveId: '0AbCdEf' } }],
    ['PATCH', `/api/digby/work-sync/admin/sources/${WS_ID}`, { permissionMode: 'direct_only' }],
    ['POST', `/api/digby/work-sync/admin/sources/${WS_ID}/recrawl`],
    ['DELETE', `/api/digby/work-sync/admin/sources/${WS_ID}`],
  ];

  it('work sync (AGT-8): 401 without a token on every route', async () => {
    for (const [method, path, body] of WORK_SYNC_ROUTES) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('work sync (AGT-8): a child token is 403d on every route', async () => {
    for (const [method, path, body] of WORK_SYNC_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('work sync (AGT-8): an adult token reaches every handler', async () => {
    for (const [method, path, body] of WORK_SYNC_ROUTES) {
      expect([method, path, (await promptFetch(method, path, body, 'good-token')).status]).toEqual([method, path, 200]);
    }
  });

  it('notes (CHAT-15): 401 without a token on every route (guests have none)', async () => {
    for (const [method, path, body] of NOTE_ROUTES) {
      expect((await promptFetch(method, path, body)).status).toBe(401);
    }
  });

  it('notes (CHAT-15): a child token is 403d on every route', async () => {
    for (const [method, path, body] of NOTE_ROUTES) {
      const res = await promptFetch(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('notes (CHAT-15): an adult token reaches every handler', async () => {
    for (const [method, path, body] of NOTE_ROUTES) {
      expect([method, path, (await promptFetch(method, path, body, 'good-token')).status]).toEqual([method, path, 200]);
    }
  });

  // Archive/restore (owner 2026-09-08): four authed POST routes — behind the
  // single guard (401 anonymous), reachable with a token (mocked handler 200).
  const ARCHIVE_ROUTES = [
    '/api/digby/chats/123e4567-e89b-12d3-a456-426614174000/archive',
    '/api/digby/chats/123e4567-e89b-12d3-a456-426614174000/restore',
    '/api/digby/projects/123e4567-e89b-12d3-a456-426614174000/archive',
    '/api/digby/projects/123e4567-e89b-12d3-a456-426614174000/restore',
  ];

  it('401s no-token requests to the archive/restore endpoints (authed posture)', async () => {
    for (const path of ARCHIVE_ROUTES) {
      const res = await fetch(`${base}${path}`, { method: 'POST' });
      expect(res.status).toBe(401);
    }
  });

  it('routes authenticated archive/restore requests through to their handlers', async () => {
    for (const path of ARCHIVE_ROUTES) {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: bearer });
      expect(res.status).toBe(200); // reached the mocked controller — route exists behind the guard
    }
  });
});

describe('app-level authenticate guard — open posture preserved', () => {
  it('lets an anonymous request reach GET /stream (open SSE endpoint)', async () => {
    const res = await fetch(`${base}/api/digby/stream`);
    expect(res.status).toBe(200); // reached the controller — NOT a guard 401
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('lets an anonymous request reach POST /stream/register (SSE pre-registration)', async () => {
    const res = await fetch(`${base}/api/digby/stream/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('lets an anonymous request reach GET /profile/stream (handler self-checks 401)', async () => {
    const res = await fetch(`${base}/api/digby/profile/stream?message=hi`);
    expect(res.status).toBe(200);
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('lets an anonymous request reach GET /session/:sessionId/state (guest resume, 2026-09-26 — anonymous-ONLY by design)', async () => {
    const res = await fetch(`${base}/api/digby/session/f47ac10b-58cc-4372-a567-0e02b2c3d479/state`);
    expect(res.status).toBe(200); // reached the (proxied) controller — NOT a guard 401
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  // Stream drops (2026-10-20): the GUEST reattach twin of /chats/:id/stream —
  // an anonymous EventSource, so it must stay in the OPEN router (the uuid in
  // the path is the credential, like /state); the handler 404s signed-in callers.
  it('lets an anonymous request reach GET /session/:sessionId/stream (guest reattach, 2026-10-20 — anonymous-ONLY by design)', async () => {
    const res = await fetch(`${base}/api/digby/session/f47ac10b-58cc-4372-a567-0e02b2c3d479/stream`);
    expect(res.status).toBe(200); // reached the (proxied) controller — NOT a guard 401
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('lets an anonymous request reach POST /feedback (validated, still open)', async () => {
    const res = await fetch(`${base}/api/digby/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: '123e4567-e89b-12d3-a456-426614174000', type: 'thumbs_up' }),
    });
    expect(res.status).toBe(200);
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('lets an anonymous request reach GET /shared/chat/:token (public share link)', async () => {
    const res = await fetch(`${base}/api/digby/shared/chat/some-share-token`);
    expect(res.status).toBe(200);
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  // Shared-chat generated images (generate_image tranche B, 2026-09-24): the
  // public page's figures fetch bytes from a token-scoped route on the SAME
  // no-auth router — a viewer without an account must reach it, and the
  // handler (not a guard) decides via the link + file↔chat binding.
  it('lets an anonymous request reach GET /shared/chat/:token/image/:fileId (shared-chat image bytes)', async () => {
    const res = await fetch(`${base}/api/digby/shared/chat/some-share-token/image/f1`);
    expect(res.status).toBe(200); // reached the (mocked) handler — NOT a guard 401
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('lets an anonymous request reach the coding SSE stream route (controller self-checks auth)', async () => {
    const res = await fetch(`${base}/api/digby/coding/sessions/s1/stream`);
    // optionalAuthenticate passes anonymous through; the REAL controller 401s.
    // The 200 from the mocked controller proves the app-level guard never ran.
    expect(res.status).toBe(200);
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('authenticates the coding SSE stream via ?token= (EventSource cannot set headers)', async () => {
    const res = await fetch(`${base}/api/digby/coding/sessions/s1/stream?token=good-token`);
    expect(res.status).toBe(200);
    expect(mockedVerify).toHaveBeenCalledWith('good-token');
    // Sliding re-issue happens in optionalAuthenticate too — still one cookie.
    expect(cmAccessCookies(res)).toHaveLength(1);
  });
});

describe('generated files — posture (review of #345)', () => {
  it('lets an anonymous request reach the query-token download twin (handler self-checks 401)', async () => {
    const res = await fetch(`${base}/api/digby/generated-files/f1/download`);
    // Reached the (mocked) handler — NOT a guard 401. The REAL handler 401s
    // anonymous callers itself (downloadGeneratedFile self-check).
    expect(res.status).toBe(200);
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('authenticates the download twin via ?token= (chat markdown links cannot send headers)', async () => {
    const res = await fetch(`${base}/api/digby/generated-files/f1/download?token=good-token`);
    expect(res.status).toBe(200);
    expect(mockedVerify).toHaveBeenCalledWith('good-token');
  });

  it('403s a child token on the query-token download twin (rejectChild — no kid bypass of the adult workspace)', async () => {
    const res = await fetch(`${base}/api/digby/generated-files/f1/download?token=child-token`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('401s a no-token request to the authed list route (GET /generated-files)', async () => {
    const res = await fetch(`${base}/api/digby/generated-files`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
  });

  it('403s a child token on the authed generated-files router (rejectChild)', async () => {
    const res = await fetch(`${base}/api/digby/generated-files`, {
      headers: { authorization: 'Bearer child-token' },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  // Inline IMAGE twin (generate_image, 2026-09-24): the transcript's <img src>
  // and Files thumbnails are cookie/query-token fetches — same pre-guard
  // posture as the download twin, and the same no-kid-bypass rule.
  it('lets an anonymous request reach the query-token INLINE twin (handler self-checks 401)', async () => {
    const res = await fetch(`${base}/api/digby/generated-files/f1/inline`);
    expect(res.status).toBe(200); // reached the (mocked) handler — NOT a guard 401
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('authenticates the inline twin via ?token= (an <img src> cannot send headers)', async () => {
    const res = await fetch(`${base}/api/digby/generated-files/f1/inline?token=good-token`);
    expect(res.status).toBe(200);
    expect(mockedVerify).toHaveBeenCalledWith('good-token');
  });

  it('403s a child token on the inline twin (rejectChild)', async () => {
    const res = await fetch(`${base}/api/digby/generated-files/f1/inline?token=child-token`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });
});

describe('image generation — posture (owner 2026-09-24)', () => {
  // POST /images/generate is the REST mirror of the generate_image tool: behind
  // the single guard (401 anonymous), rejectChild per-route (403 kids), and
  // reachable with a token (mocked handler 200).
  it('401s a no-token POST /images/generate', async () => {
    const res = await fetch(`${base}/api/digby/images/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'a red fox in the snow' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
  });

  it('403s a child token on POST /images/generate (rejectChild)', async () => {
    const res = await fetch(`${base}/api/digby/images/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer child-token' },
      body: JSON.stringify({ prompt: 'a red fox in the snow' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('routes an authenticated POST /images/generate through to the handler', async () => {
    const res = await fetch(`${base}/api/digby/images/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ prompt: 'a red fox in the snow' }),
    });
    expect(res.status).toBe(200); // reached the mocked controller — route exists behind the guard
    expect(mockedVerify).toHaveBeenCalledTimes(1);
  });
});

describe('per-chat inbound webhooks — posture (2026-08-23)', () => {
  it('lets an anonymous request reach POST /webhooks/:chatId/fire (self-authenticates via the per-chat bearer token — no session JWT)', async () => {
    const res = await fetch(`${base}/api/digby/webhooks/some-chat/fire`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200); // reached the (mocked) handler — NOT a guard 401
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('401s a no-token request to webhook token management (GET /chats/:id/webhook)', async () => {
    const res = await fetch(`${base}/api/digby/chats/some-chat/webhook`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
  });

  it('403s a child token on webhook token management (rejectChild — Digby Kids never mints an external wake into the adult pipeline)', async () => {
    const res = await fetch(`${base}/api/digby/chats/some-chat/webhook`, {
      headers: { authorization: 'Bearer child-token' },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });
});

describe('inbound channels — posture (AGT-2)', () => {
  // Provider webhooks: unauthenticated by SESSION (Slack, Discord, Meta and the
  // mail relay carry no JWT) — each handler verifies the provider SIGNATURE.
  const WEBHOOKS: Array<[string, string]> = [
    ['POST', '/api/digby/inbound/slack/events'],
    ['POST', '/api/digby/inbound/discord/interactions'],
    ['GET', '/api/digby/inbound/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1'],
    ['POST', '/api/digby/inbound/whatsapp/webhook'],
    ['POST', '/api/digby/inbound/email'],
    // SUP-3: Slack offer buttons (signing secret, like events) and Teams activities (Bot Framework JWT).
    ['POST', '/api/digby/inbound/slack/interactivity'],
    ['POST', '/api/digby/inbound/teams/messages'],
  ];
  it('lets an anonymous provider reach every webhook handler (signature-verified inside — never a guard 401)', async () => {
    for (const [method, path] of WEBHOOKS) {
      const res = await fetch(`${base}${path}`, { method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}) });
      expect(res.status).toBe(200);
    }
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  const USER_ROUTES: Array<[string, string]> = [
    ['GET', '/api/digby/inbound/channels'],
    ['POST', '/api/digby/inbound/slack/pairing-code'],
    ['PATCH', '/api/digby/inbound/imessage'],
    ['DELETE', '/api/digby/inbound/discord/link'],
  ];
  it('401s every user route without a token (per-route authenticate inside the open router)', async () => {
    for (const [method, path] of USER_ROUTES) {
      expect((await fetch(`${base}${path}`, { method })).status).toBe(401);
    }
  });
  it('403s a child token on every user route (rejectChild — Digby Kids never pairs an external channel)', async () => {
    for (const [method, path] of USER_ROUTES) {
      const res = await fetch(`${base}${path}`, { method, headers: { authorization: 'Bearer child-token' } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });
  it('an adult token reaches every user handler', async () => {
    for (const [method, path] of USER_ROUTES) {
      expect((await fetch(`${base}${path}`, { method, headers: bearer })).status).toBe(200);
    }
  });
  it('app.ts reads the signed webhooks RAW and bounded BEFORE express.json, and rate-limits them per IP', () => {
    const fs = require('fs');
    const path = require('path');
    const appSource: string = fs.readFileSync(path.resolve(__dirname, '../../app.ts'), 'utf8');
    const raw = appSource.indexOf("mountApi(app, '/inbound', inboundRawBody);");
    expect(raw).toBeGreaterThan(-1);
    expect(raw).toBeLessThan(appSource.indexOf("app.use(express.json({ limit: '75mb' }));"));
    expect(appSource).toContain("store: new RedisRateLimitStore('rl:inbound:')");
    expect(appSource).toContain("mountApi(app, '', inboundWebhookRateLimit);");
  });
});

describe('telephony — posture (SUP-7)', () => {
  // Provider webhooks: unauthenticated by SESSION (Twilio and Telnyx carry no
  // JWT) — each handler verifies the provider SIGNATURE over the raw body.
  const WEBHOOKS: Array<[string, string]> = [
    ['POST', '/api/digby/telephony/webhooks/twilio/sms'],
    ['POST', '/api/digby/telephony/webhooks/twilio/voice'],
    ['POST', '/api/digby/telephony/webhooks/twilio/status'],
    ['POST', '/api/digby/telephony/webhooks/twilio/recording'],
    ['POST', '/api/digby/telephony/webhooks/twilio/sms-status'],
    ['POST', '/api/digby/telephony/webhooks/telnyx'],
  ];
  it('lets an anonymous provider reach every webhook handler (signature-verified inside — never a guard 401)', async () => {
    for (const [method, path] of WEBHOOKS) {
      const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: '{}' });
      expect([path, res.status]).toEqual([path, 200]);
    }
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  const TEL_AGENT = '123e4567-e89b-12d3-a456-426614174010';
  const TEL_ID = '123e4567-e89b-12d3-a456-426614174011';
  const USER_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/telephony/me'],
    ['POST', '/api/digby/telephony/me/phone/verify', { phone: '+15145550123' }],
    ['POST', '/api/digby/telephony/me/phone/confirm', { code: '123456' }],
    ['DELETE', '/api/digby/telephony/me/phone'],
    ['PUT', '/api/digby/telephony/me/line', { greeting: 'Hello' }],
    ['GET', '/api/digby/telephony/me/activity'],
    ['GET', `/api/digby/telephony/calls/${TEL_ID}`],
    ['GET', `/api/digby/named-agents/${TEL_AGENT}/phone`],
    ['PUT', `/api/digby/named-agents/${TEL_AGENT}/phone`, { voicemailEnabled: false }],
    ['GET', '/api/digby/telephony/admin'],
    ['PUT', '/api/digby/telephony/admin/settings', { userMonthlySms: 100 }],
    ['POST', '/api/digby/telephony/admin/numbers', { e164: '+15145550100' }],
    ['PATCH', `/api/digby/telephony/admin/numbers/${TEL_ID}`, { label: 'Front desk' }],
    ['DELETE', `/api/digby/telephony/admin/numbers/${TEL_ID}`],
    ['GET', '/api/digby/telephony/admin/log?kind=calls'],
  ];
  const tfetch = (method: string, path: string, body?: unknown, token?: string) => fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  it('401s every signed-in route without a token', async () => {
    for (const [method, path, body] of USER_ROUTES) expect([path, (await tfetch(method, path, body)).status]).toEqual([path, 401]);
  });
  it('403s a child token on every signed-in route (Digby Kids never gets a phone)', async () => {
    for (const [method, path, body] of USER_ROUTES) {
      const res = await tfetch(method, path, body, 'child-token');
      expect([path, res.status]).toEqual([path, 403]);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });
  it('an adult token reaches every signed-in handler', async () => {
    for (const [method, path, body] of USER_ROUTES) expect([path, (await tfetch(method, path, body, 'good-token')).status]).toEqual([path, 200]);
  });
  it('app.ts reads the webhooks RAW before express.json, rate-limits them per IP, mounts them open and the rest behind the guard', () => {
    const fs = require('fs');
    const path = require('path');
    const appSource: string = fs.readFileSync(path.resolve(__dirname, '../../app.ts'), 'utf8');
    const raw = appSource.indexOf("mountApi(app, '/telephony/webhooks', telephonyRawBody);");
    expect(raw).toBeGreaterThan(-1);
    expect(raw).toBeLessThan(appSource.indexOf("app.use(express.json({ limit: '75mb' }));"));
    expect(appSource).toContain("store: new RedisRateLimitStore('rl:telephony:')");
    expect(appSource).toContain("mountApi(app, '', telephonyWebhookRateLimit);");
    const guard = appSource.indexOf("mountApi(app, '', authenticate);");
    expect(appSource.indexOf("mountApi(app, '', telephonyWebhookRoutes);")).toBeGreaterThan(-1);
    expect(appSource.indexOf("mountApi(app, '', telephonyWebhookRoutes);")).toBeLessThan(guard);
    expect(appSource.indexOf("mountApi(app, '', telephonyRoutes);")).toBeGreaterThan(guard);
  });
});

describe('mobile Bearer-on-SSE (M0 — roadmap §3.2 item 1)', () => {
  // The mobile client streams with expo/fetch, which CAN set request headers
  // (unlike EventSource) — so every SSE/adjacent open route must accept
  // `Authorization: Bearer` alongside the web's cm_access cookie / ?token=.
  // optionalAuthenticate checks the Bearer header FIRST (middleware/auth.ts);
  // these pin that contract per route so a future middleware reorder cannot
  // silently strand the mobile app. (The roadmap §3.2 "cookie-only" premise
  // was written 2026-09-24 before this was verified — Bearer has worked since
  // the middleware existed; these tests make it load-bearing.)
  const SSE_BEARER_ROUTES: Array<{ label: string; path: string; method?: string }> = [
    { label: 'unified chat run stream (GET /chats/:id/stream)', path: '/api/digby/chats/c1/stream' },
    { label: 'query stream (GET /stream)', path: '/api/digby/stream?message=hi&mode=single_thinking' },
    { label: 'stream pre-registration (POST /stream/register)', path: '/api/digby/stream/register', method: 'POST' },
    { label: 'profile stream (GET /profile/stream)', path: '/api/digby/profile/stream?message=hi' },
    { label: 'agent run attach (GET /agent/attach)', path: '/api/digby/agent/attach?chatId=c1' },
    { label: 'upload (POST /upload)', path: '/api/digby/upload', method: 'POST' },
  ];

  for (const route of SSE_BEARER_ROUTES) {
    it(`authenticates ${route.label} via Authorization: Bearer (no cookie, no query token)`, async () => {
      const res = await fetch(`${base}${route.path}`, {
        method: route.method ?? 'GET',
        headers: route.method === 'POST'
          ? { 'content-type': 'application/json', ...bearer }
          : bearer,
        ...(route.method === 'POST' ? { body: '{}' } : {}),
      });
      expect(res.status).toBe(200); // reached the (mocked) handler — NOT a guard 401
      expect(mockedVerify).toHaveBeenCalledWith('good-token');
      // Sliding re-issue fires on the Bearer path too — exactly one cookie.
      expect(cmAccessCookies(res)).toHaveLength(1);
    });
  }

  it('keeps ?token= working on the unified chat run stream (EventSource fallback)', async () => {
    const res = await fetch(`${base}/api/digby/chats/c1/stream?token=good-token`);
    expect(res.status).toBe(200);
    expect(mockedVerify).toHaveBeenCalledWith('good-token');
  });

  it('keeps the cm_access cookie working on the unified chat run stream (web path)', async () => {
    const res = await fetch(`${base}/api/digby/chats/c1/stream`, {
      headers: { cookie: 'cm_access=good-token' },
    });
    expect(res.status).toBe(200);
    expect(mockedVerify).toHaveBeenCalledWith('good-token');
  });

  it('lets an anonymous request reach the chat run stream (REAL handler self-checks 401)', async () => {
    const res = await fetch(`${base}/api/digby/chats/c1/stream`);
    // optionalAuthenticate passes anonymous through; the REAL streamChatRun
    // self-checks req.user?.id → 401 (digby.controller.ts). The 200 from
    // the mocked controller proves the app-level guard never ran.
    expect(res.status).toBe(200);
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('treats an INVALID Bearer on the chat run stream as anonymous (never a 500)', async () => {
    const res = await fetch(`${base}/api/digby/chats/c1/stream`, {
      headers: { authorization: 'Bearer garbage' },
    });
    // optionalAuthenticate swallows the verify failure and continues anonymous
    // — the handler's own 401 is the response. Never a middleware crash.
    expect(res.status).toBe(200); // mocked handler; REAL one 401s
    expect(mockedVerify).toHaveBeenCalledWith('garbage');
  });
});

describe('mobile push registration — posture (M1, roadmap §3.2 item 2)', () => {
  // POST /api/digby/push/register + DELETE /api/digby/push/:token
  // live BEHIND the single guard (a device token is per-user); GET /status is
  // the client's transport-availability probe on the same authed router.
  it('401s a no-token POST /push/register', async () => {
    const res = await fetch(`${base}/api/digby/push/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'a'.repeat(40) }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
  });

  it('403s a child token on POST /push/register (rejectChild — Digby Kids never push)', async () => {
    const res = await fetch(`${base}/api/digby/push/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer child-token' },
      body: JSON.stringify({ token: 'a'.repeat(40) }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('401s a no-token DELETE /push/:token', async () => {
    const res = await fetch(`${base}/api/digby/push/some-token`, { method: 'DELETE' });
    expect(res.status).toBe(401);
  });

  it('routes an authenticated POST /push/register through to the handler', async () => {
    const res = await fetch(`${base}/api/digby/push/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ token: 'a'.repeat(40), provider: 'expo', platform: 'ios' }),
    });
    // Reached the handler (mocked DB layer) — NOT a guard 401.
    expect(res.status).toBe(200);
  });
});

describe('mobile push preferences — posture (SUP-8)', () => {
  // GET/PUT /push/mobile/prefs live on the same authed push router: behind the
  // single guard, rejectChild; the caller's own row only (push/mobile-push.test.ts).
  it.each([['GET'], ['PUT']])('401s a no-token %s /push/mobile/prefs', async (method) => {
    const res = await fetch(`${base}/api/digby/push/mobile/prefs`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: '{}' }),
    });
    expect(res.status).toBe(401);
  });

  it('403s a child token (rejectChild — Digby Kids never push)', async () => {
    const res = await fetch(`${base}/api/digby/push/mobile/prefs`, { headers: { authorization: 'Bearer child-token' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('routes an authenticated GET / PUT through to the handler; PUT validates the body', async () => {
    expect((await fetch(`${base}/api/digby/push/mobile/prefs`, { headers: { ...bearer } })).status).toBe(200);
    const put = (body: unknown) => fetch(`${base}/api/digby/push/mobile/prefs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify(body),
    });
    const { saveMobilePushPrefs } = jest.requireMock('./push/mobile-push');
    saveMobilePushPrefs.mockClear();
    expect((await put({ showPreviews: true, quietHours: { startHour: 22, endHour: 7 }, categories: { findings: false } })).status).toBe(200);
    expect(saveMobilePushPrefs).toHaveBeenCalledTimes(1);
    // The zod schema refuses an out-of-range hour and an unknown category before the handler runs.
    expect((await put({ quietHours: { startHour: 25, endHour: 7 } })).status).not.toBe(200);
    expect((await put({ categories: { approve_from_lock_screen: true } })).status).not.toBe(200);
    expect(saveMobilePushPrefs).toHaveBeenCalledTimes(1);
  });
});

describe('browser Web Push — posture (AGT-1)', () => {
  // /push/web/* live on the same authed push router: behind the single guard,
  // rejectChild (Digby Kids never push). Ownership is pinned in
  // push/web-push.routes.test.ts.
  it.each([
    ['GET', '/push/web/config'],
    ['GET', '/push/web/subscriptions'],
    ['POST', '/push/web/subscriptions'],
    ['POST', '/push/web/subscriptions/remove'],
    ['DELETE', '/push/web/subscriptions/some-id'],
    ['POST', '/push/web/test'],
  ])('401s a no-token %s %s', async (method, p) => {
    const res = await fetch(`${base}/api/digby${p}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: '{}' }),
    });
    expect(res.status).toBe(401);
  });

  it('403s a child token on GET /push/web/config (rejectChild)', async () => {
    const res = await fetch(`${base}/api/digby/push/web/config`, { headers: { authorization: 'Bearer child-token' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('routes an authenticated GET /push/web/config through to the handler', async () => {
    const res = await fetch(`${base}/api/digby/push/web/config`, { headers: { ...bearer } });
    expect(res.status).toBe(200);
  });
});

describe('content reports — posture (M2-prep, guidelines 1.2/1.4)', () => {
  // POST /api/digby/reports (file) is any-authed-user behind the single
  // guard + rejectChild; GET / + POST /:id/review additionally admin-gated.
  it('401s a no-token POST /reports', async () => {
    const res = await fetch(`${base}/api/digby/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: 'c1', messageId: 'm1', reason: 'spam' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
  });

  it('403s a child token on POST /reports (rejectChild)', async () => {
    const res = await fetch(`${base}/api/digby/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer child-token' },
      body: JSON.stringify({ chatId: 'c1', messageId: 'm1', reason: 'spam' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
  });

  it('403s a non-admin GET /reports (moderation queue is admin-only)', async () => {
    const res = await fetch(`${base}/api/digby/reports`, { headers: bearer });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Admin access required' });
  });

  it('routes an authenticated POST /reports through to the handler', async () => {
    const res = await fetch(`${base}/api/digby/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ chatId: 'c1', messageId: 'm1', reason: 'spam' }),
    });
    // Reached the handler (mocked service layer) — NOT a guard 401.
    expect(res.status).toBe(201);
  });

  it('401s a no-token POST /reports/:id/review', async () => {
    const res = await fetch(`${base}/api/digby/reports/r1/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewAction: 'ok' }),
    });
    expect(res.status).toBe(401);
  });
});

/**
 * Static tripwire for the ordering contract in app.ts (adversarial-review
 * follow-up): the HTTP tests above MIRROR app.ts's mount order, so they cannot
 * catch a regression in app.ts itself — the guard deleted, duplicated, or
 * moved above an open router (the 2026-07-23 outage class in reverse). These
 * read the real sources and fail loudly if the contract is broken.
 */
describe('app.ts ordering contract — static tripwire', () => {
  const fs = require('fs');
  const path = require('path');
  const appSource: string = fs.readFileSync(path.resolve(__dirname, '../../app.ts'), 'utf8');

  const mountIndex = (needle: string): number => {
    const i = appSource.indexOf(needle);
    if (i === -1) throw new Error(`mount not found in app.ts: ${needle}`);
    return i;
  };

  it('mounts the single guard exactly once', () => {
    // Leg (b) phase 1: mounts go through mountApi, which places ONE stack at
    // each API prefix. The guard must still be declared exactly once in source
    // (it is then mounted once per prefix — correct, and still a single guard in
    // the chain for any given request). A raw app.use form would bypass the
    // prefix list, so it must not exist at all.
    const occurrences = appSource.split("mountApi(app, '', authenticate)").length - 1;
    expect(occurrences).toBe(1);
    expect(appSource).not.toContain("app.use('/api/digby', authenticate)");
  });

  it('orders open routers before the guard and authed routers after it', () => {
    const guard = mountIndex("mountApi(app, '', authenticate)");
    for (const open of [
      "mountApi(app, '', publicShareRoutes)",
      "mountApi(app, '', codingPublicRoutes)",
      "mountApi(app, '', generatedFilesPublicRoutes)",
      "mountApi(app, '', digbyOpenRoutes)",
      "mountApi(app, '/platform', platformRoutes)",
    ]) {
      expect(mountIndex(open)).toBeLessThan(guard);
    }
    for (const authed of [
      "mountApi(app, '', digbyRoutes)",
      "mountApi(app, '', childrenRoutes)",
      "mountApi(app, '', projectsRoutes)",
      "mountApi(app, '', sharingRoutes)",
      "mountApi(app, '', documentsRoutes)",
      "mountApi(app, '', generatedFilesRoutes)",
      "mountApi(app, '', canvasRoutes)",
      "mountApi(app, '', codingRoutes)",
      "mountApi(app, '', fleetRoutes)",
      "mountApi(app, '', webhookAuthedRoutes)",
      "mountApi(app, '', visitorAdminRoutes)",
      "mountApi(app, '', promptTemplateRoutes)",
      "mountApi(app, '', userSkillRoutes)",
      "mountApi(app, '', skillRegistryRoutes)",
      "mountApi(app, '', namedAgentRoutes)",
    ]) {
      expect(mountIndex(authed)).toBeGreaterThan(guard);
    }
  });

  it('assistants (CHAT-11) mount after the guard and BEFORE the first blanket-rejectChild router (kids reach list / read / start-a-chat)', () => {
    const guard = mountIndex("mountApi(app, '', authenticate)");
    const assistants = mountIndex("mountApi(app, '', assistantRoutes)");
    expect(assistants).toBeGreaterThan(guard);
    expect(assistants).toBeLessThan(mountIndex("mountApi(app, '', projectsRoutes)"));
  });

  it('no crossmodel route file re-introduces router.use(authenticate)', () => {
    const routeFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.routes.ts')) routeFiles.push(full);
      }
    };
    walk(__dirname);
    expect(routeFiles.length).toBeGreaterThan(10); // sanity: the scan ran
    for (const file of routeFiles) {
      const src: string = fs.readFileSync(file, 'utf8');
      // ^\s* anchors to real code — comments start with `//` or ` *`.
      expect(src).not.toMatch(/^\s*router\.use\(authenticate\)/m);
    }
  });

  it('open routers carry no bare router.use(middleware) that could end a fall-through request', () => {
    for (const file of [
      'public-share.routes.ts',
      'digby-open.routes.ts',
      'coding/coding-public.routes.ts',
      'generated-files-public.routes.ts',
    ]) {
      const src: string = fs.readFileSync(path.join(__dirname, file), 'utf8');
      // Prefix mounts (router.use('/google', sub)) are fine; bare middleware is not.
      expect(src).not.toMatch(/^\s*router\.use\((?!['"`])/m);
    }
  });
});

/**
 * ENG-12 — the Digby CLI API rides the platform router (OPEN section, self-
 * authenticating: user JWT or a scoped dgt_ agent token). The single guard must
 * never sit in front of it (an agent token would 401 there), and the platform's
 * own authentication must run BEFORE it. The real agent-token behavior (401 /
 * 403 insufficient_scope / child / ownership) is pinned over HTTP by
 * coding/code-cli.routes.eng12.test.ts.
 */
describe('Digby CLI routes (ENG-12) — posture', () => {
  const fs = require('fs');
  const path = require('path');

  it('are reached through the platform mount, not the single guard', async () => {
    // agent-auth is mocked to pass through without a user here, so a request that
    // REACHED the CLI controller gets its own 401 — the guard's would read "No token provided".
    for (const p of ['/api/digby/platform/code/status', '/api/digby/platform/code/sessions']) {
      const res = await fetch(`${base}${p}`);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Authentication required' });
      expect(cmAccessCookies(res)).toHaveLength(0);
    }
  });

  it('mount after the platform authentication, behind code:run + rejectChild', () => {
    const platformSrc: string = fs.readFileSync(path.join(__dirname, 'platform/platform.routes.ts'), 'utf8');
    const auth = platformSrc.indexOf('router.use(authenticatePlatform);');
    const mount = platformSrc.indexOf("router.use('/code', codeCliRoutes);");
    expect(auth).toBeGreaterThan(-1);
    expect(mount).toBeGreaterThan(auth);
    const cliSrc: string = fs.readFileSync(path.join(__dirname, 'coding/code-cli.routes.ts'), 'utf8');
    expect(cliSrc).toMatch(/^router\.use\(requireScope\('code:run'\)\);$/m);
    expect(cliSrc).toMatch(/^router\.use\(rejectChild\);$/m);
  });
});

describe('workspace targets (ENG-11 / SEC-9) — posture', () => {
  const ADMIN_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/admin/workspace-targets'],
    ['POST', '/api/digby/admin/workspace-targets', { name: 'Spark', type: 'docker' }],
    ['PUT', '/api/digby/admin/workspace-targets/t1', { enabled: false }],
    ['DELETE', '/api/digby/admin/workspace-targets/t1'],
    ['POST', '/api/digby/admin/workspace-targets/t1/test'],
    ['POST', '/api/digby/admin/workspace-targets/t1/host-key/scan', {}],
    ['POST', '/api/digby/admin/workspace-targets/t1/host-key/confirm', { fingerprint: 'SHA256:abcdefgh' }],
    ['PUT', '/api/digby/admin/workspace-settings', { untrustedNetworkOff: true }],
  ];
  const USER_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/coding/workspace-targets'],
    ['GET', '/api/digby/coding/sessions/s1/workspace'],
    ['PUT', '/api/digby/coding/sessions/s1/workspace', { networkMode: 'off' }],
    ['GET', '/api/digby/coding/projects/p1/workspace'],
    ['PUT', '/api/digby/coding/projects/p1/workspace', { networkMode: 'off' }],
  ];
  const send = (method: string, path: string, body: unknown, token?: string) => fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  it('401s every route without a token (behind the single guard)', async () => {
    for (const [method, path, body] of [...ADMIN_ROUTES, ...USER_ROUTES]) expect((await send(method, path, body)).status).toBe(401);
  });

  it('403s a child token on every route (rejectChild)', async () => {
    for (const [method, path, body] of [...ADMIN_ROUTES, ...USER_ROUTES]) {
      const res = await send(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('an authed NON-admin reaches the admin handlers, which 403 — never a router hole', async () => {
    for (const [method, path, body] of ADMIN_ROUTES) {
      const res = await send(method, path, body, 'good-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
    }
  });
});

describe('skill registry, suggestions and registry admin (ENG-20) — posture', () => {
  const ID = '123e4567-e89b-12d3-a456-426614174009';
  const USER_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/skill-registry'],
    ['GET', `/api/digby/skill-registry/${ID}`],
    ['POST', `/api/digby/skill-registry/${ID}/install`, {}],
    ['PATCH', `/api/digby/skill-registry/${ID}/install`, {}],
    ['DELETE', `/api/digby/skill-registry/${ID}/install`],
    ['GET', '/api/digby/skill-suggestions'],
    ['GET', `/api/digby/skill-suggestions/${ID}`],
    ['PATCH', `/api/digby/skill-suggestions/${ID}`, { description: 'Better.' }],
    ['POST', `/api/digby/skill-suggestions/${ID}/accept`, {}],
    ['POST', `/api/digby/skill-suggestions/${ID}/reject`],
    ['DELETE', `/api/digby/skill-suggestions/${ID}`],
  ];
  const ADMIN_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/admin/skill-registry'],
    ['POST', '/api/digby/admin/skill-registry/scan', { name: 'a', description: 'd', body: 'b' }],
    ['POST', '/api/digby/admin/skill-registry/publish', { name: 'a', description: 'd', body: 'b' }],
    ['POST', '/api/digby/admin/skill-registry/import', { bundle: '{}' }],
    ['GET', '/api/digby/admin/skill-registry/export'],
    ['GET', `/api/digby/admin/skill-registry/versions/${ID}`],
    ['POST', `/api/digby/admin/skill-registry/versions/${ID}/revoke`, { reason: 'Outdated' }],
  ];
  const send = (method: string, path: string, body: unknown, token?: string) => fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  it('401s every route without a token (behind the single guard)', async () => {
    for (const [method, path, body] of [...USER_ROUTES, ...ADMIN_ROUTES]) expect([path, (await send(method, path, body)).status]).toEqual([path, 401]);
  });

  it('403s a child token on every route (rejectChild)', async () => {
    for (const [method, path, body] of [...USER_ROUTES, ...ADMIN_ROUTES]) {
      const res = await send(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('an adult reaches every user handler', async () => {
    for (const [method, path, body] of USER_ROUTES) expect([path, (await send(method, path, body, 'good-token')).status]).toEqual([path, 200]);
  });

  it('an authed NON-admin reaches the admin handlers, which 403 — never a router hole', async () => {
    for (const [method, path, body] of ADMIN_ROUTES) {
      const res = await send(method, path, body, 'good-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
    }
  });
});

describe('admin instance plugins (ENG-9) — posture', () => {
  const PLUGIN_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/admin/plugins'],
    ['PUT', '/api/digby/admin/plugins/audit-log', { enabled: true }],
  ];
  const send = (method: string, path: string, body: unknown, token?: string) => fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  it('401s every route without a token (behind the single guard)', async () => {
    for (const [method, path, body] of PLUGIN_ROUTES) expect((await send(method, path, body)).status).toBe(401);
  });

  it('403s a child token on every route (rejectChild)', async () => {
    for (const [method, path, body] of PLUGIN_ROUTES) {
      const res = await send(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('an authed NON-admin reaches the handler, which 403s — never a router hole', async () => {
    for (const [method, path, body] of PLUGIN_ROUTES) {
      const res = await send(method, path, body, 'good-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
    }
  });
});

describe('training trajectories (ENG-17) — posture', () => {
  const ADMIN_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/admin/training-data'],
    ['PUT', '/api/digby/admin/training-data/config', { enabled: true }],
    ['POST', '/api/digby/admin/training-data/exports', { since: '2026-11-01' }],
    ['GET', '/api/digby/admin/training-data/exports'],
    ['GET', '/api/digby/admin/training-data/exports/tx_0123456789abcdef'],
    ['GET', '/api/digby/admin/training-data/exports/tx_0123456789abcdef/download'],
    ['DELETE', '/api/digby/admin/training-data/exports/tx_0123456789abcdef'],
    ['GET', '/api/digby/admin/training-data/stream?since=2026-11-01'],
    ['POST', '/api/digby/admin/training-data/stats', { since: '2026-11-01' }],
  ];
  const USER_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/training-data/me'],
    ['PUT', '/api/digby/training-data/me', { choice: 'in' }],
  ];
  const send = (method: string, path: string, body: unknown, token?: string) => fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  it('401s every route without a token (behind the single guard)', async () => {
    for (const [method, path, body] of [...ADMIN_ROUTES, ...USER_ROUTES]) expect((await send(method, path, body)).status).toBe(401);
  });

  it('403s a child token on every route (rejectChild) — a kid has no training-data switch', async () => {
    for (const [method, path, body] of [...ADMIN_ROUTES, ...USER_ROUTES]) {
      const res = await send(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('an authed NON-admin reaches the admin handlers, which 403 — never a router hole', async () => {
    for (const [method, path, body] of ADMIN_ROUTES) {
      const res = await send(method, path, body, 'good-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
    }
  });
});

describe('admin worker roles (ENG-8) — posture', () => {
  const ROLE_ROUTES: Array<[string, string, unknown?]> = [
    ['GET', '/api/digby/admin/coding-roles'],
    ['PUT', '/api/digby/admin/coding-roles/doc_auditor', { label: 'Doc auditor' }],
    ['DELETE', '/api/digby/admin/coding-roles/doc_auditor'],
    ['POST', '/api/digby/admin/coding-roles/restore-builtins'],
  ];
  const send = (method: string, path: string, body: unknown, token?: string) => fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  it('401s every route without a token (behind the single guard)', async () => {
    for (const [method, path, body] of ROLE_ROUTES) expect((await send(method, path, body)).status).toBe(401);
  });

  it('403s a child token on every route (rejectChild)', async () => {
    for (const [method, path, body] of ROLE_ROUTES) {
      const res = await send(method, path, body, 'child-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
  });

  it('an authed NON-admin reaches the handler, which 403s — never a router hole', async () => {
    for (const [method, path, body] of ROLE_ROUTES) {
      const res = await send(method, path, body, 'good-token');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
    }
  });
});

describe('supervisor OFF switch — admin settings posture (owner 2026-09-26)', () => {
  it('401s a no-token GET /admin/settings/supervisors (authed router, behind the guard)', async () => {
    const res = await fetch(`${base}/api/digby/admin/settings/supervisors`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'No token provided' });
  });

  it('routes an authenticated GET /admin/settings/supervisors and PUT /admin/settings/fleet_supervisor_enabled to their handlers (the handler owns the admin check)', async () => {
    const get = await fetch(`${base}/api/digby/admin/settings/supervisors`, { headers: bearer });
    expect(get.status).toBe(200);
    const put = await fetch(`${base}/api/digby/admin/settings/fleet_supervisor_enabled`, {
      method: 'PUT', headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify({ value: '0' }),
    });
    expect(put.status).toBe(200);
  });

  it('401s a no-token PUT on the switch key (never weakened by the GET addition)', async () => {
    const put = await fetch(`${base}/api/digby/admin/settings/project_supervisors_enabled`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: '0' }),
    });
    expect(put.status).toBe(401);
  });

  it('ghost endpoint designation (owner 2026-10-22): 401s a no-token GET/PUT — mounted behind the authed router, the handler owns the admin check', async () => {
    const get = await fetch(`${base}/api/digby/admin/model-roles/ghost-endpoint`);
    expect(get.status).toBe(401);
    const put = await fetch(`${base}/api/digby/admin/model-roles/ghost-endpoint`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ spec: 'homelab:m' }),
    });
    expect(put.status).toBe(401);
    // an authed (non-admin) caller reaches the HANDLER, which 403s — never a router hole
    const authed = await fetch(`${base}/api/digby/admin/model-roles/ghost-endpoint`, { headers: bearer });
    expect([200, 403]).toContain(authed.status);
  });
});

describe('first-party visitor analytics — posture (owner 2026-10-07)', () => {
  it('lets an ANONYMOUS visitor reach POST /visit-events (open router, no guard 401) — JSON and sendBeacon text/plain', async () => {
    const json = await fetch(`${base}/api/digby/visit-events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(json.status).toBe(200); // reached the (mocked) handler
    const beacon = await fetch(`${base}/api/digby/visit-events`, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: '{}' });
    expect(beacon.status).toBe(200);
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('a signed-in visitor is identified on POST /visit-events (optionalAuthenticate — the stitching path)', async () => {
    const res = await fetch(`${base}/api/digby/visit-events`, { method: 'POST', headers: { ...bearer, 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    expect(mockedVerify).toHaveBeenCalledWith('good-token');
  });

  it.each(['sources', 'users', 'flow'])('401s a no-token GET /admin/traffic/%s (authed router, behind the guard)', async (p) => {
    const res = await fetch(`${base}/api/digby/admin/traffic/${p}`);
    expect(res.status).toBe(401);
  });

  it.each(['sources', 'users', 'flow'])('routes an authenticated GET /admin/traffic/%s to its handler (the handler owns the admin check)', async (p) => {
    const res = await fetch(`${base}/api/digby/admin/traffic/${p}`, { headers: bearer });
    expect(res.status).toBe(200);
  });

  it('app.ts rate-limits /visit-events per client (hashed ip key) and globally', () => {
    const fs = require('fs');
    const path = require('path');
    const appSource: string = fs.readFileSync(path.resolve(__dirname, '../../app.ts'), 'utf8');
    expect(appSource).toContain("store: new RedisRateLimitStore('rl:visit:')");
    expect(appSource).toContain("store: new RedisRateLimitStore('rl:visitall:')");
    expect(appSource).toContain('keyGenerator: (req) => `c:${hashIp(clientIpForHash(req as any)) ?? \'noip\'}`');
    expect(appSource).toContain('mountApi(app, \'\', visitEventsClientRateLimit, visitEventsGlobalRateLimit);');
  });
});

/**
 * Client UI error capture (ticket d4e643a5, 2026-11-06). The endpoint MUST stay
 * reachable without a token: a crashing tab may be signed out, and a crash
 * inside the LOGIN FLOW has no credential to send at all. Moving this route
 * behind the app-level guard would silently make the feature a no-op for
 * exactly the failures that matter most, so the posture is pinned here beside
 * /visit-events rather than left to convention.
 */
describe('client error ingest — posture (ticket d4e643a5)', () => {
  it('lets an ANONYMOUS tab reach POST /client-error (open router, no guard 401)', async () => {
    const res = await fetch(`${base}/api/digby/client-error`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'TypeError: anonymous crash', source: 'onerror' }),
    });
    expect(res.status).toBe(200); // reached the (mocked) handler, never the guard
    expect(mockedVerify).not.toHaveBeenCalled();
  });

  it('a signed-in tab is identified on POST /client-error (optionalAuthenticate links the report)', async () => {
    const res = await fetch(`${base}/api/digby/client-error`, {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'TypeError: signed-in crash', source: 'onerror' }),
    });
    expect(res.status).toBe(200);
    expect(mockedVerify).toHaveBeenCalledWith('good-token');
  });

  it('a body with no message is rejected by the schema BEFORE the handler (no empty rows in app_error_logs)', async () => {
    const res = await fetch(`${base}/api/digby/client-error`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'onerror' }),
    });
    // This harness mounts NO error handler (it pins auth posture), so a zod
    // rejection surfaces as express's default 500 rather than the app's mapped
    // 400 (middleware/error-handler.ts:122). What it CAN prove is the thing
    // that matters here: the mocked handler never answered 200 — validation
    // runs BEFORE the ingest seam, so an empty message can never be written.
    // The real 400 is pinned end-to-end in client-errors/client-error.endpoint.test.ts.
    expect(res.status).not.toBe(200);
  });

  it('app.ts rate-limits /client-error per client (hashed ip key) and globally', () => {
    const fs = require('fs');
    const path = require('path');
    const appSource: string = fs.readFileSync(path.resolve(__dirname, '../../app.ts'), 'utf8');
    expect(appSource).toContain("store: new RedisRateLimitStore('rl:clienterr:')");
    expect(appSource).toContain("store: new RedisRateLimitStore('rl:clienterrall:')");
    expect(appSource).toContain('mountApi(app, \'\', clientErrorClientRateLimit, clientErrorGlobalRateLimit);');
  });
});

describe('usage report route posture — Account → Usage', () => {
  it('protects GET /usage/report behind authenticate (401) + rejectChild (403) + adult (200)', async () => {
    const url = `${base}/api/digby/usage/report?window=7d`;
    expect((await fetch(url)).status).toBe(401);
    const child = await fetch(url, { headers: { authorization: 'Bearer child-token' } });
    expect(child.status).toBe(403);
    expect(await child.json()).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    const adult = await fetch(url, { headers: { authorization: 'Bearer good-token' } });
    expect(adult.status).toBe(200);
    const body = await adult.json();
    expect(body).toMatchObject({ success: true, data: { window: '7d' } });
  });
});
