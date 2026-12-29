/**
 * Ticket 89fa8bb3 (owner-approved dispatch 3f3a1046) — the home-greeting
 * name resolution order, extracted into lib/home-greeting-name.ts so it is
 * testable without mounting the 6k-line app/digby/page.tsx:
 *
 *   displayName (the Account → Profile override)  →  firstName  →  ''
 *
 * The displayName WINS over a set firstName (the whole point: a stale,
 * wrong or signup-inferred name — the deadname case — is corrected without
 * touching the auth/legal account fields), and '' means the bare greeting
 * renders exactly as before the feature.
 */
import { describe, expect, it } from 'vitest';
import { greetingName } from './home-greeting-name';

describe('greetingName (ticket 89fa8bb3)', () => {
  it('the display name overrides a set first name', () => {
    expect(greetingName({ displayName: 'Sam', firstName: 'Alex' })).toBe('Sam');
  });

  it('falls back to the first name when the display name is unset', () => {
    expect(greetingName({ displayName: '', firstName: 'Alex' })).toBe('Alex');
    expect(greetingName({ displayName: null, firstName: 'Alex' })).toBe('Alex');
    expect(greetingName({ firstName: 'Alex' })).toBe('Alex');
  });

  it("'' when neither is set — the bare greeting renders, exactly as before", () => {
    expect(greetingName({})).toBe('');
    expect(greetingName({ displayName: '', firstName: '' })).toBe('');
    expect(greetingName(null)).toBe('');
    expect(greetingName(undefined)).toBe('');
  });

  it('trims whitespace from whichever field wins', () => {
    expect(greetingName({ displayName: '  Sam  ', firstName: 'Alex' })).toBe('Sam');
    expect(greetingName({ displayName: '   ', firstName: ' Alex ' })).toBe('Alex');
    expect(greetingName({ displayName: '   ', firstName: '' })).toBe('');
  });

  it('a whitespace-only display name falls through to the first name (never a blank name in the greeting)', () => {
    expect(greetingName({ displayName: '   ', firstName: 'Alex' })).toBe('Alex');
  });
});
