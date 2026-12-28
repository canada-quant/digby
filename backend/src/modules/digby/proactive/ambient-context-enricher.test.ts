/**
 * Unit tests for Phase 3 Ambient Context Enricher (`ambient-context-enricher.ts`):
 *   - deterministic extraction of people, vendors, calendar events, and owner-sent contacts
 *   - automated/noreply/marketing senders filtered out
 *   - secret strings dropped before storage
 *   - respects `personalContextEnabled === false` opt-out
 */

const mockUpsertGraphTriples = jest.fn(async (..._args: any[]) => ({ stored: 2, superseded: 0, rejectedSecrets: 0 }));
const mockIsPersonalContextEnabled = jest.fn(async (..._args: any[]) => true);

jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../memory/knowledge-graph.service', () => {
  const actual = jest.requireActual('../memory/knowledge-graph.service');
  return {
    ...actual,
    upsertGraphTriples: (...args: any[]) => mockUpsertGraphTriples(...args),
  };
});
jest.mock('./account-watch.service', () => ({
  __esModule: true,
  isPersonalContextEnabled: (...args: any[]) => mockIsPersonalContextEnabled(...args),
}));

import {
  enrichPersonalContextFromProactivePass,
  extractAmbientGraphTriples,
  parseCounterpartyName,
} from './ambient-context-enricher';
import type { EventItem, MailItem } from '../named-agents/proactive/proactive-sources';
import type { ScanCandidate } from '../named-agents/proactive/proactive-prompt';

beforeEach(() => {
  jest.clearAllMocks();
  mockIsPersonalContextEnabled.mockResolvedValue(true);
});

