/**
 * SUP-3 — is a provider set up on this instance? Only a configured provider
 * can be bound (channel-bindings.service.ts), and an unconfigured webhook
 * answers 503 (the AGT-2 convention).
 *
 *   Slack  the AGT-2 bot: SLACK_BOT_TOKEN + SLACK_SIGNING_SECRET (one shared
 *          app; the teammate features ride the same Events API endpoint and
 *          add the interactivity endpoint for offer buttons).
 *   Teams  a Bot Framework bot: TEAMS_BOT_APP_ID + TEAMS_BOT_APP_SECRET, and
 *          optionally TEAMS_BOT_TENANT_ID for a single-tenant bot (the token
 *          authority, and inbound activities are pinned to that tenant).
 *
 * Env reads only; no I/O.
 */

import { slackInboundConfig } from '../inbound/channels/slack';
import type { ChannelProvider } from './channel-binding';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TeamsBotConfig {
  appId: string;
  appSecret: string;
  /** A single-tenant bot's tenant (lower-case GUID), else null (multi-tenant). */
  tenantId: string | null;
  missing: string[];
}

export function teamsBotConfig(env: NodeJS.ProcessEnv = process.env): TeamsBotConfig {
  const appId = (env.TEAMS_BOT_APP_ID ?? '').trim();
  const appSecret = (env.TEAMS_BOT_APP_SECRET ?? '').trim();
  const tenantRaw = (env.TEAMS_BOT_TENANT_ID ?? '').trim().toLowerCase();
  const tenantId = GUID.test(tenantRaw) ? tenantRaw : null;
  const missing = [...(appId ? [] : ['TEAMS_BOT_APP_ID']), ...(appSecret ? [] : ['TEAMS_BOT_APP_SECRET'])];
  return { appId, appSecret, tenantId, missing };
}

export function providerConfig(provider: ChannelProvider, env: NodeJS.ProcessEnv = process.env): { configured: boolean; missing: string[] } {
  const missing = provider === 'slack' ? slackInboundConfig(env).missing : teamsBotConfig(env).missing;
  return { configured: missing.length === 0, missing };
}
