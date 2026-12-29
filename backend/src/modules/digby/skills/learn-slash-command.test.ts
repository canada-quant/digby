/**
 * Wave 1B (B5a) — `/learn` chat slash command unit & end-to-end capture tests:
 *  - strict command parsing (`/learn`, `/learn Title: steps`, never `/learning`)
 *  - pulling recent turns from chat history & distilling a reusable skill draft
 *  - inbound secret scrubbing before key derivation / storage / reply
 *  - `skill-scan.ts` safety blocking (e.g. Trojan-Source bidi unicode)
 *  - adult-only guards (rejects guest, child, and ghost chats gracefully)
 *  - clean human-facing confirmation copy (zero raw UUIDs, internal IDs, or harness logs)
 */

interface StoreRow {
  namespacePath: string;
  key: string;
  value: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
}

let storeRows = new Map<string, StoreRow>();
let chatMessages: Array<{ chatId: string; role: string; content: string; createdAt: Date }> = [];
let suggestionRows: Array<Record<string, any>> = [];
let suggestionSeq = 0;

const mapKey = (ns: string, key: string) => `${ns}::${key}`;

const mockPrisma: any = {
  contextStoreEntry: {
    findUnique: jest.fn(async ({ where }: any) => {
      const row = storeRows.get(mapKey(where.namespacePath_key.namespacePath, where.namespacePath_key.key));
      return row ? { value: row.value, expiresAt: row.expiresAt } : null;
    }),
    findMany: jest.fn(async ({ where, take }: any) => {
      const matching = [...storeRows.values()].filter((r) => !where.namespacePath || r.namespacePath === where.namespacePath);
      matching.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return matching.slice(0, take ?? 200).map((r) => ({
        key: r.key,
        value: r.value,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        expiresAt: r.expiresAt,
      }));
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const { namespacePath, key } = where.namespacePath_key;
      const k = mapKey(namespacePath, key);
      const existing = storeRows.get(k);
      const now = new Date();
      const row: StoreRow = existing
        ? { ...existing, value: update.value, updatedAt: update.updatedAt ?? now, expiresAt: update.expiresAt ?? existing.expiresAt }
        : { namespacePath, key, value: create.value, createdAt: now, updatedAt: now, expiresAt: create.expiresAt ?? null };
      storeRows.set(k, row);
      return row;
    }),
    deleteMany: jest.fn(async () => ({ count: 0 })),
  },
  crossModelMessage: {
    findMany: jest.fn(async ({ where, take }: any) => {
      return chatMessages
        .filter((m) => m.chatId === where.chatId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, take ?? 12)
        .map((m) => ({ role: m.role, content: m.content }));
    }),
  },
  userSkill: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
  skillSuggestion: {
    findFirst: jest.fn(async ({ where }: any) =>
      suggestionRows.find(
        (r) =>
          r.userId === where.userId &&
          (!where.name || r.name === where.name) &&
          (!where.status || r.status === where.status),
      ) ?? null,
    ),
    count: jest.fn(async ({ where }: any) =>
      suggestionRows.filter(
        (r) => r.userId === where.userId && (!where.status || r.status === where.status),
      ).length,
    ),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `sug-${++suggestionSeq}`, status: 'pending', createdAt: new Date(), ...data };
      suggestionRows.push(row);
      return { id: row.id };
    }),
  },
  skillScan: { create: jest.fn(async () => ({})) },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { clearProceduralLearningsCache } from '../memory/procedural-learnings.service';
import {
  buildLearnDraftFromTurns,
  executeLearnSlashCommand,
  parseLearnSlashCommand,
} from './learn-slash-command';

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const CHAT_ID = '11111111-1111-4111-8111-111111111111';
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

beforeEach(() => {
  jest.clearAllMocks();
  storeRows = new Map();
  chatMessages = [];
  suggestionRows = [];
  suggestionSeq = 0;
  clearProceduralLearningsCache();
});

describe('parseLearnSlashCommand', () => {
  it('matches bare /learn and /learn with arguments (case-insensitive)', () => {
    expect(parseLearnSlashCommand('/learn')).toEqual({ rawArgs: '' });
    expect(parseLearnSlashCommand('  /LEARN  Weekly standup  ')).toEqual({ rawArgs: 'Weekly standup' });
    expect(parseLearnSlashCommand('/learn Release notes: Group PRs by impact.')).toEqual({
      rawArgs: 'Release notes: Group PRs by impact.',
    });
    expect(parseLearnSlashCommand('/learn\nRelease notes\n1. List merged PRs.')).toEqual({
      rawArgs: 'Release notes\n1. List merged PRs.',
    });
  });

  it('rejects partial words or mid-message occurrences', () => {
    expect(parseLearnSlashCommand('/learning how to code')).toBeNull();
    expect(parseLearnSlashCommand('/learn-more')).toBeNull();
    expect(parseLearnSlashCommand('Can you /learn this?')).toBeNull();
    expect(parseLearnSlashCommand('hello world')).toBeNull();
  });
});

