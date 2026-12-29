import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';

/**
 * Ticket 7d5c9365 review fixes — the Connect card start handoff route.
 * The session token never enters a URL: the card's id is exchanged (authenticated)
 * for a single-use handoff that the browser then opens.
 */
const mockGet = jest.fn();
jest.mock('../platform/pending-confirmations', () => ({ getPendingConfirmation: (...a: unknown[]) => mockGet(...a) }));
jest.mock('../../../middleware/auth', () => ({ authenticate: (req: any, _res: any, next: any) => next() }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), setEx: jest.fn(), del: jest.fn(), getDel: jest.fn() } }));
// The six provider controllers pull heavy config; only the start entry point matters here.
const started: string[] = [];
const stub = (provider: string) => ({ startAuth: (req: any, res: any) => { started.push(`${provider}:${req.user?.id}:${req.query.returnTo ?? ''}:${req.query.desktop ?? ''}`); res.status(204).end(); } });
jest.mock('../slack/slack-oauth.controller', () => ({ __esModule: true, default: stub('slack') }));
jest.mock('../google/google-oauth.controller', () => ({ __esModule: true, default: stub('google') }));
jest.mock('../microsoft/microsoft-oauth.controller', () => ({ __esModule: true, default: stub('microsoft') }));
jest.mock('../asana/asana-oauth.controller', () => ({ __esModule: true, default: stub('asana') }));
jest.mock('../x/x-oauth.controller', () => ({ __esModule: true, default: stub('x') }));
jest.mock('../xero/xero-oauth.controller', () => ({ __esModule: true, default: stub('xero') }));

import router from './connect-start.routes';

const redis = () => jest.requireMock('../../../config/redis').default;
const card = (over: Record<string, unknown> = {}) => ({
  id: 'cf_card-1', tool: 'connect_integration', status: 'pending', userId: 'u-owner', chatId: 'chat-a',
  args: { provider: 'slack', href: '/slack/auth?returnTo=%2Fdigby%3FchatId%3Dchat-a%26cardId%3Dcf_card-1', access: [] }, ...over,
});

describe('Connect card start handoff route', () => {
  let server: http.Server; let base: string; let caller: Record<string, unknown> = { id: 'u-owner' };
  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    // Stands in for `authenticate`: puts the signed-in user on the request.
    app.use((req, _res, next) => { (req as any).user = caller; next(); });
    app.use('/api', router);
    server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`; done(); });
  });
  afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });
  beforeEach(() => { mockGet.mockReset(); started.length = 0; caller = { id: 'u-owner' }; redis().getDel.mockReset(); redis().setEx.mockReset(); });
  const handoff = async (body: unknown) => (await fetch(`${base}/handoff`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  const open = (h: string) => fetch(`${base}/start?h=${h}`, { redirect: 'manual' });

  it('issues a handoff only for the caller\'s own pending Connect card', async () => {
    redis().setEx.mockResolvedValue('OK');
    mockGet.mockResolvedValue(card());
    const r = (await handoff({ id: 'cf_card-1' })) as { handoff?: string };
    expect(r.handoff).toMatch(/^[a-f0-9]{48}$/);
    expect(redis().setEx).toHaveBeenCalledWith(`connect_handoff:${r.handoff}`, 90, expect.stringContaining('"u":"u-owner"'));
    expect(redis().setEx.mock.calls[0][2]).toContain('"p":"slack"');
    // Another user's card, another tool's row, a resolved row, no id, and a Digby Kids child: nothing issued.
    redis().setEx.mockClear();
    mockGet.mockResolvedValue(card({ userId: 'someone-else' }));
    expect(((await handoff({ id: 'cf_card-1' })) as { handoff?: string }).handoff).toBeUndefined();
    mockGet.mockResolvedValue(card({ tool: 'ask_user' }));
    expect(((await handoff({ id: 'cf_card-1' })) as { handoff?: string }).handoff).toBeUndefined();
    mockGet.mockResolvedValue(card({ status: 'consumed' }));
    expect(((await handoff({ id: 'cf_card-1' })) as { handoff?: string }).handoff).toBeUndefined();
    expect(((await handoff({ id: '' })) as { handoff?: string }).handoff).toBeUndefined();
    mockGet.mockResolvedValue(card());
    caller = { id: 'u-owner', isChild: true };
    expect(((await handoff({ id: 'cf_card-1' })) as { handoff?: string }).handoff).toBeUndefined();
    expect(redis().setEx).not.toHaveBeenCalled();
  });

  it('starts the provider flow once per handoff and rejects a second use', async () => {
    const h = 'a'.repeat(48);
    redis().getDel.mockResolvedValue(JSON.stringify({ u: 'u-owner', p: 'slack', t: '/digby?chatId=chat-a&cardId=cf_card-1' }));
    expect((await open(h)).status).toBe(204);
    expect(redis().getDel).toHaveBeenCalledTimes(1);
    expect(redis().getDel).toHaveBeenCalledWith(`connect_handoff:${h}`);
    expect(redis().del).not.toHaveBeenCalled();
    expect(started).toEqual(['slack:u-owner:/digby?chatId=chat-a&cardId=cf_card-1:']);
    // Second use: consumed.
    redis().getDel.mockResolvedValue(null);
    expect((await open(h)).status).toBe(400);
    expect(started).toHaveLength(1);
    // Malformed ids never reach redis.
    redis().getDel.mockClear();
    expect((await open('nope')).status).toBe(400);
    expect(redis().getDel).not.toHaveBeenCalled();
  });

  it('dispatches each provider to its own start route with the bound user and target', async () => {
    for (const p of ['slack', 'google', 'microsoft', 'asana', 'x', 'xero']) {
      const h = p[0].repeat(48).replace(/[^a-f0-9]/g, 'a');
      redis().getDel.mockResolvedValue(JSON.stringify({ u: 'u-owner', p, t: '/digby?chatId=chat-a' }));
      expect((await open(`${h}&desktop=1`)).status).toBe(204);
    }
    expect(started).toEqual(['slack', 'google', 'microsoft', 'asana', 'x', 'xero'].map((p) => `${p}:u-owner:/digby?chatId=chat-a:1`));
    // A handoff names one provider; an unknown one is refused before dispatch.
    redis().getDel.mockResolvedValue(JSON.stringify({ u: 'u-owner', p: 'github', t: null }));
    expect((await open('a'.repeat(48))).status).toBe(400);
    expect(started).toHaveLength(6);
  });
});
