/**
 * Long messages are never silently truncated (audit 2026-11-10,
 * frontend-chat-ux #2).
 *
 * Messages over 1,500 chars pre-register via POST /crossmodel/stream/register
 * because the SSE GET URL cannot carry the body. The old failure path fell
 * back to `message.substring(0, 1500)` and ran the turn on the first 1.5k
 * characters, with the tail already gone from the composer — a 20k-char spec
 * plus one network blip lost 18.5k chars with no error on screen. The builder
 * now THROWS, so the view retracts the echo and restores the draft.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api-client', () => ({ ensureFreshAuthCookie: vi.fn(async () => {}) }));

import { buildPlainStreamUrl } from './plain-session';

const originalFetch = globalThis.fetch;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ streamToken: '11111111-1111-4111-8111-111111111111' }) }));
  (globalThis as any).fetch = fetchMock;
});
afterEach(() => { (globalThis as any).fetch = originalFetch; });

const query = (url: string) => new URL(url).searchParams;

describe('buildPlainStreamUrl — a >1500-char message', () => {
  it('sends the FULL body in the register POST (nothing cut)', async () => {
    const long = 'x'.repeat(20_000);
    await buildPlainStreamUrl({ chatId: 'c1', message: long, mode: 'auto', webSearch: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.message).toHaveLength(20_000);
    expect(body.message).toBe(long);
  });

  it('on a register failure RAISES an explicit error instead of sending 1,500 chars', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}) } as any);
    const long = 'x'.repeat(20_000);
    await expect(buildPlainStreamUrl({ chatId: 'c1', message: long, mode: 'auto', webSearch: true }))
      .rejects.toThrow(/Could not send this message .*Nothing was sent/);
    // The only upstream call was the register POST — no truncated GET was built.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/crossmodel\/stream\/register$/);
  });

  it('also raises when the register REQUEST itself throws (network blip)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(buildPlainStreamUrl({ chatId: 'c1', message: 'y'.repeat(1600), mode: 'auto', webSearch: true }))
      .rejects.toThrow(/network down/);
  });

  it('a 1,500-char message is the boundary: still a direct GET, no register call', async () => {
    const atLimit = 'z'.repeat(1500);
    const url = await buildPlainStreamUrl({ chatId: 'c1', message: atLimit, mode: 'auto', webSearch: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(query(url).get('message')).toBe(atLimit);
  });

  it('a short message keeps working even when the network is down (no register needed)', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const url = await buildPlainStreamUrl({ chatId: 'c1', message: 'hi', mode: 'auto', webSearch: true });
    expect(query(url).get('message')).toBe('hi');
  });
});
