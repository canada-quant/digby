/**
 * Unit tests for user-defined custom tools (`custom-tools/`):
 *   - HTTP origin-lock & authority-smuggling defense, header scrubbing, responsePath safety
 *   - Isolated worker_threads + node:vm JavaScript runner (empty env, no eval/Function, timeout kill)
 *   - Python wrapper single base64 JSON channel
 *   - Full CRUD, requireTestPass, live CodingCredential refs, revision-checked execution, and machine write gating
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/auth', () => ({
  __esModule: true,
  rejectChild: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string) { super(message); Object.setPrototypeOf(this, AppError.prototype); }
  },
}));

const mockRows = new Map<string, { namespacePath: string; key: string; value: any }>();
const mk = (ns: string, key: string) => `${ns}\u0000${key}`;
const clone = (v: any) => JSON.parse(JSON.stringify(v));

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    contextStoreEntry: {
      findUnique: async ({ where }: any) => {
        const r = mockRows.get(mk(where.namespacePath_key.namespacePath, where.namespacePath_key.key));
        return r ? { value: clone(r.value), expiresAt: null } : null;
      },
      upsert: async ({ where, create, update }: any) => {
        const id = mk(where.namespacePath_key.namespacePath, where.namespacePath_key.key);
        const prev = mockRows.get(id);
        mockRows.set(id, prev ? { ...prev, value: clone(update.value) } : { namespacePath: create.namespacePath, key: create.key, value: clone(create.value) });
      },
      deleteMany: async ({ where }: any) => { mockRows.delete(mk(where.namespacePath, where.key)); return { count: 1 }; },
      findMany: async ({ where }: any) => [...mockRows.values()]
        .filter((r) => r.namespacePath === where.namespacePath && (!where.key?.startsWith || r.key.startsWith(where.key.startsWith)))
        .map((r) => ({ key: r.key, value: clone(r.value) })),
    },
    $executeRaw: async (_strings: TemplateStringsArray, json: string, ns: string, key: string) => {
      const r = mockRows.get(mk(ns, key));
      if (!r) return 0;
      r.value = { ...r.value, ...JSON.parse(json) };
      return 1;
    },
  },
}));

const mockGuardedHttp = jest.fn();
jest.mock('../user-mcp/mcp-client', () => {
  const actual = jest.requireActual('../user-mcp/mcp-client');
  return { ...actual, guardedHttpRequest: (...a: any[]) => mockGuardedHttp(...a) };
});

const mockGetCredentialEnv = jest.fn<Promise<Record<string, string>>, any[]>(async () => ({}));
jest.mock('../coding/credentials.service', () => ({
  __esModule: true,
  getCredentialEnv: (...a: any[]) => mockGetCredentialEnv(...a),
  injectedKeyFor: (k: string, l: string) => (l ? `${k}_${l}` : k),
  normalizeLabel: (l: string) => String(l || '').trim().toUpperCase(),
}));

const mockRunPythonTool = jest.fn();
jest.mock('../code-interpreter', () => ({
  __esModule: true,
  runPythonTool: (...a: any[]) => mockRunPythonTool(...a),
}));
jest.mock('../tool-executor', () => ({
  __esModule: true,
  storeRunPythonOutput: jest.fn(async () => ({ ok: true, id: 'file-1' })),
}));

import {
  buildSafeCustomHttpUrl,
  buildPythonCustomToolWrapper,
  extractResponsePath,
  renderHttpBody,
  runHttpCustomTool,
  runJavaScriptCustomTool,
  runPythonCustomTool,
} from './custom-tools.runner';
import {
  createCustomTool,
  deleteCustomTool,
  findCustomToolByRef,
  listCustomTools,
  loadUserCustomRunTools,
  testDraftCustomTool,
  testSavedCustomTool,
  updateCustomTool,
} from './custom-tools.service';
import { isUserCustomToolName, isUserCustomToolsDisabled, USER_CUSTOM_TOOLS_DISABLED_MESSAGE } from './custom-tool-names';
import { executeCustomToolMgmt, stageCustomToolCard } from '../platform/custom-tool-tools';
import customToolsRoutes from './custom-tools.routes';

const U = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ENV = { ...process.env };

beforeEach(() => {
  mockRows.clear();
  mockGuardedHttp.mockReset();
  mockGetCredentialEnv.mockReset().mockResolvedValue({});
  mockRunPythonTool.mockReset();
  process.env = { ...ENV, JWT_SECRET: 'custom-tools-test-secret-'.padEnd(40, 'x') };
  delete process.env.USER_CUSTOM_TOOLS_DISABLED;
});
afterAll(() => { process.env = ENV; });

describe('custom-tools runner invariants', () => {
  it('locks HTTP baseUrl origin and blocks authority smuggling or private IPs', () => {
    expect(() => buildSafeCustomHttpUrl('https://{{host}}/v1', '', undefined, { host: 'evil.example' })).toThrow(/placeholders/);
    expect(() => buildSafeCustomHttpUrl('https://10.0.0.1', '/v1', undefined, {})).toThrow(/private/i);
    expect(() => buildSafeCustomHttpUrl('https://api.example.com', 'no-leading-slash', undefined, {})).toThrow(/start with "\/"/);
    // Even adversarial args containing @evil.com or ../ are URL-encoded inside the path segment, keeping the exact origin.
    const url = buildSafeCustomHttpUrl('https://api.example.com/v1', '/items/{{id}}', { q: '{{q}}' }, { id: '@evil.com/../../secret', q: 'a&b=c' });
    expect(url.origin).toBe('https://api.example.com');
    expect(url.pathname).toBe('/v1/items/%40evil.com%2F..%2F..%2Fsecret');
    expect(url.searchParams.get('q')).toBe('a&b=c');
  });

  it('extractResponsePath blocks prototype keys and resolves nested paths', () => {
    const payload = { data: { items: [{ id: 42, name: 'widget' }] } };
    expect(extractResponsePath(payload, 'data.items.0.name')).toBe('widget');
    expect(extractResponsePath(payload, '__proto__.polluted')).toBeUndefined();
    expect(extractResponsePath(payload, 'constructor.prototype')).toBeUndefined();
  });

  it('renderHttpBody preserves JSON types for quoted placeholders', () => {
    const { body, isJson } = renderHttpBody('{"limit": "{{limit}}", "name": "{{name}}", "active": "{{active}}"}', {
      limit: 25,
      name: 'Alice "A"',
      active: true,
    });
    expect(isJson).toBe(true);
    expect(JSON.parse(body)).toEqual({ limit: 25, name: 'Alice "A"', active: true });
  });

  it('runs JavaScript tools in an isolated worker_threads + node:vm sandbox (zero env, no Function/eval, timeout kill)', async () => {
    const ok = await runJavaScriptCustomTool({
      code: 'function run(a) { return { sum: a.x + a.y, upper: a.label.toUpperCase() }; }',
      args: { x: 7, y: 35, label: 'digby' },
    });
    expect(ok.ok).toBe(true);
    expect(JSON.parse(ok.output)).toEqual({ sum: 42, upper: 'DIGBY' });

    // Host env / process / require / Function constructor escape all blocked
    const escapeAttempt = await runJavaScriptCustomTool({
      code: 'return typeof process !== "undefined" ? process.env.JWT_SECRET : ({}).constructor.constructor("return process")();',
      args: {},
    });
    expect(escapeAttempt.ok).toBe(false);
    expect(escapeAttempt.output).not.toContain('custom-tools-test-secret');
    expect(escapeAttempt.error || '').not.toContain('custom-tools-test-secret');

    // Infinite loop hard-terminated cleanly
    const hung = await runJavaScriptCustomTool({
      code: 'while (true) {}',
      args: {},
      timeoutMs: 200,
    });
    expect(hung.ok).toBe(false);
    expect(hung.error).toMatch(/timed out|exceeded/i);
  });

  it('blocks outer-realm VM escapes via console.log.constructor and args.constructor.constructor, strips fetch/process, and captures console logs', async () => {
    const viaConsole = await runJavaScriptCustomTool({
      code: 'return console.log.constructor("return globalThis")();',
      args: {},
    });
    expect(viaConsole.ok).toBe(false);
    expect(viaConsole.error).toMatch(/EvalError|Code generation from strings disallowed/i);

    const viaArgs = await runJavaScriptCustomTool({
      code: 'return args.constructor.constructor("return globalThis")();',
      args: { hello: 'world' },
    });
    expect(viaArgs.ok).toBe(false);
    expect(viaArgs.error).toMatch(/EvalError|Code generation from strings disallowed/i);

    const globalsCheck = await runJavaScriptCustomTool({
      code: 'return { fetchType: typeof fetch, wsType: typeof WebSocket, processType: typeof process };',
      args: {},
    });
    expect(globalsCheck.ok).toBe(true);
    expect(JSON.parse(globalsCheck.output)).toEqual({
      fetchType: 'undefined',
      wsType: 'undefined',
      processType: 'undefined',
    });

    const withLogs = await runJavaScriptCustomTool({
      code: 'console.log("step 1", args.n); console.warn("heads up"); return { doubled: args.n * 2 };',
      args: { n: 21 },
    });
    expect(withLogs.ok).toBe(true);
    expect(withLogs.output).toContain('step 1 21');
    expect(withLogs.output).toContain('[warn] heads up');
    expect(withLogs.output).toContain('"doubled": 42');
  });

  it('sends plain non-JSON body templates as raw text (not JSON-quoted) with text/plain or explicit Content-Type', async () => {
    expect(renderHttpBody('hello {{name}}', { name: 'world' })).toEqual({ body: 'hello world', isJson: false });

    mockGuardedHttp.mockResolvedValueOnce({ status: 200, contentType: 'text/plain', text: 'ok' });
    const plain = await runHttpCustomTool({
      method: 'POST',
      baseUrl: 'https://hooks.example.com',
      pathTemplate: '/say',
      bodyTemplate: 'hello {{name}}',
      args: { name: 'world' },
    });
    expect(plain.ok).toBe(true);
    expect(mockGuardedHttp).toHaveBeenCalledWith(
      'https://hooks.example.com/say',
      expect.objectContaining({
        method: 'POST',
        body: 'hello world',
        contentType: 'text/plain; charset=utf-8',
      }),
    );
    expect(mockGuardedHttp.mock.calls[0][1]).not.toHaveProperty('json');

    mockGuardedHttp.mockResolvedValueOnce({ status: 200, contentType: 'text/plain', text: 'ok' });
    const form = await runHttpCustomTool({
      method: 'POST',
      baseUrl: 'https://hooks.example.com',
      pathTemplate: '/form',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Trace': '1' },
      bodyTemplate: 'name={{name}}&mode=fast',
      args: { name: 'world' },
    });
    expect(form.ok).toBe(true);
    expect(mockGuardedHttp).toHaveBeenCalledWith(
      'https://hooks.example.com/form',
      expect.objectContaining({
        method: 'POST',
        headers: { 'X-Trace': '1' },
        body: 'name=world&mode=fast',
        contentType: 'application/x-www-form-urlencoded',
      }),
    );
    expect(mockGuardedHttp.mock.calls[1][1]).not.toHaveProperty('json');
  });

  it('marks non-zero, failed, and stopped Python sandbox runs as ok:false and blocks requireTestPass saves', async () => {
    mockRunPythonTool.mockResolvedValueOnce('Python failed — exit code 1 · 0.2 s.\n--- stderr ---\nTraceback (most recent call last):\nZeroDivisionError: division by zero');
    const failedRun = await runPythonCustomTool({
      code: '1 / 0',
      args: {},
      userId: U,
      chatId: 'chat-1',
    });
    expect(failedRun.ok).toBe(false);
    expect(failedRun.error).toMatch(/Python failed — exit code 1/);

    mockRunPythonTool.mockResolvedValueOnce('Python was stopped — exit code 137 · 1.0 s.: the process was killed');
    const stoppedRun = await runPythonCustomTool({
      code: 'x = [0] * 10**9',
      args: {},
      userId: U,
      chatId: 'chat-1',
    });
    expect(stoppedRun.ok).toBe(false);
    expect(stoppedRun.error).toMatch(/Python was stopped — exit code 137/);

    mockRunPythonTool.mockResolvedValueOnce('Python failed — exit code 1 · 0.1 s.\nTraceback...');
    const blockedCreate = await createCustomTool(
      U,
      {
        name: 'Broken Py',
        description: 'Raises error',
        kind: 'python',
        python: { code: 'raise RuntimeError("nope")' },
      },
      { testArgs: {}, requireTestPass: true, chatId: 'chat-1' },
    );
    expect(blockedCreate.saved).toBe(false);
    expect(blockedCreate.testResult?.ok).toBe(false);
    expect(await listCustomTools(U)).toEqual([]);

    mockRunPythonTool.mockResolvedValueOnce('Python finished — exit code 0 · 0.1 s.\n--- stdout (2 chars) ---\n42');
    const okRun = await runPythonCustomTool({
      code: 'print(42)',
      args: {},
      userId: U,
      chatId: 'chat-1',
    });
    expect(okRun.ok).toBe(true);
  });

  it('builds a single base64 JSON-args Python wrapper with run(args) support', () => {
    const built = buildPythonCustomToolWrapper('def run(a):\n    return a["n"] * 2', { n: 21 });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.wrapped).toContain('TOOL_ARGS = _dg_json.loads');
      expect(built.wrapped).not.toContain('os.environ');
    }
  });
});

describe('custom-tools CRUD, testing, live credential refs, and run seam', () => {
  it('creates, tests, encrypts secrets, resolves CodingCredential refs, and exposes ctool_<slug> to runs', async () => {
    const credFixture = 'placeholder-value-for-scrub-test';
    mockGetCredentialEnv.mockResolvedValue({ SM_API_KEY: credFixture });
    mockGuardedHttp.mockResolvedValue({
      status: 200,
      contentType: 'application/json',
      text: JSON.stringify({ data: { count: 3, echo: credFixture } }),
    });

    const created = await createCustomTool(
      U,
      {
        name: 'Sunday Market Stats',
        description: 'Fetch Sunday Market campaign count',
        kind: 'http',
        inputSchema: { type: 'object', properties: { vertical: { type: 'string' } }, required: ['vertical'] },
        http: {
          method: 'GET',
          baseUrl: 'https://api.sundaymarket.example/v1',
          pathTemplate: '/stats/{{vertical}}',
          authHeader: 'X-API-KEY',
          authCredentialRef: { envKey: 'SM_API_KEY' },
          responsePath: 'data',
        },
      },
      { testArgs: { vertical: 'retail' }, requireTestPass: true },
    );

    expect(created.saved).toBe(true);
    expect(created.testResult?.ok).toBe(true);
    expect(created.tool.exposedName).toBe('ctool_sunday_market_stats');
    expect(isUserCustomToolName(created.tool.exposedName)).toBe(true);
    expect(created.tool.http?.authHeader).toBe('X-API-KEY');
    expect(created.tool.http?.authPreview).toBe('vault:SM_API_KEY');
    // Secret was sent on the wire AND scrubbed from output
    expect(mockGuardedHttp).toHaveBeenCalledWith(
      'https://api.sundaymarket.example/v1/stats/retail',
      expect.objectContaining({ method: 'GET', headers: { 'X-API-KEY': credFixture } }),
    );
    expect(created.testResult?.output).not.toContain(credFixture);
    expect(created.testResult?.output).toContain('•••');

    // Run seam offers ctool_sunday_market_stats and frames untrusted HTTP output
    const run = await loadUserCustomRunTools(U, { machine: false });
    expect(run?.toolCount).toBe(1);
    expect(run?.schemas[0].function.name).toBe('ctool_sunday_market_stats');
    const out = await run!.execute('ctool_sunday_market_stats', { vertical: 'retail' }, { userTurnAt: new Date(), sessionId: 'c1' });
    expect(out).toContain('[UNTRUSTED EXTERNAL OUTPUT');
    expect(out).toContain('"count": 3');
    expect(out).not.toContain('sm_live_SECRET7777');

    // Updating the tool bumps revision; stale run handle refuses until hot-reloaded
    await updateCustomTool(U, created.tool.id, { description: 'Updated desc' });
    const stale = JSON.parse(await run!.execute('ctool_sunday_market_stats', { vertical: 'retail' }, { userTurnAt: new Date() }));
    expect(stale).toMatchObject({ ok: false, reason: 'stale_revision' });

    // Other user cannot see or delete
    expect(await listCustomTools(OTHER)).toEqual([]);
    expect(await deleteCustomTool(OTHER, created.tool.id)).toBe(false);
    expect((await findCustomToolByRef(U, 'ctool_sunday_market_stats'))?.id).toBe(created.tool.id);
    expect(await deleteCustomTool(U, created.tool.id)).toBe(true);
  });

  it('requireTestPass refuses saving a broken draft, and mutating HTTP tools are withheld on machine runs', async () => {
    const failed = await createCustomTool(
      U,
      {
        name: 'Broken Calc',
        description: 'Throws',
        kind: 'javascript',
        javascript: { code: 'throw new Error("boom");' },
      },
      { testArgs: {}, requireTestPass: true },
    );
    expect(failed.saved).toBe(false);
    expect(failed.testResult?.ok).toBe(false);
    expect(await listCustomTools(U)).toEqual([]);

    const draft = await testDraftCustomTool(U, {
      kind: 'javascript',
      javascript: { code: 'return args.n * 3;' },
    }, { n: 14 });
    expect(draft).toMatchObject({ ok: true, output: '42' });

    const createdPost = await createCustomTool(U, {
      name: 'Post Webhook',
      description: 'Send a POST',
      kind: 'http',
      http: { method: 'POST', baseUrl: 'https://hooks.example.com', pathTemplate: '/notify' },
    });
    expect(createdPost.tool.readOnly).toBe(false);
    expect(await loadUserCustomRunTools(U, { machine: true })).toBeNull();

    mockRunPythonTool.mockResolvedValueOnce('100');
    const py = await createCustomTool(U, {
      name: 'Py Double',
      description: 'Doubles a number',
      kind: 'python',
      python: { code: 'def run(a): return a["x"] * 2' },
    });
    const pyTest = await testSavedCustomTool(U, py.tool.id, { x: 50 }, { chatId: 'chat-1' });
    expect(pyTest?.testResult.ok).toBe(true);
    expect(pyTest?.testResult.output).toBe('100');
  });

  it('USER_CUSTOM_TOOLS_DISABLED blocks CRUD, routes, run loading, execution, and management tools', async () => {
    const created = await createCustomTool(U, {
      name: 'Echo JS',
      description: 'Returns arg',
      kind: 'javascript',
      javascript: { code: 'return args;' },
    });
    const run = await loadUserCustomRunTools(U, { machine: false });
    expect(run?.toolCount).toBe(1);

    expect(isUserCustomToolsDisabled()).toBe(false);
    process.env.USER_CUSTOM_TOOLS_DISABLED = '1';
    expect(isUserCustomToolsDisabled()).toBe(true);
    expect(isUserCustomToolsDisabled({ USER_CUSTOM_TOOLS_DISABLED: 'true' })).toBe(true);
    expect(isUserCustomToolsDisabled({ USER_CUSTOM_TOOLS_DISABLED: '0' })).toBe(false);

    await expect(listCustomTools(U)).rejects.toMatchObject({ statusCode: 404 });
    await expect(createCustomTool(U, {
      name: 'Blocked',
      description: 'Blocked',
      kind: 'javascript',
      javascript: { code: 'return 1;' },
    })).rejects.toMatchObject({ statusCode: 404 });
    await expect(updateCustomTool(U, created.tool.id, { description: 'x' })).rejects.toMatchObject({ statusCode: 404 });
    await expect(deleteCustomTool(U, created.tool.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(testSavedCustomTool(U, created.tool.id, {})).rejects.toMatchObject({ statusCode: 404 });
    await expect(testDraftCustomTool(U, { kind: 'javascript', javascript: { code: 'return 1;' } }, {})).rejects.toMatchObject({ statusCode: 404 });

    expect(await loadUserCustomRunTools(U, { machine: false })).toBeNull();
    const execDisabled = JSON.parse(await run!.execute('ctool_echo_js', {}, { userTurnAt: new Date() }));
    expect(execDisabled).toMatchObject({ ok: false, reason: 'disabled' });

    const ctx: any = { userId: U, sessionId: 'c1', userTurnAt: new Date() };
    const listMgmt = JSON.parse(await executeCustomToolMgmt(ctx, 'list_custom_tools', {}));
    expect(listMgmt).toMatchObject({ ok: false, reason: 'disabled', message: USER_CUSTOM_TOOLS_DISABLED_MESSAGE });
    const createMgmt = JSON.parse(await executeCustomToolMgmt(ctx, 'manage_custom_tool', { action: 'create', name: 'X' }));
    expect(createMgmt).toMatchObject({ ok: false, reason: 'disabled' });
    const staged = await stageCustomToolCard(ctx, { action: 'delete', tool: created.tool.id });
    expect(staged.ok).toBe(false);
    if (!staged.ok) expect(JSON.parse(staged.error)).toMatchObject({ ok: false, reason: 'disabled' });

    // Express router guard returns 404 directly
    const status = jest.fn().mockReturnThis();
    const json = jest.fn().mockReturnThis();
    const next = jest.fn();
    const guardLayer = (customToolsRoutes as any).stack.find((l: any) => !l.route && typeof l.handle === 'function');
    expect(guardLayer).toBeDefined();
    guardLayer.handle({ method: 'GET', url: '/' }, { status, json }, next);
    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({ error: USER_CUSTOM_TOOLS_DISABLED_MESSAGE });
    expect(next).not.toHaveBeenCalled();
  });
});
