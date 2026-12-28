/**
 * AGT-4 parity — with no login wall, no saved login and no takeover, a browser
 * run behaves exactly as it did before AGT-4.
 *
 * For the cloud and local drivers (neither takeover- nor credential-capable)
 * the pins are exact: the same tool list object (no request_credentials), the
 * same event stream byte for byte (no run id, no takeover or credential
 * fields, no scrubbing artefacts), the same model-visible tool results, the
 * same final answer — and not one read or write to the run-control store.
 *
 * A hosted run that meets no login wall and no takeover differs only
 * additively: its frames carry {runId, takeover:{capable:true}} and it writes
 * one run record (deleted at the end) so "Take over" can find it; its driver
 * calls, tool results and answer are the same.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  stripThink: (s: string | null | undefined) => s || '',
}));
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(async () => null),
  freshLocalBrowserStatus: jest.fn(async (_id: string, fb: string) => fb),
}));

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession, BROWSER_TOOL_SCHEMA } from './glm-loop';
import { __setControlStoreForTests, ControlStore, memoryControlStore } from './run-control';
import { capture, mkDriver, toolTurn } from './agt4.testkit';

const URL = 'https://example.com/pricing';
const PAGE = 'Pricing — Starter $9, Team $29';

let storeOps: string[];
beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  const mem = memoryControlStore();
  storeOps = [];
  const spy = (name: keyof ControlStore) => async (...a: any[]) => { storeOps.push(`${name}:${a[0]}`); return (mem as any)[name](...a); };
  __setControlStoreForTests({ get: spy('get'), set: spy('set'), getDel: spy('getDel'), del: spy('del'), rPush: spy('rPush'), lPop: spy('lPop') } as ControlStore);
});
afterAll(() => __setControlStoreForTests(null));

function scripted() {
  const inputs: any[] = [];
  const turns = [
    toolTurn('c1', 'navigate', { url: URL }),
    toolTurn('c2', 'get_content', { format: 'text' }),
    toolTurn('c3', 'done', { message: 'Starter $9, Team $29.' }),
  ];
  (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
    inputs.push({ tools: opts.tools, messages: JSON.parse(JSON.stringify(opts.messages)) });
    return turns.shift();
  });
  return inputs;
}

const expectedEvents = (driver: string) => [
  { t: 'progress', d: { message: 'Choosing the right browser for this task…', stage: 'query' } },
  { t: 'progress', d: { message: driver, stage: 'browser-route' } },
  { t: 'progress', d: { message: `Opening ${URL}…`, stage: 'browsing' } },
  { t: 'browser-observation', d: { action: 'navigate', ok: true, url: URL, driver, preview: PAGE, reasoning: undefined } },
  { t: 'browser-observation', d: { action: 'screenshot', ok: true, live: true, url: URL, driver, screenshotBase64: 'AAAA', mime: 'image/png' } },
  { t: 'progress', d: { message: 'Reading the page…', stage: 'browsing' } },
  { t: 'browser-observation', d: { action: 'get_content', ok: true, url: URL, driver, preview: PAGE, reasoning: undefined } },
  { t: 'browser-observation', d: { action: 'screenshot', ok: true, live: true, url: URL, driver, screenshotBase64: 'AAAA', mime: 'image/png' } },
  { t: 'chunk', d: { content: 'Starter $9, Team $29.' } },
];

const expectedToolResults = [
  { role: 'tool', tool_call_id: 'c1', content: `ok=true\nurl=${URL}\ncontent:\n${PAGE}` },
  { role: 'tool', tool_call_id: 'c2', content: `ok=true\nurl=${URL}\ncontent:\n${PAGE}` },
];

describe.each(['cloud', 'local'] as const)('parity — %s driver, no login wall, no saved login, no takeover', (kind) => {
  it('same tools, events, tool results and answer; no run-control store traffic', async () => {
    const { driver } = mkDriver({ kind, pages: [PAGE], url: URL });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind, reason: kind });
    const inputs = scripted();
    const cap = capture();
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: null, sessionKey: 'chat:c1', message: 'read the pricing page', maxSteps: 6, deadlineMs: 120000, sendEvent: cap.sendEvent });

    expect(r.finalResponse).toBe('Starter $9, Team $29.');
    expect(r.driverUsed).toBe(kind);
    for (const i of inputs) expect(i.tools).toBe(BROWSER_TOOL_SCHEMA);
    expect(cap.events).toEqual(expectedEvents(kind));
    expect(inputs[2].messages.filter((m: any) => m.role === 'tool')).toEqual(expectedToolResults);
    expect(storeOps).toEqual([]);
    expect((driver.execute as jest.Mock).mock.calls.map((c: any[]) => c[0].name)).toEqual(['navigate', 'get_content']);
  });
});

describe('parity — hosted driver, no login wall, no takeover', () => {
  it('differs only by the additive run-id stamp and one run record', async () => {
    const { driver } = mkDriver({ kind: 'hosted', pages: [PAGE], url: URL, takeover: true, credentials: true });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'hosted', reason: 'hosted' });
    const inputs = scripted();
    const cap = capture();
    const r = await runBrowserAgentSession({ userId: 'u1', chatId: null, sessionKey: 'chat:c1', message: 'read the pricing page', maxSteps: 6, deadlineMs: 120000, sendEvent: cap.sendEvent });

    expect(r.finalResponse).toBe('Starter $9, Team $29.');
    const runId = cap.events.find((e) => e.t === 'browser-observation')!.d.runId;
    expect(runId).toMatch(/^br_[0-9a-f-]{36}$/);
    const stripped = cap.events.map((e) => {
      if (e.t !== 'browser-observation') return e;
      const { runId: _r, takeover, ...rest } = e.d;
      expect(takeover).toEqual({ capable: true });
      return { t: e.t, d: rest };
    });
    expect(stripped).toEqual(expectedEvents('hosted'));
    expect(inputs[2].messages.filter((m: any) => m.role === 'tool')).toEqual(expectedToolResults);
    expect(inputs[0].tools.map((t: any) => t.function.name)).toEqual([...BROWSER_TOOL_SCHEMA.map((t) => t.function.name), 'request_credentials', 'request_takeover']);
    // One run record written, the takeover key polled once per turn, everything removed at the end.
    expect(storeOps.filter((o) => o.startsWith('set:'))).toEqual([`set:bagent:run:${runId}`]);
    expect(storeOps.filter((o) => o.startsWith('get:')).every((o) => o === `get:bagent:takeover:${runId}`)).toBe(true);
    expect(storeOps).toEqual(expect.arrayContaining([`del:bagent:run:${runId}`, `del:bagent:takeover:${runId}`, `del:bagent:inbox:${runId}`]));
    expect((driver.execute as jest.Mock).mock.calls.map((c: any[]) => c[0].name)).toEqual(['navigate', 'get_content']);
  });
});
