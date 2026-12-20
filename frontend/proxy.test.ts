import { describe, it, expect } from 'vitest';
import { NextRequest } from 'next/server';
import { cleanPathFor, proxy } from './proxy';

/** Clean-URL proxy pins: internal /digby routes are exposed cleanly at root. */

const req = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
  new NextRequest(new URL(path, 'https://digby.ai'), { headers, method });

describe('cleanPathFor', () => {
  it('maps internal /digby paths to their clean root twins', () => {
    expect(cleanPathFor('/digby')).toBe('/');
    expect(cleanPathFor('/digby/')).toBe('/');
    expect(cleanPathFor('/digby/privacy')).toBe('/privacy');
    expect(cleanPathFor('/digby/terms')).toBe('/terms');
    expect(cleanPathFor('/digby/account')).toBe('/account');
    expect(cleanPathFor('/digby/projects/abc')).toBe('/projects/abc');
    expect(cleanPathFor('/digby/shared/chat/tok')).toBe('/shared/chat/tok');
  });
  it('leaves unknown sub-paths alone', () => {
    expect(cleanPathFor('/digby/nope')).toBeNull();
    expect(cleanPathFor('/digbyx')).toBeNull();
  });
});

describe('proxy', () => {
  it('308s a document load of an internal /digby URL, keeping the query', () => {
    const res = proxy(req('/digby?chatId=abc'));
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('https://digby.ai/?chatId=abc');
    const r2 = proxy(req('/digby/account?tab=integrations&google=connected'));
    expect(r2.headers.get('location')).toBe('https://digby.ai/account?tab=integrations&google=connected');
  });

  it('client navigations to /digby get the same 308 (the app router follows it)', () => {
    expect(proxy(req('/digby', { rsc: '1' })).status).toBe(308);
    expect(proxy(req('/digby/privacy', { rsc: '1' })).status).toBe(308);
  });

  it('does not redirect non-GET requests', () => {
    expect(proxy(req('/digby', {}, 'POST')).status).not.toBe(308);
  });

  it('rewrites the root and app screens to their internal /digby routes', () => {
    expect(proxy(req('/')).headers.get('x-middleware-rewrite')).toBe('https://digby.ai/digby');
    expect(proxy(req('/account?tab=x')).headers.get('x-middleware-rewrite')).toBe('https://digby.ai/digby/account?tab=x');
    expect(proxy(req('/shared/chat/t')).headers.get('x-middleware-rewrite')).toBe('https://digby.ai/digby/shared/chat/t');
    // SUP-2: the Agents area and an agent's own page.
    expect(proxy(req('/agents?tab=activity')).headers.get('x-middleware-rewrite')).toBe('https://digby.ai/digby/agents?tab=activity');
    expect(proxy(req('/agents/abc')).headers.get('x-middleware-rewrite')).toBe('https://digby.ai/digby/agents/abc');
    expect(cleanPathFor('/digby/agents/abc')).toBe('/agents/abc');
  });

  it('passes top-level pages straight through (no prefix collisions)', () => {
    for (const p of ['/profile-x', '/projectsfoo', '/privacy', '/terms', '/setup', '/help', '/login']) {
      expect(proxy(req(p)).headers.get('x-middleware-rewrite'), p).toBeNull();
      expect(proxy(req(p)).status, p).not.toBe(308);
    }
  });
});
