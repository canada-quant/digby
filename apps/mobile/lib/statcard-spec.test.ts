import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseStatCardSpec,
  barPercent,
  isBarOverCap,
  isBarLow,
  sanitizeStatCardAction,
} from './statcard-spec';

describe('statcard-spec (ticket 36d1f586)', () => {
  it('parses combatant roster with HP, over-cap resource bar, tiles, numbers, and actions', () => {
    const res = parseStatCardSpec(
      JSON.stringify({
        title: 'Round 4',
        turn: 'Ruby',
        combatants: [
          {
            name: 'Ruby',
            role: 'Huntress',
            level: 7,
            hp: { value: 20, max: 100 },
            resources: [{ label: 'Fullness', value: 124, max: 100 }],
            stats: { Def: 14, Spd: 22 },
            numbers: [{ label: 'Weight', value: '62 kg' }],
            actions: [{ label: 'Crescent slash' }],
          },
        ],
        actions: ['Strike', 'Retreat'],
      })
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    const c = res.spec.combatants[0];
    assert.equal(c.name, 'Ruby');
    assert.equal(isBarLow(c.hp!), true);
    assert.equal(isBarOverCap(c.resources[0]), true);
    assert.equal(barPercent(c.resources[0]), 100);
    assert.deepEqual(res.spec.actions, ['Strike', 'Retreat']);
  });

  it('strips C0/DEL/C1 control characters and preserves surrogate pairs when truncating actions', () => {
    assert.equal(sanitizeStatCardAction('Attack\n\u0085now\t!'), 'Attack now !');
    const longEmoji = `${'a'.repeat(158)}😀extra`;
    const sanitized = sanitizeStatCardAction(longEmoji);
    assert.ok(sanitized);
    assert.ok(!/[\uD800-\uDBFF]$/.test(sanitized!.slice(0, -1)));
  });

  it('rejects malformed or empty blocks without throwing', () => {
    assert.equal(parseStatCardSpec('{bad json').ok, false);
    assert.equal(parseStatCardSpec('{}').ok, false);
  });
});
