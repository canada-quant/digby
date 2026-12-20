/**
 * SUP-3 test helpers: seed users / agents / bindings into the SUP-2 fake
 * prisma, and build Slack Events API bodies in the recorded shape. Test-only.
 */

import type { FakeDb } from '../../named-agents/named-agents.testkit';
import { emptyDb } from '../../named-agents/named-agents.testkit';

export const ALICE = 'a11ce000-0000-4000-8000-000000000001';
export const BOB = 'b0b00000-0000-4000-8000-000000000002';
export const KID = 'c1d00000-0000-4000-8000-000000000006';
export const ANA = 'a9e00000-0000-4000-8000-0000000000a1';
export const MAX = 'a9e00000-0000-4000-8000-0000000000a2';
export const ZED = 'a9e00000-0000-4000-8000-0000000000a3';
export const BOBS = 'a9e00000-0000-4000-8000-0000000000b1';
export const ANA_HOME = 'c4a70000-0000-4000-8000-0000000000a1';
export const MAX_HOME = 'c4a70000-0000-4000-8000-0000000000a2';
export const ZED_HOME = 'c4a70000-0000-4000-8000-0000000000a3';

export const TEAM = 'T0TEAM001';
export const CHANNEL = 'C0CHAN001';
export const BOT = 'U0BOT0001';
export const ALICE_SLACK = 'U0ALICE01';

export function binding(over: Record<string, unknown> = {}) {
  return {
    id: 'bnd-slack-1', provider: 'slack', workspaceId: TEAM, channelId: CHANNEL, channelName: 'eng-help', mode: 'mentions', offerWork: false,
    allowedRequesters: [], access: { connectors: false, ownerMemory: false, coding: false }, ownerExternalId: null,
    createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z', ...over,
  };
}

export function agentRow(id: string, ownerId: string, name: string, over: Record<string, unknown> = {}) {
  return {
    id, ownerId, name, description: '', emoji: null, color: null, instructions: `${name} handles ${name.toLowerCase()} work.`, toolGroups: null,
    model: null, modelSetById: null, approvalRules: null, readsUserMemory: false, status: 'active', statusChangedAt: null, homeChatId: null,
    lastHandoffAt: null, channelBindings: null, organizationId: null, archivedAt: null, createdAt: new Date(Date.parse('2026-11-01T00:00:00Z') + id.charCodeAt(id.length - 1)), updatedAt: new Date(), ...over,
  };
}

/** Alice owns Ana (mentions in #eng-help), Max (watches #eng-help, offers on) and Zed (unbound); Bob owns one unbound agent. */
export function seedTeam(): FakeDb {
  const db = emptyDb();
  db.user.push(
    { id: ALICE, email: 'alice@x.test', role: 'USER', isChild: false, isActive: true, deletedAt: null },
    { id: BOB, email: 'bob@x.test', role: 'USER', isChild: false, isActive: true, deletedAt: null },
    { id: KID, email: 'kid@x.test', role: 'USER', isChild: true, isActive: true, deletedAt: null },
  );
  db.namedAgent.push(
    agentRow(ANA, ALICE, 'Ana', { homeChatId: ANA_HOME, channelBindings: [binding({ id: 'bnd-ana' })] }),
    agentRow(MAX, ALICE, 'Max', { homeChatId: MAX_HOME, channelBindings: [binding({ id: 'bnd-max', mode: 'watch', offerWork: true })] }),
    agentRow(ZED, ALICE, 'Zed', { homeChatId: ZED_HOME }),
    agentRow(BOBS, BOB, 'Robo', { channelBindings: null }),
  );
  db.crossModelChat.push(
    { id: ANA_HOME, userId: ALICE, title: 'Ana', namedAgentId: ANA, archivedAt: null, ghostMode: false },
    { id: MAX_HOME, userId: ALICE, title: 'Max', namedAgentId: MAX, archivedAt: null, ghostMode: false },
    { id: ZED_HOME, userId: ALICE, title: 'Zed', namedAgentId: ZED, archivedAt: null, ghostMode: false },
  );
  db.inboundChannelLink.push({ id: 'link-alice', channel: 'slack', externalUserId: `${TEAM}:${ALICE_SLACK}`, userId: ALICE, displayName: 'alice' });
  return db;
}

let tsSeq = 0;
export function nextTs(): string {
  tsSeq += 1;
  return `1763572${String(800 + tsSeq).padStart(3, '0')}.000${String(100 + tsSeq).padStart(3, '0')}`;
}

/** A Slack Events API body (event_callback) in the recorded shape. */
export function slackBody(ev: { type?: 'app_mention' | 'message'; text: string; user?: string; ts?: string; thread_ts?: string; channel?: string; channel_type?: string }) {
  const ts = ev.ts ?? nextTs();
  return {
    token: 'test-verification-token',
    team_id: TEAM,
    api_app_id: 'A0APP0001',
    type: 'event_callback',
    event_id: `Ev${ts.replace('.', '')}`,
    event_time: 1763572800,
    authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true }],
    event: {
      type: ev.type ?? 'message',
      text: ev.text,
      user: ev.user ?? 'U0CAROL01',
      ts,
      team: TEAM,
      channel: ev.channel ?? CHANNEL,
      ...(ev.type === 'app_mention' ? {} : { channel_type: ev.channel_type ?? 'channel' }),
      ...(ev.thread_ts ? { thread_ts: ev.thread_ts } : {}),
      event_ts: ts,
    },
  };
}
