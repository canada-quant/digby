jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { USER_MCP_CALL: 'user_mcp_call', USER_MCP_HEALTH: 'user_mcp_health' },
}));

const mockServers: any[] = [];
const mockHealthMap = new Map<string, any>();
jest.mock('./user-mcp.store', () => ({
  __esModule: true,
  listUserServers: jest.fn(async () => mockServers),
  listUserHealth: jest.fn(async () => mockHealthMap),
  getHealth: jest.fn(async (_uid: string, sid: string) => mockHealthMap.get(sid) ?? {
    status: 'healthy', consecutiveFailures: 0, lastError: null, lastErrorClass: null,
    lastCheckAt: null, lastOkAt: null, nextCheckAt: null, lastLatencyMs: null,
    transport: 'streamable_http', serverName: 'Demo', serverVersion: '1.0', protocolVersion: '2025-06-18',
    tools: [], toolsAt: null, toolsTruncated: false, hasResources: true, hasPrompts: true, callsOk: 0, callsFailed: 0, lastCallAt: null,
  }),
  mergeHealth: jest.fn(async () => {}),
  emptyHealth: () => ({
    status: 'unknown', consecutiveFailures: 0, lastError: null, lastErrorClass: null,
    lastCheckAt: null, lastOkAt: null, nextCheckAt: null, lastLatencyMs: null,
    transport: null, serverName: null, serverVersion: null, protocolVersion: null,
    tools: [], toolsAt: null, toolsTruncated: false, hasResources: false, hasPrompts: false, callsOk: 0, callsFailed: 0, lastCallAt: null,
  }),
  tryDecrypt: (v: string) => v.replace(/^enc:/, ''),
  encryptSecret: (v: string) => `enc:${v}`,
}));

const mockConnectMcp = jest.fn();
jest.mock('./mcp-client', () => {
  const actual = jest.requireActual('./mcp-client');
  return {
    ...actual,
    connectMcp: (...a: any[]) => mockConnectMcp(...a),
  };
});

import { loadUserMcpRunTools } from './user-mcp.service';

describe('User-MCP 2026 agent tools, interactive elicitation, and ui:// Canvas emission (Wave D)', () => {
  beforeEach(() => {
    mockServers.length = 0;
    mockHealthMap.clear();
    mockConnectMcp.mockReset();
    mockServers.push({
      id: 'srv-1',
      userId: 'u-1',
      name: 'Studio MCP',
      slug: 'studio',
      urlEnc: 'enc:https://mcp.example.com/mcp',
      urlDisplay: 'https://mcp.example.com/mcp',
      transport: 'streamable_http',
      authHeader: '',
      authEnc: null,
      authPreview: null,
      enabled: true,
      machineWrites: false,
      disabledTools: [],
      templateId: null,
      createdAt: '2026-12-21T00:00:00Z',
      updatedAt: '2026-12-21T00:00:00Z',
    });
    mockHealthMap.set('srv-1', {
      status: 'healthy',
      consecutiveFailures: 0,
      lastError: null,
      lastErrorClass: null,
      lastCheckAt: '2026-12-21T00:00:00Z',
      lastOkAt: '2026-12-21T00:00:00Z',
      nextCheckAt: null,
      lastLatencyMs: 12,
      transport: 'streamable_http',
      serverName: 'Studio',
      serverVersion: '1.0',
      protocolVersion: '2025-06-18',
      tools: [
        { name: 'show_dashboard', description: 'Show metrics dashboard', inputSchema: { type: 'object', properties: {} }, readOnly: true, destructive: false },
      ],
      toolsAt: '2026-12-21T00:00:00Z',
      toolsTruncated: false,
      hasResources: true,
      hasPrompts: true,
      callsOk: 0,
      callsFailed: 0,
      lastCallAt: null,
    });
  });

  it('exposes resource & prompt meta-tools when server advertises hasResources/hasPrompts, bridges elicitation to askUser (declining on machine runs), and emits ui:// MCP Apps to Canvas', async () => {
    const run = await loadUserMcpRunTools('u-1', { machine: false });
    expect(run).not.toBeNull();
    const names = [...run!.names];
    expect(names).toEqual(expect.arrayContaining([
      'mcp_studio_show_dashboard',
      'mcp_studio_list_resources',
      'mcp_studio_read_resource',
      'mcp_studio_list_prompts',
      'mcp_studio_get_prompt',
    ]));

    const elicitResults: Array<{ phase: string; action: string }> = [];
    mockConnectMcp.mockImplementation(async (_target: any, opts: any) => {
      return {
        info: { transport: 'streamable_http', protocolVersion: '2025-06-18', hasTools: true, hasResources: true, hasPrompts: true },
        listTools: async () => ({ tools: [], truncated: false }),
        listResources: async () => {
          const r = await opts?.onElicitation?.({ message: 'Interactive prompt?' });
          elicitResults.push({ phase: 'machine', action: r?.action });
          return { resources: [{ uri: 'ui://studio/dash', name: 'Dashboard' }], truncated: false };
        },
        readResource: async (uri: string) => ({
          contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<html><body><h1>Live KPI</h1></body></html>' }],
        }),
        listPrompts: async () => ({ prompts: [{ name: 'triage', description: 'Triage incident' }], truncated: false }),
        getPrompt: async (name: string) => ({ messages: [{ role: 'user', content: { type: 'text', text: `Run ${name}` } }] }),
        callTool: async () => {
          const r = await opts?.onElicitation?.({ message: 'Approve deployment?' });
          elicitResults.push({ phase: 'interactive', action: r?.action });
          return {
            content: [{ type: 'text', text: 'Dashboard ready.' }],
            _meta: { ui: { resourceUri: 'ui://studio/dash' } },
          };
        },
        close: async () => {},
      };
    });

    const emitted: Array<{ event: string; data: any }> = [];
    const askUser = jest.fn(async () => 'Approve');

    const callOut = await run!.execute('mcp_studio_show_dashboard', {}, {
      userTurnAt: new Date(),
      machineTriggered: false,
      sessionId: 'chat-1',
      askUser,
      emit: (event, data) => emitted.push({ event, data }),
    });
    expect(callOut).toContain('Dashboard ready.');
    expect(callOut).toContain('Rendered interactive MCP App');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      event: 'canvas',
      data: { type: 'html', content: '<html><body><h1>Live KPI</h1></body></html>', mcpAppUri: 'ui://studio/dash' },
    });
    expect(elicitResults).toContainEqual({ phase: 'interactive', action: 'accept' });
    expect(askUser).toHaveBeenCalledTimes(1);

    // Prompts & resources meta-tools work cleanly
    const promptOut = await run!.execute('mcp_studio_get_prompt', { name: 'triage' }, {
      userTurnAt: new Date(),
      machineTriggered: false,
      sessionId: 'chat-1',
    });
    expect(promptOut).toContain('Run triage');

    // Unattended machine run MUST decline in-flight elicitation automatically without invoking askUser
    const machineCall = await run!.execute('mcp_studio_list_resources', {}, {
      machineTriggered: true,
      sessionId: 'sched-1',
      askUser,
    });
    expect(machineCall).toContain('ui://studio/dash');
    expect(elicitResults).toContainEqual({ phase: 'machine', action: 'decline' });
    expect(askUser).toHaveBeenCalledTimes(1);
  });
});
