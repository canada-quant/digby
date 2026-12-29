jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, getRedisClient: () => null }));

import { findFutureDatedClaims } from './run-evidence-guard';

describe('findFutureDatedClaims — dual-zone 1h DST-letter gloss & TLS notAfter expiry', () => {
  test('exempts adjacent +1h DST-letter swap gloss beside a non-future UTC anchor', () => {
    const now = new Date('2026-12-28T08:50:02Z');
    expect(
      findFutureDatedClaims('**Final state (as of 08:49Z / 01:49 AM PST):**', now),
    ).toEqual([]);
    expect(
      findFutureDatedClaims(
        '_Self-audit: Deliverable state (now 08:49:40Z / 01:49:40 AM PST): all checks green._',
        now,
      ),
    ).toEqual([]);
  });

  test('exempts trailing-date range & parenthetical dual-zone DST gloss shapes', () => {
    expect(
      findFutureDatedClaims(
        'Fresh reads this run (05:49–05:50Z, 10:49–10:50 PM PST Dec 27):',
        new Date('2026-12-28T05:51:35Z'),
      ),
    ).toEqual([]);

    expect(
      findFutureDatedClaims(
        'Conductor run complete at 03:28Z (8:28 PM PST-observed as 8:28 PM PDT per clock: 08:28:00 PM PDT Dec 27).',
        new Date('2026-12-28T03:38:13Z'),
      ),
    ).toEqual([]);

    expect(
      findFutureDatedClaims(
        '**Fresh enumeration** (tool clock CLOCK=2026-12-27T05:38:05Z, i.e. 10:38 PM PST Dec 26):',
        new Date('2026-12-27T05:51:22Z'),
      ),
    ).toEqual([]);
  });

  test('anti-smuggle: still convicts fabricated future stamps lacking a matching grounded UTC anchor', () => {
    const now = new Date('2026-12-28T08:50:02Z');
    // Bare +1h future PST claim with NO grounded UTC anchor must still convict.
    expect(
      findFutureDatedClaims('**Final state (as of 01:49 AM PST):**', now).length,
    ).toBeGreaterThan(0);

    // Wrong delta (+2h, not a 1h DST swap) beside a valid UTC anchor must still convict.
    expect(
      findFutureDatedClaims('Checked at 08:49Z / 02:49 AM PST', now).length,
    ).toBeGreaterThan(0);

    // Separate sentence / completed-work verb in the gap must still convict.
    expect(
      findFutureDatedClaims('Started at 08:49Z. Merged at 01:49 AM PST.', now).length,
    ).toBeGreaterThan(0);

    // Explicit ISO numeric offset is unambiguous — never treated as an ambiguous abbreviation typo.
    expect(
      findFutureDatedClaims('Checked at 08:49Z / 2026-12-28T01:49:00-08:00', now).length,
    ).toBeGreaterThan(0);
  });

  test('exempts TLS/X.509 notAfter certificate expiry lines and inline cues, while preserving anti-smuggle', () => {
    const now = new Date('2026-12-28T03:14:53Z');
    expect(
      findFutureDatedClaims(
        '- TLS notAfter: 2027-03-14 (app.example.test 19:25:01, api.example.test 19:25:06 GMT), direct.example.test 2027-03-17 20:33',
        now,
      ),
    ).toEqual([]);

    expect(
      findFutureDatedClaims(
        'Certificate not_after 2027-06-01T00:00:00Z (valid until 2027-06-01 00:00 UTC).',
        now,
      ),
    ).toEqual([]);

    // Anti-smuggle: a completed-work verb overrides a notAfter label header.
    expect(
      findFutureDatedClaims(
        'TLS notAfter: deployed and verified live at 2026-12-28T04:15:00Z',
        now,
      ).length,
    ).toBeGreaterThan(0);
  });
});
