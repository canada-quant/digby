import { describe, it, expect } from 'vitest';
import { NextRequest } from 'next/server';
import { cleanPathFor, proxy } from './proxy';

/** Clean-URL proxy pins: internal /digby and legacy /crossmodel routes 308 to clean root URLs. */

const req = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
  new NextRequest(new URL(path, 'https://digby.ai'), { headers, method });

describe('cleanPathFor', () => {
  it('maps internal /digby and legacy /crossmodel paths to their clean root twins', () => {
    for (const prefix of ['/digby', '/crossmodel']) {
      expect(cleanPathFor(prefix)).toBe('/');
      expect(cleanPathFor(`${prefix}/`)).toBe('/');
      expect(cleanPathFor(`${prefix}/privacy`)).toBe('/privacy');
      expect(cleanPathFor(`${prefix}/terms`)).toBe('/terms');
      expect(cleanPathFor(`${prefix}/account`)).toBe('/account');
      expect(cleanPathFor(`${prefix}/projects/abc`)).toBe('/projects/abc');
      expect(cleanPathFor(`${prefix}/shared/chat/tok`)).toBe('/shared/chat/tok');
    }
  });
  it('leaves unknown sub-paths alone', () => {
    expect(cleanPathFor('/digby/nope')).toBeNull();
    expect(cleanPathFor('/digbyx')).toBeNull();
    expect(cleanPathFor('/crossmodel/nope')).toBeNull();
    expect(cleanPathFor('/crossmodelx')).toBeNull();
  });
});

describe('proxy', () => {
  it('308s document loads of /digby and legacy /crossmodel URLs, keeping the query', () => {
    for (const prefix of ['/digby', '/crossmodel']) {
      const res = proxy(req(`${prefix}?chatId=abc`));
      expect(res.status).toBe(308);
      expect(res.headers.get('location')).toBe('https://digby.ai/?chatId=abc');
      const r2 = proxy(req(`${prefix}/account?tab=integrations&google=connected`));
      expect(r2.headers.get('location')).toBe('https://digby.ai/account?tab=integrations&google=connected');
    }
  });

  it('client navigations to /digby or /crossmodel get the same 308 (the app router follows it)', () => {
    expect(proxy(req('/digby', { rsc: '1' })).status).toBe(308);
    expect(proxy(req('/digby/privacy', { rsc: '1' })).status).toBe(308);
    expect(proxy(req('/crossmodel', { rsc: '1' })).status).toBe(308);
    expect(proxy(req('/crossmodel/privacy', { rsc: '1' })).status).toBe(308);
  });

  it('does not redirect non-GET requests', () => {
    expect(proxy(req('/digby', {}, 'POST')).status).not.toBe(308);
    expect(proxy(req('/crossmodel', {}, 'POST')).status).not.toBe(308);
  });

  it('rewrites the root and app screens to their internal /digby routes', () => {
    expect(proxy(req('/')).headers.get('x-middleware-rewrite')).toBe('https://digby.ai/digby');
    expect(proxy(req('/account?tab=x')).headers.get('x-middleware-rewrite')).toBe('https://digby.ai/digby/account?tab=x');
    expect(proxy(req('/shared/chat/t')).headers.get('x-middleware-rewrite')).toBe('https://digby.ai/digby/shared/chat/t');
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

  it('does not loop when standalone HOSTNAME=127.0.0.1 rewrites / to /digby or forwards internal rewrite header', () => {
    const prev = process.env.HOSTNAME;
    process.env.HOSTNAME = '127.0.0.1';
    try {
      const localReq = new NextRequest(new URL('/', 'http://localhost:3000'));
      const rewritten = proxy(localReq);
      expect(rewritten.headers.get('x-middleware-rewrite')).toBe('http://127.0.0.1:3000/digby');
      // Even if a proxy loops /digby back with the internal rewrite marker, never 308.
      const looped = proxy(req('/digby', { 'x-digby-internal-rewrite': '1' }));
      expect(looped.status).not.toBe(308);
    } finally {
      if (prev === undefined) delete process.env.HOSTNAME;
      else process.env.HOSTNAME = prev;
    }
  });
});
