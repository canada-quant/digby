import { CONNECT_PROVIDERS, CONNECT_CARD_TOOL_SCHEMA, executeConnectCardTool } from './connect-card';
import { PLATFORM_TOOL_SCHEMA, isPlatformTool } from './platform-tools';

const mockRegister = jest.fn();
jest.mock('./pending-confirmations', () => ({ registerPendingConfirmation: (...a: unknown[]) => mockRegister(...a) }));
// platform-tools.ts (imported for the registry assertions) pulls in the DB client at load.
const mockUpdate = jest.fn();
jest.mock('../../../config/database', () => ({ __esModule: true, default: { pendingConfirmation: { update: (...a: unknown[]) => mockUpdate(...a) } } }));
// platform.service runs env validation at load; this suite only needs the tool registry.
jest.mock('./platform.service', () => ({ __esModule: true }));
// Root-level stub: several platform-tools import chains reach env validation at load.
jest.mock('../../../config/env', () => ({ __esModule: true, env: new Proxy({}, { get: () => '' }), parseEnv: () => ({}) }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }, logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

/** Ticket 7d5c9365 — the in-chat integration Connect card. */
describe('present_connect_card', () => {
  beforeEach(() => { mockRegister.mockReset(); mockUpdate.mockReset(); });
  it('is a registered platform tool with a short description', () => {
    expect(isPlatformTool('present_connect_card')).toBe(true);
    expect(PLATFORM_TOOL_SCHEMA.some((t: any) => t.function.name === 'present_connect_card')).toBe(true);
    expect(CONNECT_CARD_TOOL_SCHEMA[0].function.description.length).toBeLessThan(800);
  });
  it('stages a link card for the current chat and stores no token', async () => {
    mockRegister.mockResolvedValue({ confirmationId: 'cf_card-1' });
    const out = JSON.parse(await executeConnectCardTool({ sessionId: 'chat-1', userId: 'u1' }, { provider: 'slack', reason: 'post a summary' }));
    expect(out.ok).toBe(true);
    // The card's own id rides inside the return target so a successful connect retires it.
    expect(out.href).toBe('/slack/auth?returnTo=%2Fdigby%3FchatId%3Dchat-1%26cardId%3Dcf_card-1');
    expect(mockRegister).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'chat-1', userId: 'u1', tool: 'connect_integration',
      args: expect.objectContaining({ provider: 'slack', access: CONNECT_PROVIDERS.slack.access }),
    }));
    // The stored args carry the final href (the row is created first, so its id can be bound in).
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'cf_card-1' },
      data: { args: expect.objectContaining({ provider: 'slack', href: out.href, access: CONNECT_PROVIDERS.slack.access }) },
    }));
    expect(JSON.stringify(mockRegister.mock.calls[0])).not.toMatch(/token|Bearer/);
  });
  it('refuses unknown providers and anonymous sessions', async () => {
    expect(JSON.parse(await executeConnectCardTool({ sessionId: 'c', userId: 'u' }, { provider: 'plaid' })).ok).toBe(false);
    expect(JSON.parse(await executeConnectCardTool({ sessionId: '', userId: 'anon1' }, { provider: 'x' })).ok).toBe(false);
    expect(mockRegister).not.toHaveBeenCalled();
  });
});
