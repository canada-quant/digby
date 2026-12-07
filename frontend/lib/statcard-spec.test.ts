/**
 * statcard-spec tests (ticket 36d1f586) — the pure parser behind the inline
 * stat card. Acceptance bar: every shape the model realistically emits parses;
 * every unusable block returns ok:false with a one-line reason (NEVER throws);
 * action labels — which become the USER's next message — are sanitized,
 * deduped and capped; caps (length, combatants, bars, tiles, actions) hold.
 */

import { describe, expect, it } from 'vitest';
import {
  barPercent,
  formatBarNumbers,
  formatLevel,
  isBarLow,
  isBarOverCap,
  MAX_ACTION_CHARS,
  MAX_ACTIONS,
  MAX_BARS,
  MAX_COMBATANTS,
  MAX_SPEC_CHARS,
  parseStatCardSpec,
  sanitizeStatCardAction,
} from '@/lib/statcard-spec';

const COMBATANT = {
  name: 'Ruby Rose',
  role: 'Huntress',
  level: 7,
  hp: { value: 58, max: 100 },
  resources: [{ label: 'Fullness', value: 124, max: 100 }],
  stats: [
    { label: 'Def', value: 14 },
    { label: 'Spd', value: 22 },
    { label: 'Dmg', value: 31 },
  ],
  numbers: [
    { label: 'Weight', value: '62 kg' },
    { label: 'Fat gained', value: 4 },
  ],
  actions: [{ label: 'Crescent slash' }],
};

const CARD = {
  title: 'Round 4 — the breached gate',
  turn: 'Ruby Rose',
  combatants: [COMBATANT],
  actions: [{ label: 'Strike the alpha' }, { label: 'Reload and retreat' }],
};

