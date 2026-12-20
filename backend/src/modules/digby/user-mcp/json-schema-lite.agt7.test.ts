/**
 * AGT-7 — argument validation for bridged flows (json-schema-lite.ts): the
 * subset MCP tool schemas use, precise messages the model can act on, and
 * never a false refusal on a keyword the walker does not know.
 */

import { validateArgs } from './json-schema-lite';

const LEAD = {
  type: 'object',
  properties: {
    email: { type: 'string', minLength: 3 },
    stage: { type: 'string', enum: ['new', 'won', 'lost'] },
    score: { type: 'integer', minimum: 0, maximum: 100 },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    meta: { type: 'object', properties: { source: { type: 'string' } }, required: ['source'] },
  },
  required: ['email'],
  additionalProperties: false,
};

describe('validateArgs', () => {
  it('accepts arguments that match', () => {
    expect(validateArgs(LEAD, { email: 'a@b.c', stage: 'won', score: 7, tags: ['x'], meta: { source: 'web' } })).toEqual({ ok: true });
  });

  it('names every problem: missing required, wrong type, enum, bounds, unknown key, nested', () => {
    const r = validateArgs(LEAD, { stage: 'maybe', score: 101.5, tags: ['a', 'b', 'c', 'd'], meta: {}, extra: 1 });
    expect(r.ok).toBe(false);
    const msg = (r as any).errors.join(' | ');
    expect(msg).toContain('email is required');
    expect(msg).toContain('stage must be one of "new", "won", "lost"');
    expect(msg).toContain('score must be integer (got number)');
    expect(msg).toContain('tags must have at most 3 items');
    expect(msg).toContain('meta.source is required');
    expect(msg).toContain('extra is not an accepted argument');
  });

  it('type unions, number accepts integers, string length, array item types', () => {
    expect(validateArgs({ type: ['string', 'null'] }, null)).toEqual({ ok: true });
    expect(validateArgs({ type: 'number' }, 3)).toEqual({ ok: true });
    expect(validateArgs({ type: 'string', maxLength: 2 }, 'abc').ok).toBe(false);
    expect((validateArgs({ type: 'array', items: { type: 'number' } }, [1, 'x']) as any).errors[0]).toContain('arguments[1] must be number');
    expect(validateArgs({ type: 'object' }, [1]).ok).toBe(false);
  });

  it('an open object (no additionalProperties: false) takes extra keys; unknown keywords never refuse', () => {
    expect(validateArgs({ type: 'object', properties: {} }, { anything: true })).toEqual({ ok: true });
    expect(validateArgs({ type: 'object', properties: { a: { type: 'string', format: 'email', pattern: '^x' } } }, { a: 'nope' })).toEqual({ ok: true });
    expect(validateArgs(null, { a: 1 })).toEqual({ ok: true });
  });
});
