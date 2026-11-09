/**
 * Underlying-EVENT freshness — ticket 8e3aca0c (bug, 2026-11-08).
 *
 * THE INCIDENT: the home-screen briefing surfaced "Mass casualty event occurs at
 * Kansas soccer game" as weekend news. The item's publication label read NOV 8 —
 * but the event itself (a vehicle into a crowd at Stryker Sports Complex,
 * Wichita) happened 2026-10-17, three weeks earlier. The AGGREGATOR re-published
 * the story today, so the 72h `published` gate (ticket 94b93132) passed it: that
 * gate measures when the PAGE was published, not when the EVENT happened. The
 * headline embeds no date and the card rendered no label at all, so a
 * three-week-old tragedy read as breaking news.
 *
 * THE FIX (pinned here):
 *  1. The formatter contract carries `eventDate` — when the SOURCES state when
 *     the underlying event happened / when it was FIRST reported ("originally
 *     reported Oct 17", a dated incident in the snippet). Aggregator republish
 *     dates must never land there.
 *  2. A deterministic gate: an eventDate older than NEWS_MAX_EVENT_AGE_DAYS
 *     drops the item — it is not today's news. Inside the window it rides
 *     through so the card can label it honestly ("Originally Nov 6").
 *  3. A headline/summary marker ("originally reported Oct 17") is read
 *     deterministically too, so the gate still fires when the model omits the
 *     field.
 *  4. The publication/event label is RENDERED on the card (frontend/lib/
 *     news-freshness.8e3aca0c.test.ts) — the prompt has always claimed the
 *     label is "shown to the reader next to the headline"; it was not.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  // `log` is REQUIRED: news.service.ts's demoted sites call logExternal(), which
  // emits through logger.log(objectForm) (family 281d04c2, #2784). Without it the
  // out-of-scope headline hits `TypeError: logger.log is not a function`, the
  // catch path swallows it, and the surviving item silently vanishes from the
  // result — this suite is selected by `--findRelatedTests news.service.ts`.
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../config/redis', () => ({
  __esModule: true,
  default: {
    get: jest.fn(async () => null),
    set: jest.fn(async () => null),
    setEx: jest.fn(async () => undefined),
    del: jest.fn(async () => undefined),
  },
}));
jest.mock('../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: jest.fn(async () => '[]'),
  utilityLLM: jest.fn(),
  isUtilityLLMAvailable: jest.fn(() => true),
  utilityChainUnconfigured: jest.fn(async () => false),
  utilityLLMHealthSnapshot: jest.fn(() => ({
    summary: 'healthy',
    detail: { dualFailureStreak: 0, deepseekBillingLatched: false, overrideLatched: false, deepseekKeyPresent: true, dashscopeKeyPresent: true, lastDeepseekError: '', lastDashscopeError: '' },
  })),
}));
jest.mock('./mcp-search', () => ({
  __esModule: true,
  searchWithBrightData: jest.fn(async () => ''),
}));
jest.mock('./feedback/feedback.service', () => ({
  __esModule: true,
  fileFeedbackTicket: jest.fn(async () => ({ deduped: false, ticket: { id: 'auto-ticket-1' } })),
}));

import {
  NEWS_MAX_EVENT_AGE_DAYS,
  parseEventLabel,
  resolveEventLabel,
  isStaleEventLabel,
  extractOriginalEventLabel,
  filterBriefingQuality,
  fetchNewsHeadlines,
  __resetNewsFetchBreakerForTests,
} from './news.service';
import { utilityChat } from '../../utils/utility-llm';
import { searchWithBrightData } from './mcp-search';

// "Now" = the incident's observation date: Sunday 2026-11-08, midday.
const NOW = new Date(2026, 10, 8, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

const mockedUtilityChat = utilityChat as jest.Mock;
const mockedSearch = searchWithBrightData as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  __resetNewsFetchBreakerForTests();
});

const base = {
  headline: 'Mass casualty event occurs at Kansas soccer game',
  summary: 'A vehicle struck a crowd at a Wichita sports complex.',
  category: 'us',
  chatPrompt: 'What happened at the Kansas soccer game?',
};

describe('the reported item is REPLAYED and must not survive (ticket 8e3aca0c)', () => {
  it('drops the item when the formatter dates the UNDERLYING event 3 weeks back, despite a today publication label', () => {
    // Exactly the failure: aggregator date is fresh (today), the event is not.
    const got = filterBriefingQuality(
      [{ ...base, published: '2 hours ago', eventDate: 'Oct 17, 2026' }],
      NOW
    );
    expect(got).toHaveLength(0);
  });

  it('a DEVELOPING story whose prose says "first reported Oct 17" is NOT deleted (review finding)', () => {
    // Dropping on the prose marker deleted genuinely current news — the
    // reporter's own story class evolves ("first reported Aug 12", today an
    // arrest). The marker labels; only the model's explicit eventDate gates.
    const got = filterBriefingQuality(
      [{
        ...base,
        headline: 'Wichita crash now has a named suspect after today\'s arrest',
        summary: 'The case, first reported Oct 17, advanced today when prosecutors filed charges.',
        published: '1 hour ago',
      }],
      NOW
    );
    expect(got).toHaveLength(1);
  });

  it('a lazy or republish-copied eventDate cannot hide the marker — the story is still labelled (review finding)', () => {
    // The old `eventDate || marker` short-circuit let any non-empty model value
    // shadow the deterministic net. Now the marker is read independently: a
    // fresh/absent model date cannot make a three-week-old event look current,
    // because `eventOrigin` resolves to the OLDER of the two.
    const incident = {
      ...base,
      summary: 'A vehicle struck a crowd at a Wichita sports complex. Originally reported Oct 17, 2026.',
      published: '2 hours ago',
    };
    for (const lazy of ['Nov 8, 2026', '2 hours ago', 'not specified', 'today', '']) {
      const got = filterBriefingQuality([{ ...incident, eventDate: lazy }], NOW);
      expect(got).toHaveLength(1); // not provably stale from the model field alone…
      // …but the display origin is the three-week-old event, never "2 hours ago".
      expect(
        resolveEventLabel(lazy, incident.headline, incident.summary, NOW)
      ).toBe('Oct 17, 2026');
    }
  });

  it('an explicit stale eventDate IS dropped, whatever the prose says', () => {
    expect(
      filterBriefingQuality(
        [{ ...base, published: '2 hours ago', eventDate: 'Oct 17, 2026' }],
        NOW
      )
    ).toHaveLength(0);
  });

  it('keeps a genuinely fresh event and carries its eventDate through for honest labelling', () => {
    const got = filterBriefingQuality(
      [{ ...base, published: '2 hours ago', eventDate: 'today' }],
      NOW
    );
    expect(got).toHaveLength(1);
    expect((got[0] as any).eventDate).toBe('today');
  });

  it('keeps an item inside the window but older than a day — it is labelled, not dropped', () => {
    const twoDaysAgo = new Date(NOW.getTime() - 2 * DAY_MS);
    const got = filterBriefingQuality(
      [{ ...base, published: '3 hours ago', eventDate: twoDaysAgo.toISOString().slice(0, 10) }],
      NOW
    );
    expect(got).toHaveLength(1);
  });

  it('never drops on an ABSENT eventDate — undated items keep today\'s behaviour', () => {
    expect(filterBriefingQuality([{ ...base, published: '2 hours ago' }], NOW)).toHaveLength(1);
    expect(filterBriefingQuality([base], NOW)).toHaveLength(1);
  });
});

describe('resolveEventLabel — display origin (ticket 8e3aca0c)', () => {
  it('prefers the OLDER of the model field and the prose marker', () => {
    // The review's defect: a fresh model eventDate hid a three-week-old marker.
    expect(
      resolveEventLabel('2 hours ago', 'Mass casualty event occurs at Kansas soccer game',
        'A vehicle struck a crowd. Originally reported Oct 17, 2026.', NOW)
    ).toBe('Oct 17, 2026');
  });

  it('falls back to whichever source exists', () => {
    expect(resolveEventLabel('', 'H', 'Originally reported Oct 17, 2026.', NOW)).toBe('Oct 17, 2026');
    expect(resolveEventLabel('today', 'H', 'No marker here.', NOW)).toBe('today');
    expect(resolveEventLabel('', 'H', 'No marker here.', NOW)).toBe('');
  });
});

describe('parseEventLabel (ticket 8e3aca0c)', () => {
  it('parses a bare date and a prose "originally reported on …" label', () => {
    expect(parseEventLabel('Oct 17, 2026', NOW)).toEqual(new Date(2026, 9, 17));
    expect(parseEventLabel('originally reported Oct 17, 2026', NOW)).toEqual(new Date(2026, 9, 17));
    expect(parseEventLabel('first published 2026-10-17', NOW)).toEqual(new Date(2026, 9, 17));
  });

  it('parses freshness words and relative ages unchanged', () => {
    expect(parseEventLabel('today', NOW)).toBeTruthy();
    expect(parseEventLabel('3 days ago', NOW)).toBeTruthy();
  });

  it('returns null for labels that cannot be dated — they never gate', () => {
    expect(parseEventLabel('', NOW)).toBeNull();
    expect(parseEventLabel('unknown', NOW)).toBeNull();
    expect(parseEventLabel('sometime last year', NOW)).toBeNull();
  });
});

describe('isStaleEventLabel (ticket 8e3aca0c)', () => {
  it(`window is ${NEWS_MAX_EVENT_AGE_DAYS} days`, () => {
    expect(NEWS_MAX_EVENT_AGE_DAYS).toBe(7);
  });

  it('today / yesterday / inside the week are not stale', () => {
    expect(isStaleEventLabel('today', NOW)).toBe(false);
    expect(isStaleEventLabel('2 days ago', NOW)).toBe(false);
    expect(isStaleEventLabel(new Date(NOW.getTime() - 7 * DAY_MS).toISOString().slice(0, 10), NOW)).toBe(false);
  });

  it('the incident date (Oct 17, three weeks back) IS stale', () => {
    expect(isStaleEventLabel('Oct 17, 2026', NOW)).toBe(true);
    expect(isStaleEventLabel('3 weeks ago', NOW)).toBe(true);
    expect(isStaleEventLabel('2026-10-17', NOW)).toBe(true);
  });

  it('is strictly wider than the publication window (a 4-day-old event is still reported news)', () => {
    expect(isStaleEventLabel('4 days ago', NOW)).toBe(false);
  });
});

describe('extractOriginalEventLabel (ticket 8e3aca0c)', () => {
  it('reads the resurface markers the sources actually use', () => {
    expect(extractOriginalEventLabel('Vehicle struck a crowd. Originally reported Oct 17.')).toBe('Oct 17');
    expect(extractOriginalEventLabel('First reported on October 17, 2026, the case continues.')).toBe('October 17, 2026');
    expect(extractOriginalEventLabel('Initially reported Sept 2 — victims already buried.')).toBe('Sept 2');
  });

  it('returns "" when no marker carries a date', () => {
    expect(extractOriginalEventLabel('No date here at all.')).toBe('');
    expect(extractOriginalEventLabel('Originally thought to be an accident.')).toBe('');
  });
});

describe('fetchNewsHeadlines carries eventDate end-to-end (ticket 8e3aca0c)', () => {
  it('an aggregator re-post of the Oct 17 event never reaches the home card', async () => {
    mockedSearch.mockResolvedValue(JSON.stringify({
      news: [
        { title: 'Mass casualty event occurs at Kansas soccer game', link: 'https://example.com/ks', date: '2 hours ago', description: 'Vehicle into crowd at Stryker Sports Complex. Originally reported Oct 17, 2026.' },
        { title: 'Fed signals rate cut', link: 'https://apnews.com/fed', date: '3 hours ago', description: 'The Federal Reserve signaled a rate cut today.' },
      ],
      organic: [],
    }));
    mockedUtilityChat.mockResolvedValue(JSON.stringify([
      { ...base, published: '2 hours ago', eventDate: 'Oct 17, 2026' },
      { headline: 'Fed signals rate cut', summary: 'Rate cut signaled today.', category: 'us', chatPrompt: 'What did the Fed signal?', published: '3 hours ago', eventDate: 'today' },
    ]));

    const got = await fetchNewsHeadlines('', '', '', []);
    const headlines = got.map((h: any) => h.headline);
    expect(headlines).not.toContain('Mass casualty event occurs at Kansas soccer game');
    expect(headlines).toContain('Fed signals rate cut');
    // The surviving item keeps its event label so the card can show it.
    expect((got.find((h: any) => h.headline === 'Fed signals rate cut') as any).eventDate).toBe('today');
  });

  it('the formatter prompt asks for the underlying event date (never the republish date)', async () => {
    mockedSearch.mockResolvedValue(JSON.stringify({ news: [], organic: [{ title: 'Some story', link: 'https://example.com/a', date: '1 hour ago', description: 'x' }] }));
    mockedUtilityChat.mockResolvedValue(JSON.stringify(Array.from({ length: 6 }, (_, i) => ({
      headline: `Distinct story number ${i} about topic${i}`, summary: `Summary ${i}.`, category: 'us', chatPrompt: `q${i}?`, published: '1 hour ago',
    }))));

    await fetchNewsHeadlines('', '', '', []);
    // The prompt is the second message; assert the real contract text reached the model.
    const sent = mockedUtilityChat.mock.calls[0][0] as any[];
    const userPrompt = String(sent[sent.length - 1].content);
    expect(userPrompt).toContain('"eventDate"');
    expect(userPrompt).toContain('UNDERLYING EVENT DATE');
    expect(userPrompt).toContain('NEVER copy the republish date');
  });
});