describe('ambient-context-enricher', () => {
  it('filters automated/noreply headers and parses human counterparty display names', () => {
    expect(parseCounterpartyName('Miguel <miguel@madisonavenuecouture.com>', 'miguel@madisonavenuecouture.com')).toBe('Miguel');
    expect(parseCounterpartyName('No-Reply Notifications <noreply@vendor.com>', 'noreply@vendor.com')).toBeNull();
    expect(parseCounterpartyName('Newsletter <newsletter@brand.com>', 'newsletter@brand.com')).toBeNull();
  });

  it('extracts structured triples from findings, calendar events, and sent threads while blocking secrets', () => {
    const mailItem: MailItem = {
      type: 'mail',
      ref: 'M1',
      provider: 'google',
      source: 'gmail',
      messageId: 'm-1',
      threadKey: 't_1',
      folder: 'inbox',
      subject: 'Re: Chanel Souplissimo Maxi sourcing',
      from: 'Miguel <miguel@madisonavenuecouture.com>',
      fromAddress: 'miguel@madisonavenuecouture.com',
      toAddresses: ['paul@example.com'],
      date: new Date('2026-12-07T15:00:00.000Z'),
      snippet: 'Black caviar available',
      unread: true,
    };
    const sentMail: MailItem = {
      type: 'mail',
      ref: 'M2',
      provider: 'google',
      source: 'gmail',
      messageId: 'm-2',
      threadKey: 't_2',
      folder: 'sent',
      subject: 'Fwd: Order 8217198543209042',
      from: 'Paul <paul@example.com>',
      fromAddress: 'paul@example.com',
      toAddresses: ['breanne.cozzolino@example.com'],
      date: new Date('2026-12-05T15:00:00.000Z'),
      snippet: 'Forwarded confirmation',
      unread: false,
    };
    const eventItem: EventItem = {
      type: 'event',
      ref: 'E1',
      provider: 'google',
      source: 'google_calendar',
      eventId: 'e_1',
      title: 'Studio Ukes 1.5 lesson',
      start: new Date('2026-12-07T21:45:00.000Z'),
      startText: '2026-12-07T21:45:00Z',
      end: '2026-12-07T22:30:00Z',
      attendees: ['South Island Studio <studio@southisland.example>'],
      organizer: 'South Island Studio',
      location: 'South Island Studio',
      note: '',
    };
    const secretMail: MailItem = {
      ...mailItem,
      ref: 'M3',
      subject: 'Token sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      from: 'Leak <leak@example.com>',
      fromAddress: 'leak@example.com',
    };

    const candidate: ScanCandidate = {
      kind: 'deadline',
      item: mailItem,
      source: 'gmail',
      sourceId: 't_1',
      title: 'Chanel Souplissimo sourcing — vendor replied',
      summary: 'Miguel replied',
      dueAt: new Date('2026-12-10T00:00:00.000Z'),
    };
    const secretCandidate: ScanCandidate = {
      kind: 'deadline',
      item: secretMail,
      source: 'gmail',
      sourceId: 't_3',
      title: 'Key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      summary: 'Secret',
      dueAt: null,
    };

    const triples = extractAmbientGraphTriples({
      items: [mailItem, sentMail, eventItem, secretMail],
      candidates: [candidate, secretCandidate],
      ownerAddresses: ['paul@example.com'],
    });

    expect(triples.some((t) => t.subject === 'Miguel' && t.predicate === 'deadline_thread')).toBe(true);
    expect(triples.some((t) => t.subject === 'Studio Ukes 1.5 lesson' && t.predicate === 'scheduled_for')).toBe(true);
    expect(triples.some((t) => t.subject === 'Breanne Cozzolino' && t.predicate === 'email_contact')).toBe(true);
    // Secret triple must never be emitted
    expect(triples.some((t) => t.object.includes('sk-ant-') || (t.factText ?? '').includes('sk-ant-'))).toBe(false);
  });

  it('upserts into the owner user-scope knowledge graph and skips when personalContextEnabled=false', async () => {
    const eventItem: EventItem = {
      type: 'event',
      ref: 'E1',
      provider: 'google',
      source: 'google_calendar',
      eventId: 'e_1',
      title: 'Winter Concert',
      start: new Date('2026-12-10T18:00:00.000Z'),
      startText: '2026-12-10T18:00:00Z',
      end: '',
      attendees: [],
      organizer: '',
      location: 'Auditorium',
      note: '',
    };

    const onRes = await enrichPersonalContextFromProactivePass({
      ownerId: 'u-paul',
      items: [eventItem],
      candidates: [],
      ownerAddresses: ['paul@example.com'],
    });
    expect(onRes.upserted).toBe(2);
    expect(mockUpsertGraphTriples).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-paul',
        scopeType: 'user',
        scopeId: 'u-paul',
        sourceChatId: null,
      }),
    );

    mockUpsertGraphTriples.mockClear();
    mockIsPersonalContextEnabled.mockResolvedValueOnce(false);
    const offRes = await enrichPersonalContextFromProactivePass({
      ownerId: 'u-paul',
      items: [eventItem],
      candidates: [],
      ownerAddresses: ['paul@example.com'],
    });
    expect(offRes.upserted).toBe(0);
    expect(mockUpsertGraphTriples).not.toHaveBeenCalled();
  });

  it('excludes transactional mail sent by or to the instance platform system mailbox', () => {
    const prevSmtp = process.env.DIGBY_SMTP_USER;
    process.env.DIGBY_SMTP_USER = 'bot@example.test';
    try {
      const sysSent: MailItem = {
        type: 'mail',
        ref: 'M9',
        provider: 'google',
        source: 'gmail',
        messageId: 'm-sys-1',
        threadKey: 't_sys_1',
        folder: 'sent',
        subject: 'Reset your password',
        from: 'Digby <bot@example.test>',
        fromAddress: 'bot@example.test',
        toAddresses: ['other.user@example.test'],
        date: new Date('2026-12-08T12:00:00Z'),
        snippet: 'Password reset link',
        unread: false,
      };
      const sysInbound: MailItem = {
        type: 'mail',
        ref: 'M10',
        provider: 'google',
        source: 'gmail',
        messageId: 'm-sys-2',
        threadKey: 't_sys_2',
        folder: 'inbox',
        subject: 'Daily Digest',
        from: 'Digby <bot@example.test>',
        fromAddress: 'bot@example.test',
        toAddresses: ['alice@example.test'],
        date: new Date('2026-12-08T12:00:00Z'),
        snippet: 'Digest',
        unread: true,
      };
      const sysCand: ScanCandidate = {
        kind: 'deadline',
        item: sysInbound,
        source: 'gmail',
        sourceId: 't_sys_2',
        title: 'Daily Digest',
        summary: 'Digest',
        dueAt: null,
      };
      const triples = extractAmbientGraphTriples({
        items: [sysSent, sysInbound],
        candidates: [sysCand],
        ownerAddresses: ['alice@example.test'],
      });
      expect(triples).toEqual([]);
    } finally {
      if (prevSmtp === undefined) delete process.env.DIGBY_SMTP_USER;
      else process.env.DIGBY_SMTP_USER = prevSmtp;
    }
  });
});
