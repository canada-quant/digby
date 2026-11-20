/**
 * SUP-6 test fixture — the people, teams and a published agent the team-agent
 * suites share, seeded into the named-agents in-memory Prisma stand-in
 * (named-agents.testkit.ts). Test-only.
 *
 *   OLIVIA   owns AGENT, a member of TEAM (and of her personal org)
 *   MIA      TEAM member, granted MANAGER on AGENT
 *   CARL     TEAM member, granted COLLABORATOR on AGENT
 *   DEE      TEAM member, no grant (the org-wide default decides)
 *   NATE     TEAM member, no grant
 *   ADA      TEAM ADMIN, no grant (org admin: see + unpublish)
 *   REX      granted collaborator, but REMOVED from TEAM (no membership)
 *   KIM      a Digby Kids account, TEAM member, granted collaborator
 *   OTTO     no membership in TEAM at all
 *   ZARA     member of OTHER, owns ZAGENT published there (cross-tenant)
 */

import { emptyDb, type FakeDb } from '../named-agents.testkit';

export const OLIVIA = '01141a00-0000-4000-8000-000000000001';
export const MIA = '0a1a0000-0000-4000-8000-000000000002';
export const CARL = '0ca71000-0000-4000-8000-000000000003';
export const DEE = '0dee0000-0000-4000-8000-000000000004';
export const NATE = '0a7e0000-0000-4000-8000-000000000005';
export const ADA = '0ada0000-0000-4000-8000-000000000006';
export const REX = '07ee0000-0000-4000-8000-000000000007';
export const KIM = '0c1d0000-0000-4000-8000-000000000008';
export const OTTO = '0b770000-0000-4000-8000-000000000009';
export const ZARA = '0ba7a000-0000-4000-8000-00000000000a';

export const TEAM = '7ea30000-0000-4000-8000-000000000001';
export const OTHER = '07e40000-0000-4000-8000-000000000002';
export const PERSONAL = '0e450000-0000-4000-8000-000000000003';

export const AGENT = 'a6e70000-0000-4000-8000-000000000001';
export const ZAGENT = 'a6e70000-0000-4000-8000-000000000002';
export const HOME = 'c4a70000-0000-4000-8000-000000000001';
export const ZHOME = 'c4a70000-0000-4000-8000-000000000002';

export const PERSONAS = { OLIVIA, MIA, CARL, DEE, NATE, ADA, REX, KIM, OTTO, ZARA } as const;
export type Persona = keyof typeof PERSONAS;

export const USER_ROWS: Record<string, { role: string; isChild?: boolean; name: string }> = {
  [OLIVIA]: { role: 'USER', name: 'Olivia Owner' },
  [MIA]: { role: 'USER', name: 'Mia Manager' },
  [CARL]: { role: 'USER', name: 'Carl Collab' },
  [DEE]: { role: 'USER', name: 'Dee Default' },
  [NATE]: { role: 'USER', name: 'Nate Nogrant' },
  [ADA]: { role: 'USER', name: 'Ada Admin' },
  [REX]: { role: 'USER', name: 'Rex Removed' },
  [KIM]: { role: 'USER', isChild: true, name: 'Kim Kid' },
  [OTTO]: { role: 'USER', name: 'Otto Outsider' },
  [ZARA]: { role: 'USER', name: 'Zara Other' },
};

