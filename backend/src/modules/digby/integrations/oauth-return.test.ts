import { safeChatReturnTo, chatReturnTo, withConnectedMarker, oauthSuccessRedirect, takeOAuthReturnTo, stashOAuthReturnTo, connectCardIdFrom, chatIdFrom, issueConnectHandoff, takeConnectHandoff } from './oauth-return';
const mockGet = jest.fn(); const mockResolve = jest.fn();
jest.mock('../platform/pending-confirmations', () => ({
  getPendingConfirmation: (...a: unknown[]) => mockGet(...a),
  resolvePendingConfirmation: (...a: unknown[]) => mockResolve(...a),
}));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), setEx: jest.fn(), del: jest.fn(), getDel: jest.fn() } }));

const redis = () => jest.requireMock('../../../config/redis').default;
const card = (over: Record<string, unknown> = {}) => ({ id: 'cf_card-1', tool: 'connect_integration', status: 'pending', userId: 'u-owner', chatId: 'chat-a', args: { provider: 'slack' }, ...over });
/** A stash written by stashOAuthReturnTo for u-owner. */
const stashFor = (userId: string, target = '/digby?chatId=chat-a&cardId=cf_card-1') => JSON.stringify({ t: target, u: userId });

/** Ticket 7d5c9365 — return-to-chat after an in-chat Connect card's consent flow. */
describe('oauth return-to-chat', () => {
  beforeEach(() => { mockGet.mockReset(); mockResolve.mockReset(); redis().get.mockReset(); redis().getDel.mockReset(); redis().del.mockReset(); redis().del.mockResolvedValue(1); });
  it('accepts only a same-origin /digby path', () => {
    expect(safeChatReturnTo('/digby?chatId=abc')).toBe('/digby?chatId=abc');
    expect(safeChatReturnTo('/digby')).toBe('/digby');
    for (const bad of ['https://evil.example/digby', '//evil.example/digby', '/account?tab=integrations', '/digbyx', '/digby#x', '/digby\\@evil', '/digby?a=\\b', '', null, undefined, 42, '/digby?a=' + 'x'.repeat(600)]) {
      expect(safeChatReturnTo(bad)).toBeNull();
    }
  });
  it('builds the chat target and the connected marker', () => {
    expect(chatReturnTo('a b')).toBe('/digby?chatId=a%20b');
    expect(withConnectedMarker('/digby?chatId=abc', 'slack')).toBe('/digby?chatId=abc&connected=slack');
    expect(withConnectedMarker('/digby', 'x')).toBe('/digby?connected=x');
  });
  it('reads the card id and chat id out of a return target', () => {
    expect(connectCardIdFrom('/digby?chatId=a&cardId=cf_x-1')).toBe('cf_x-1');
    expect(connectCardIdFrom('/digby?chatId=cf_a')).toBeNull();
    expect(chatIdFrom('/digby?chatId=a%20b&cardId=cf_x-1')).toBe('a b');
    expect(chatIdFrom('/digby')).toBeNull();
  });
  it('stashes the target together with the user who started the consent', async () => {
    redis().setEx.mockResolvedValue('OK');
    await stashOAuthReturnTo('slack', 'st', '/digby?chatId=chat-a&cardId=cf_card-1', 'u-owner');
    expect(redis().setEx).toHaveBeenCalledWith('slack_oauth_returnTo:st', 300, stashFor('u-owner'));
    // Not a same-origin target: nothing stashed.
    redis().setEx.mockClear();
    await stashOAuthReturnTo('slack', 'st', 'https://evil.example', 'u-owner');
    expect(redis().setEx).not.toHaveBeenCalled();
  });
  it('retires the card only for its own owner, chat and provider (review fix)', async () => {
    redis().get.mockResolvedValue(stashFor('u-owner'));
    mockGet.mockResolvedValue(card());
    expect(await takeOAuthReturnTo('slack', 'st')).toBe('/digby?chatId=chat-a&cardId=cf_card-1');
    expect(mockResolve).toHaveBeenCalledWith('cf_card-1', 'consumed', expect.objectContaining({ connected: true }));

    // Another user's crafted link (they start the consent themselves): the
    // stash names THEM, so the victim's card is read but never resolved.
    mockResolve.mockClear(); mockGet.mockClear();
    redis().get.mockResolvedValue(stashFor('u-attacker'));
    await takeOAuthReturnTo('slack', 'st2');
    expect(mockResolve).not.toHaveBeenCalled();

    const notRetired = async (row: Record<string, unknown>, label: string) => {
      mockResolve.mockClear();
      mockGet.mockResolvedValue(row);
      redis().get.mockResolvedValue(stashFor('u-owner'));
      await takeOAuthReturnTo('slack', 'stx');
      expect(mockResolve).not.toHaveBeenCalled();
      expect(label).toBeTruthy();
    };
    // Same user, but the return target names a different chat than the card's.
    redis().get.mockResolvedValue(stashFor('u-owner', '/digby?chatId=other-chat&cardId=cf_card-1'));
    mockGet.mockResolvedValue(card());
    mockResolve.mockClear();
    await takeOAuthReturnTo('slack', 'st3');
    expect(mockResolve).not.toHaveBeenCalled();
    // A different provider's consent, a non-Connect row, and a row the starter
    // does not own are each left alone.
    await notRetired(card({ args: { provider: 'google' } }), 'provider');
    await notRetired(card({ tool: 'ask_user' }), 'tool');
    await notRetired(card({ userId: 'someone-else' }), 'owner');
    // A pre-binding stash (bare target, no user) still redirects, never resolves.
    mockResolve.mockClear(); mockGet.mockClear();
    redis().get.mockResolvedValue('/digby?chatId=chat-a&cardId=cf_card-1');
    expect(await takeOAuthReturnTo('slack', 'st4')).toBe('/digby?chatId=chat-a&cardId=cf_card-1');
    expect(mockGet).not.toHaveBeenCalled();
    // No card id ⇒ no lookup at all.
    redis().get.mockResolvedValue(stashFor('u-owner', '/digby?chatId=chat-a'));
    await takeOAuthReturnTo('slack', 'st5');
    expect(mockGet).not.toHaveBeenCalled();
  });
  it('issues a single-use handoff bound to user, provider and target', async () => {
    redis().setEx.mockResolvedValue('OK');
    const id = await issueConnectHandoff({ userId: 'u1', provider: 'slack', returnTo: '/digby?chatId=chat-a' });
    expect(id).toMatch(/^[a-f0-9]{48}$/);
    const [key, ttl, value] = redis().setEx.mock.calls[0];
    expect(key).toBe(`connect_handoff:${id}`);
    expect(ttl).toBe(90);
    expect(JSON.parse(value)).toEqual({ u: 'u1', p: 'slack', t: '/digby?chatId=chat-a' });
    // Unknown provider / no user / redis down ⇒ no handoff.
    expect(await issueConnectHandoff({ userId: 'u1', provider: 'github', returnTo: null })).toBeNull();
    expect(await issueConnectHandoff({ userId: '', provider: 'slack', returnTo: null })).toBeNull();
    redis().setEx.mockRejectedValue(new Error('down'));
    expect(await issueConnectHandoff({ userId: 'u1', provider: 'x', returnTo: null })).toBeNull();

    redis().getDel.mockResolvedValue(value as string);
    expect(await takeConnectHandoff(id)).toEqual({ userId: 'u1', provider: 'slack', returnTo: '/digby?chatId=chat-a' });
    expect(redis().getDel).toHaveBeenCalledWith(`connect_handoff:${id}`);
    expect(redis().del).not.toHaveBeenCalled();
    // Malformed ids, expired ids and garbage payloads yield nothing.
    for (const bad of [null, '', 'abc', 'G'.repeat(48), `${id}x`]) expect(await takeConnectHandoff(bad)).toBeNull();
    redis().getDel.mockResolvedValue(null);
    expect(await takeConnectHandoff(id)).toBeNull();
    redis().getDel.mockResolvedValue(JSON.stringify({ u: 'u1', p: 'github' }));
    expect(await takeConnectHandoff(id)).toBeNull();
    // A non-same-origin target is dropped to null rather than honoured.
    redis().getDel.mockResolvedValue(JSON.stringify({ u: 'u1', p: 'slack', t: 'https://evil.example' }));
    expect(await takeConnectHandoff(id)).toEqual({ userId: 'u1', provider: 'slack', returnTo: null });
    // Concurrent consumption (review fix): one read-and-delete, so two simultaneous
    // takers of the same id cannot both receive the payload — a mock that deletes on
    // read, like GETDEL, hands it to exactly one of them.
    let held: string | null = JSON.stringify({ u: 'u1', p: 'x', t: null });
    redis().getDel.mockImplementation(async () => { const v = held; held = null; return v; });
    const [first, second] = await Promise.all([takeConnectHandoff(id), takeConnectHandoff(id)]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
  });
  it('falls back to the integrations tab when no card asked', () => {
    expect(oauthSuccessRedirect('https://app.example', null, '/account?tab=integrations')).toBe('https://app.example/account?tab=integrations');
    expect(oauthSuccessRedirect('https://app.example', '/digby?chatId=a&connected=x', '')).toBe('https://app.example/digby?chatId=a&connected=x');
  });
});