describe('parseStatCardSpec — the canonical shape', () => {
  it('parses the ticket-shape card with every field', () => {
    const r = parseStatCardSpec(JSON.stringify(CARD));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.title).toBe('Round 4 — the breached gate');
    expect(r.spec.turn).toBe('Ruby Rose');
    expect(r.spec.combatants).toHaveLength(1);
    const c = r.spec.combatants[0];
    expect(c.name).toBe('Ruby Rose');
    expect(c.role).toBe('Huntress');
    expect(c.level).toBe(7);
    expect(c.hp).toEqual({ label: 'HP', value: 58, max: 100 });
    expect(c.resources).toEqual([{ label: 'Fullness', value: 124, max: 100 }]);
    expect(c.stats).toEqual([
      { label: 'Def', value: '14' },
      { label: 'Spd', value: '22' },
      { label: 'Dmg', value: '31' },
    ]);
    expect(c.numbers).toEqual([
      { label: 'Weight', value: '62 kg' },
      { label: 'Fat gained', value: '4' },
    ]);
    expect(c.actions).toEqual(['Crescent slash']);
    expect(r.spec.actions).toEqual(['Strike the alpha', 'Reload and retreat']);
  });

  it('a single combatant at the root parses as a one-combatant card', () => {
    const r = parseStatCardSpec(JSON.stringify({ name: 'Fern', hp: { value: 3, max: 12 } }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.combatants).toHaveLength(1);
    expect(r.spec.combatants[0].name).toBe('Fern');
    expect(r.spec.actions).toEqual([]);
  });

  it('accepts the lenient aliases (units, health, bars, tiles, secondary, buttons, whoseTurn)', () => {
    const r = parseStatCardSpec(
      JSON.stringify({
        whoseTurn: 'Raven',
        units: [
          {
            name: 'Raven Sky',
            class: 'Sniper',
            lvl: '12',
            health: [34, 50],
            bars: [{ label: 'Aura', value: 80, cap: 100 }],
            tiles: { Def: 19, Spd: 27, Dmg: 44 },
            secondary: [['Weight', '74 kg']],
            buttons: ['Take the shot'],
          },
        ],
        options: ['Hold position'],
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.turn).toBe('Raven');
    const c = r.spec.combatants[0];
    expect(c.role).toBe('Sniper');
    expect(c.level).toBe(12);
    expect(c.hp).toEqual({ label: 'HP', value: 34, max: 50 });
    expect(c.resources).toEqual([{ label: 'Aura', value: 80, max: 100 }]);
    expect(c.stats).toContainEqual({ label: 'Def', value: '19' });
    expect(c.numbers).toContainEqual({ label: 'Weight', value: '74 kg' });
    expect(c.actions).toEqual(['Take the shot']);
    expect(r.spec.actions).toEqual(['Hold position']);
  });

  it('a bare-number hp means a 100 pool (a percentage HP)', () => {
    const r = parseStatCardSpec(JSON.stringify({ combatants: [{ name: 'A', hp: 58 }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.combatants[0].hp).toEqual({ label: 'HP', value: 58, max: 100 });
  });

  it('a resource bar WITHOUT a label is dropped, not rendered blank', () => {
    const r = parseStatCardSpec(
      JSON.stringify({ combatants: [{ name: 'A', resources: [{ value: 1, max: 10 }, { label: 'MP', value: 2, max: 5 }] }] }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.combatants[0].resources).toEqual([{ label: 'MP', value: 2, max: 5 }]);
  });

  it('stat/number values can be strings (Weight stays "62 kg", not NaN)', () => {
    const r = parseStatCardSpec(JSON.stringify({ combatants: [{ name: 'A', numbers: [{ label: 'Note', value: 'any text' }] }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.combatants[0].numbers).toEqual([{ label: 'Note', value: 'any text' }]);
  });
});

describe('parseStatCardSpec — FAIL-SAFE: never throws, always a one-line reason', () => {
  it('unparseable JSON', () => {
    const r = parseStatCardSpec('{ this is not json');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBeTruthy();
    expect(r.reason.length).toBeLessThanOrEqual(200);
  });

  it('empty block, non-object root, missing combatants', () => {
    expect(parseStatCardSpec('')).toEqual({ ok: false, reason: expect.any(String) });
    expect(parseStatCardSpec('[1,2]')).toEqual({ ok: false, reason: expect.any(String) });
    expect(parseStatCardSpec('{"title":"x"}')).toEqual({ ok: false, reason: expect.any(String) });
  });

  it('a combatant without a name fails the WHOLE card — never a partial roster', () => {
    const r = parseStatCardSpec(JSON.stringify({ combatants: [{ name: 'A', hp: { value: 1, max: 2 } }, { role: '??' }] }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('#2');
  });

  it('a truncated (half-streamed) block never throws', () => {
    const truncated = JSON.stringify(CARD).slice(0, 60);
    expect(() => parseStatCardSpec(truncated)).not.toThrow();
    expect(parseStatCardSpec(truncated).ok).toBe(false);
  });

  it('blocks over the size cap refuse to parse', () => {
    const huge = '{"combatants":[{"name":"' + 'x'.repeat(MAX_SPEC_CHARS) + '"}]}';
    const r = parseStatCardSpec(huge);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain(String(MAX_SPEC_CHARS));
  });

  it('more than MAX_COMBATANTS combatants refuse to parse', () => {
    const many = Array.from({ length: MAX_COMBATANTS + 1 }, (_, i) => ({ name: `C${i}` }));
    const r = parseStatCardSpec(JSON.stringify({ combatants: many }));
    expect(r.ok).toBe(false);
  });

  it('a roster of bare names (no content anywhere) is rejected as a lie', () => {
    const r = parseStatCardSpec(JSON.stringify({ combatants: [{ name: 'A' }, { name: 'B' }] }));
    expect(r.ok).toBe(false);
  });

  it('duplicate combatant names parse (twin summons) — the renderer keys by index', () => {
    const r = parseStatCardSpec(
      JSON.stringify({ combatants: [
        { name: 'Beowulf', hp: { value: 30, max: 30 } },
        { name: 'Beowulf', hp: { value: 12, max: 30 } },
      ] }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.combatants).toHaveLength(2);
    expect(r.spec.combatants[1].hp!.value).toBe(12);
  });
});

describe('caps hold', () => {
  it('bars, tiles, numbers and actions are capped per combatant', () => {
    const c = {
      name: 'A',
      resources: Array.from({ length: MAX_BARS + 3 }, (_, i) => ({ label: `R${i}`, value: 1, max: 2 })),
      stats: Array.from({ length: 10 }, (_, i) => ({ label: `S${i}`, value: i })),
      numbers: Array.from({ length: 12 }, (_, i) => ({ label: `N${i}`, value: i })),
      actions: Array.from({ length: MAX_ACTIONS + 2 }, (_, i) => `Act ${i}`),
    };
    const r = parseStatCardSpec(JSON.stringify({ combatants: [c] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const parsed = r.spec.combatants[0];
    expect(parsed.resources.length).toBeLessThanOrEqual(MAX_BARS);
    expect(parsed.stats.length).toBeLessThanOrEqual(6);
    expect(parsed.numbers.length).toBeLessThanOrEqual(8);
    expect(parsed.actions.length).toBeLessThanOrEqual(MAX_ACTIONS);
  });
});

describe('sanitizeStatCardAction — the label becomes the USER\'S next message', () => {
  it('strips control characters and newlines (no multi-line payload into the composer)', () => {
    expect(sanitizeStatCardAction('Strike\r\nthe\r\nalpha')).toBe('Strike the alpha');
    expect(sanitizeStatCardAction('attack\u0000now')).toBe('attack now');
    // C1 controls too — NEL (U+0085) is a line break to some stacks (review NIT-4).
    expect(sanitizeStatCardAction('a\u0085b\u0090c')).toBe('a b c');
  });

  it('collapses whitespace, trims, rejects non-strings and blanks', () => {
    expect(sanitizeStatCardAction('  Reload    and   retreat  ')).toBe('Reload and retreat');
    expect(sanitizeStatCardAction('   ')).toBeNull();
    expect(sanitizeStatCardAction(42)).toBeNull();
    expect(sanitizeStatCardAction(null)).toBeNull();
  });

  it('caps the label length', () => {
    const long = 'x'.repeat(MAX_ACTION_CHARS + 50);
    const out = sanitizeStatCardAction(long);
    expect(out).not.toBeNull();
    expect(out!.length).toBeLessThanOrEqual(MAX_ACTION_CHARS);
    expect(out!.endsWith('…')).toBe(true);
  });

  it('action-label truncation never posts a lone surrogate (cross-review NIT)', () => {
    // 161 UTF-16 units; the 160-char cut lands ON the emoji's high surrogate.
    const label = 'a'.repeat(158) + '😀' + 'x';
    const out = sanitizeStatCardAction(label)!;
    expect(out.length).toBeLessThanOrEqual(MAX_ACTION_CHARS);
    expect(out.endsWith('…')).toBe(true);
    expect(out.endsWith('\ud83d…')).toBe(false); // no lone high surrogate before the ellipsis
    expect(out.startsWith('a'.repeat(158))).toBe(true); // the emoji was dropped whole, not split
    expect(out.includes('\ufffd')).toBe(false);
  });

  it('label truncation never ends on a split surrogate pair (no U+FFFD)', () => {
    // 80-char name cap: a 4-byte emoji at the cut boundary must not be split.
    const name = '😀'.repeat(45); // 90 UTF-16 units > 80
    const r = parseStatCardSpec(JSON.stringify({ combatants: [{ name, hp: { value: 1, max: 2 } }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = r.spec.combatants[0].name;
    expect(out.endsWith('…')).toBe(true);
    expect(out.endsWith('\ud83d…')).toBe(false); // no lone high surrogate before the ellipsis
    expect(out.includes('\ufffd')).toBe(false);
  });

  it('dedupes case-insensitively', () => {
    const r = parseStatCardSpec(
      JSON.stringify({ combatants: [{ name: 'A', actions: ['Attack', 'attack', 'ATTACK'] }] }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spec.combatants[0].actions).toEqual(['Attack']);
  });
});

describe('bar math + formatters (pure, shared with the renderer)', () => {
  it('fill percent clamps; negative HP keeps honest numbers', () => {
    expect(barPercent({ label: 'HP', value: 58, max: 100 })).toBe(58);
    expect(barPercent({ label: 'HP', value: 150, max: 100 })).toBe(100);
    expect(barPercent({ label: 'HP', value: -12, max: 100 })).toBe(0);
    expect(barPercent({ label: 'HP', value: 5, max: 0 })).toBe(100); // degenerate max, non-zero value
    expect(barPercent({ label: 'HP', value: 0, max: 0 })).toBe(0);
  });

  it('over-cap and low states', () => {
    expect(isBarOverCap({ label: 'F', value: 124, max: 100 })).toBe(true); // the ticket's Fullness flag
    expect(isBarOverCap({ label: 'F', value: 100, max: 100 })).toBe(false);
    expect(isBarLow({ label: 'HP', value: 20, max: 100 })).toBe(true);
    expect(isBarLow({ label: 'HP', value: 58, max: 100 })).toBe(false);
    expect(isBarLow({ label: 'HP', value: 5, max: 0 })).toBe(false); // degenerate max never reads low
  });

  it('number formatting', () => {
    expect(formatBarNumbers({ label: 'HP', value: 58, max: 100 })).toBe('58/100');
    expect(formatBarNumbers({ label: 'HP', value: 124, max: 100 })).toBe('124/100');
    expect(formatBarNumbers({ label: 'HP', value: -12.5, max: 100 })).toBe('-12.5/100');
    expect(formatLevel(7)).toBe('Lv 7');
    expect(formatLevel(12.25)).toBe('Lv 12.25');
  });
});