/** A seeded world: TEAM / OTHER orgs, memberships, AGENT published to TEAM (and ZAGENT to OTHER). */
export function seedTeamWorld(): FakeDb {
  const db = emptyDb();
  for (const [id, r] of Object.entries(USER_ROWS)) {
    const local = r.name.split(' ')[0].toLowerCase();
    db.user.push({ id, email: `${local}@acme.test`, name: r.name, firstName: null, lastName: null, role: r.role, isChild: !!r.isChild, isActive: true, deletedAt: null });
  }
  db.organization.push({ id: TEAM, name: 'Acme', personal: false }, { id: OTHER, name: 'Globex', personal: false }, { id: PERSONAL, name: 'Olivia', personal: true });
  const member = (userId: string, organizationId: string, role = 'MEMBER') => db.membership.push({ id: `m-${userId}-${organizationId}`, userId, organizationId, role, deactivatedAt: null });
  for (const u of [OLIVIA, MIA, CARL, DEE, NATE, KIM]) member(u, TEAM);
  member(ADA, TEAM, 'ADMIN');
  member(OLIVIA, PERSONAL, 'OWNER');
  member(ZARA, OTHER);
  const agentRow = (id: string, ownerId: string, homeChatId: string, organizationId: string) => ({
    id, ownerId, name: id === AGENT ? 'Ops buddy' : 'Globex helper', description: 'Keeps the team on track', emoji: '🛠️', color: 'blue',
    instructions: 'Triage the team inbox and keep the tracker current.', toolGroups: null, model: null, modelSetById: null,
    approvalRules: [{ id: 'r1', scope: 'category', match: 'email_send', decision: 'ask', note: null }], readsUserMemory: true, status: 'active', statusChangedAt: null,
    homeChatId, lastHandoffAt: null, channelBindings: [{ id: 'b1', provider: 'slack', workspaceId: 'T1', channelId: 'C0TEAM', channelName: '#ops', mode: 'mentions', offerWork: false, allowedRequesters: [], access: { connectors: false, ownerMemory: false, coding: false }, ownerExternalId: null }],
    organizationId, archivedAt: null, createdAt: new Date(Date.now() - 86_400_000), updatedAt: new Date(Date.now() - 3_600_000),
  });
  db.namedAgent.push(agentRow(AGENT, OLIVIA, HOME, TEAM), agentRow(ZAGENT, ZARA, ZHOME, OTHER));
  db.crossModelChat.push(
    { id: HOME, userId: OLIVIA, title: '🛠️ Ops buddy', namedAgentId: AGENT, archivedAt: null, ghostMode: false },
    { id: ZHOME, userId: ZARA, title: 'Globex helper', namedAgentId: ZAGENT, archivedAt: null, ghostMode: false },
  );
  const now = new Date(Date.now() - 2 * 86_400_000);
  db.namedAgentTeam.push(
    { id: 't1', agentId: AGENT, ownerId: OLIVIA, defaultRole: 'none', appIdentities: null, publishedAt: now, publishedById: OLIVIA, firstPublishedAt: now, unpublishedAt: null, unpublishReason: null, lastOrganizationId: TEAM },
    { id: 't2', agentId: ZAGENT, ownerId: ZARA, defaultRole: 'collaborator', appIdentities: null, publishedAt: now, publishedById: ZARA, firstPublishedAt: now, unpublishedAt: null, unpublishReason: null, lastOrganizationId: OTHER },
  );
  const grant = (userId: string, role: string) => db.namedAgentMember.push({ id: `g-${userId}`, agentId: AGENT, userId, role, addedById: OLIVIA, createdAt: now, updatedAt: now });
  grant(MIA, 'manager');
  grant(CARL, 'collaborator');
  grant(REX, 'collaborator');
  grant(KIM, 'collaborator');
  // The agent's PRIVATE memory (written by the owner's runs) — never a member's.
  db.namedAgentMemory.push({ id: 'mem-1', agentId: AGENT, ownerId: OLIVIA, key: 'owner_wife', value: 'Olivia\'s partner is Sam', source: 'agent', chatId: HOME, sharedAt: null, channelShareable: false, createdAt: now, updatedAt: now });
  return db;
}

/** Give a person their own thread with AGENT (a chat they own, carrying namedAgentId). */
export function threadFor(db: FakeDb, userId: string, agentId = AGENT): string {
  const id = `c4a7${userId.slice(4, 8)}-0000-4000-8000-${String(db.crossModelChat.length + 100).padStart(12, '0')}`;
  db.crossModelChat.push({ id, userId, title: 'Ops buddy', namedAgentId: agentId, archivedAt: null, ghostMode: false });
  return id;
}