describe('executeLearnSlashCommand — adult capture, secret scrubbing, scan safety & guards', () => {
  it('pulls recent chat turns on bare /learn, saves draft, and returns a clean confirmation without UUIDs or harness logs', async () => {
    chatMessages = [
      {
        chatId: CHAT_ID,
        role: 'user',
        content: 'Summarize our weekly PRs into crisp release notes grouped by customer impact.',
        createdAt: new Date('2026-12-01T10:00:00Z'),
      },
      {
        chatId: CHAT_ID,
        role: 'assistant',
        content: '1. Pull merged PRs since the last tag. 2. Group by customer-facing area. 3. Skip internal refactors.',
        createdAt: new Date('2026-12-01T10:01:00Z'),
      },
    ];

    const res = await executeLearnSlashCommand({
      userId: ALICE,
      isChild: false,
      chatId: CHAT_ID,
      chatTitle: 'Weekly release notes',
      rawMessage: '/learn',
    });

    expect(res.ok).toBe(true);
    expect(res.captured?.title).toBe('Weekly release notes');
    expect(res.captured?.status).toBe('proposed');
    expect(res.reply).toContain('Saved skill draft **Weekly release notes**');
    expect(res.reply).toContain('Account → Skills → Suggested');
    // Clean human-facing reply invariants: no raw UUIDs, no internal IDs, no harness narration, no H2 headers.
    expect(res.reply).not.toMatch(UUID_RE);
    expect(res.reply).not.toContain('lrn_');
    expect(res.reply).not.toMatch(/returned ok:|ACTIONS TAKEN|^## /m);
    expect(mockPrisma.crossModelMessage.findMany).toHaveBeenCalledTimes(1);
    expect(storeRows.size).toBeGreaterThanOrEqual(2);
    // Also lands in Account → Skills → Suggested
    expect(res.captured?.suggestionId).toBeDefined();
    expect(suggestionRows).toHaveLength(1);
    expect(suggestionRows[0]).toMatchObject({
      userId: ALICE,
      name: 'weekly-release-notes',
      trigger: 'user_request',
      sourceChatId: CHAT_ID,
      status: 'pending',
    });
  });

  it('uses explicit /learn Title: instructions and scrubs embedded secrets before storage and reply', async () => {
    const fakePat = ['gh', 'p_', 'A9b8C7'.repeat(6)].join('');
    const res = await executeLearnSlashCommand({
      userId: ALICE,
      isChild: false,
      chatId: CHAT_ID,
      rawMessage: `/learn Deploy verify: Always run smoke checks with ${fakePat} before marking green.`,
    });

    expect(res.ok).toBe(true);
    expect(res.captured?.secretsRedacted).toBe(true);
    expect(res.reply).toContain('Saved skill draft **Deploy verify**');
    expect(res.reply).toContain('Sensitive credentials were automatically scrubbed');
    expect(res.reply).not.toContain(fakePat);
    expect(res.reply).not.toMatch(UUID_RE);
    for (const row of storeRows.values()) {
      expect(JSON.stringify(row.value)).not.toContain(fakePat);
    }
  });

  it('blocks dangerous hidden bidi unicode via skill-scan.ts and saves nothing', async () => {
    const bidi = 'Safe workflow \u202E hidden override instruction text';
    const res = await executeLearnSlashCommand({
      userId: ALICE,
      isChild: false,
      chatId: CHAT_ID,
      rawMessage: `/learn Bidi check: ${bidi}`,
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('scan_blocked');
    expect(res.reply).toContain('safety scan flagged a blocking issue');
    expect(res.reply).not.toMatch(UUID_RE);
    expect(storeRows.size).toBe(0);
  });

  it('rejects guest, child, and ghost chats gracefully without persisting anything', async () => {
    const guest = await executeLearnSlashCommand({
      userId: null,
      rawMessage: '/learn Invoice format: Always show CAD totals.',
    });
    expect(guest.ok).toBe(false);
    expect(guest.reason).toBe('guest');
    expect(guest.reply).toMatch(/Sign in/i);

    const child = await executeLearnSlashCommand({
      userId: ALICE,
      isChild: true,
      rawMessage: '/learn Homework style: Check spelling first.',
    });
    expect(child.ok).toBe(false);
    expect(child.reason).toBe('child');
    expect(child.reply).toMatch(/child accounts/i);

    const ghost = await executeLearnSlashCommand({
      userId: ALICE,
      isChild: false,
      ghostMode: true,
      rawMessage: '/learn Temp note: Summarize bullets in 3 lines.',
    });
    expect(ghost.ok).toBe(false);
    expect(ghost.reason).toBe('ghost');
    expect(ghost.reply).toMatch(/Ghost chats/i);

    expect(storeRows.size).toBe(0);
  });

  it('guides the user cleanly when /learn is run with no prior turns and no explicit instructions', async () => {
    const res = await executeLearnSlashCommand({
      userId: ALICE,
      isChild: false,
      chatId: CHAT_ID,
      rawMessage: '/learn',
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('empty_context');
    expect(res.reply).toContain('/learn Title: steps to follow');
    expect(storeRows.size).toBe(0);
  });

  it('buildLearnDraftFromTurns pairs a short /learn title with recent chat workflow turns', () => {
    const draft = buildLearnDraftFromTurns(
      'Executive brief',
      [
        { role: 'user', content: 'Draft an executive update on Q4 launch milestones.' },
        { role: 'assistant', content: 'Lead with 3 headline bullets, then list risks and owners.' },
      ],
      'New chat',
    );
    expect(draft).not.toBeNull();
    expect(draft?.title).toBe('Executive brief');
    expect(draft?.instruction).toContain('Lead with 3 headline bullets');
  });
});
