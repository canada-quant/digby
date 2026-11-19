/**
 * ENG-9 — the plugin registry over a REAL temp plugin directory (the instance
 * context store is an in-memory map). Pins the trust model:
 *  - DIGBY_PLUGINS_DIR unset ⇒ null, no filesystem and no store read;
 *  - only sub-directories holding digby-plugin.json are plugins (an "examples"
 *    folder, a dot-folder, a symlinked folder are skipped); the directory name
 *    must equal the manifest name; symlinks inside a plugin are refused;
 *  - a found plugin is DISABLED until an admin enables it; enabling pins the
 *    digest of EVERY file; a later change to any file stops the plugin
 *    ("changed"), and an enabled REQUIRED check that cannot load blocks every
 *    tool call (fail-closed) instead of silently disappearing;
 *  - hooks load from the hashed bytes and run; a missing export refuses the
 *    enable; a store error keeps the last applied set;
 *  - the admin view never returns an MCP tool's header values or query string.
 */

const store = new Map<string, any>();
const mockStoreGet = jest.fn(async (ns: string[], key: string) => store.get(`${ns.join('/')}::${key}`) ?? null);
const mockStorePut = jest.fn(async (ns: string[], key: string, value: any) => { store.set(`${ns.join('/')}::${key}`, JSON.parse(JSON.stringify(value))); });
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...(a as [string[], string])),
  storePut: (...a: any[]) => mockStorePut(...(a as [string[], string, any])),
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  activePlugins, clearPluginCache, discoverPlugins, getPluginsAdminView, setPluginEnabled, PLUGINS_STORE_NS, PLUGINS_STORE_KEY,
} from './plugin-registry';
import { PluginHookRunner } from './plugin-hooks';

const REFERENCE_DIR = path.resolve(__dirname, '../../../../../plugins/examples/audit-log');
const STORE_KEY = `${PLUGINS_STORE_NS.join('/')}::${PLUGINS_STORE_KEY}`;
const ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';

let root: string;
const write = async (rel: string, text: string) => {
  const p = path.join(root, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text);
};
const manifest = (name: string, over: Record<string, unknown> = {}) => JSON.stringify({
  name, version: '1.0.0', description: `The ${name} plugin.`,
  hooks: [{ point: 'beforeToolCall', module: 'hooks.js', export: 'check' }], ...over,
});
const ENV = { ...process.env };

beforeEach(async () => {
  jest.clearAllMocks();
  store.clear();
  clearPluginCache();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'eng9-plugins-'));
  process.env = { ...ENV, DIGBY_PLUGINS_DIR: root };
  await fs.cp(REFERENCE_DIR, path.join(root, 'audit-log'), { recursive: true });
});
afterEach(async () => {
  process.env = ENV;
  clearPluginCache();
  await fs.rm(root, { recursive: true, force: true });
});

describe('plugin registry (ENG-9)', () => {
  it('DIGBY_PLUGINS_DIR unset (or relative) ⇒ null, without touching the store', async () => {
    delete process.env.DIGBY_PLUGINS_DIR;
    expect(await activePlugins()).toBeNull();
    process.env.DIGBY_PLUGINS_DIR = 'relative/plugins';
    expect(await activePlugins()).toBeNull();
    expect(mockStoreGet).not.toHaveBeenCalled();
    const view = await getPluginsAdminView();
    expect(view).toMatchObject({ configured: false, plugins: [] });
  });

  it('discovers only manifest-bearing sub-directories; name must match; symlinks are refused', async () => {
    await write('examples/README.md', 'not a plugin');
    await write('.hidden/digby-plugin.json', manifest('hidden'));
    await write('wrong-dir/digby-plugin.json', manifest('other-name'));
    await write('wrong-dir/hooks.js', 'exports.check = () => undefined;');
    await write('linky/digby-plugin.json', manifest('linky'));
    await write('linky/hooks.js', 'exports.check = () => undefined;');
    await fs.symlink('/etc/hostname', path.join(root, 'linky', 'extra.txt'));
    await fs.symlink(path.join(root, 'audit-log'), path.join(root, 'aliased'));
    const { plugins, rootError } = await discoverPlugins(root);
    expect(rootError).toBeNull();
    expect(plugins.map((p) => p.dirName)).toEqual(['audit-log', 'linky', 'wrong-dir']);
    expect(plugins.find((p) => p.dirName === 'audit-log')).toMatchObject({ errors: [], manifest: { name: 'audit-log' } });
    expect(plugins.find((p) => p.dirName === 'audit-log')!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(plugins.find((p) => p.dirName === 'wrong-dir')!.errors[0]).toMatch(/must equal the directory name/);
    expect(plugins.find((p) => p.dirName === 'linky')!.errors[0]).toMatch(/extra\.txt is a symbolic link/);
  });

  it('a missing plugin directory is reported, not thrown', async () => {
    process.env.DIGBY_PLUGINS_DIR = path.join(root, 'nope');
    expect((await discoverPlugins(path.join(root, 'nope'))).rootError).toMatch(/does not exist/);
    expect(await activePlugins()).toEqual({ plugins: [], blockingHooks: [], problems: [] });
  });

  it('a found plugin is DISABLED until an admin enables it; enabling pins the digest and loads the hooks', async () => {
    const before = await activePlugins();
    expect(before!.plugins).toEqual([]);
    let view = await getPluginsAdminView();
    expect(view.plugins).toEqual([expect.objectContaining({ name: 'audit-log', version: '1.0.0', status: 'disabled', hooks: [expect.objectContaining({ point: 'afterToolCall', export: 'afterToolCall', required: false, timeoutMs: 500 })] })]);

    view = await setPluginEnabled('audit-log', true, ADMIN);
    expect(view.plugins[0]).toMatchObject({ status: 'enabled', enabledBy: ADMIN });
    expect(store.get(STORE_KEY)).toMatchObject({ enabled: [{ name: 'audit-log', digest: view.plugins[0].digest, required: false, by: ADMIN }], updatedBy: ADMIN });

    const set = await activePlugins();
    expect(set!.plugins.map((p) => p.manifest.name)).toEqual(['audit-log']);
    // The hook really runs (compiled from the hashed bytes): it logs through ctx.log and leaves the result alone.
    const log = jest.fn();
    const out = set!.plugins[0].hooks[0].fn({ plugin: 'audit-log', runId: 'r1', sessionId: 's1', kind: 'coding', role: 'orchestrator', step: 2, log }, { id: 'c1', name: 'read_file', args: { path: 'a', limit: 3 } }, 'twelve chars');
    expect(out).toBeUndefined();
    expect(JSON.parse(log.mock.calls[0][1])).toEqual({ event: 'tool_call', plugin: 'audit-log', runId: 'r1', sessionId: 's1', kind: 'coding', role: 'orchestrator', step: 2, tool: 'read_file', argNames: ['limit', 'path'], resultChars: 12 });

    view = await setPluginEnabled('audit-log', false, ADMIN);
    expect(view.plugins[0].status).toBe('disabled');
    expect((await activePlugins())!.plugins).toEqual([]);
  });

  it('changing ANY file after enabling stops the plugin ("changed") until it is enabled again', async () => {
    await setPluginEnabled('audit-log', true, ADMIN);
    await write('audit-log/NOTES.md', 'an unrelated file appeared');
    clearPluginCache();
    const set = await activePlugins();
    expect(set!.plugins).toEqual([]);
    expect(set!.problems).toEqual(['audit-log: its files changed since an admin enabled it']);
    expect(set!.blockingHooks).toEqual([]); // not a required check — it simply stops
    const view = await getPluginsAdminView();
    expect(view.plugins[0].status).toBe('changed');
    await setPluginEnabled('audit-log', true, ADMIN);
    expect((await activePlugins())!.plugins).toHaveLength(1);
  });

  it('an enabled REQUIRED check that can no longer load denies every tool call (fail-closed)', async () => {
    await write('policy/digby-plugin.json', manifest('policy', { hooks: [{ point: 'beforeToolCall', module: 'hooks.js', export: 'check', required: true }] }));
    await write('policy/hooks.js', 'exports.check = () => ({ allow: true });');
    await setPluginEnabled('policy', true, ADMIN);
    expect(store.get(STORE_KEY).enabled.find((e: any) => e.name === 'policy').required).toBe(true);
    await write('policy/hooks.js', 'exports.check = () => ({ allow: true }); // edited');
    clearPluginCache();
    const set = await activePlugins();
    expect(set!.plugins).toEqual([]);
    expect(set!.blockingHooks).toHaveLength(1);
    const d = await new PluginHookRunner(set!.blockingHooks).beforeToolCall(
      { runId: null, sessionId: 's', userId: null, kind: 'chat', role: 'orchestrator', model: 'm', permissionMode: 'auto', machineTriggered: false, step: 1 },
      { id: 'c', name: 'read_file', args: { path: 'x' } }, () => null,
    );
    expect(d).toMatchObject({ kind: 'deny', plugin: 'policy', failClosed: true });
    expect(d.kind === 'deny' && d.text).toMatch(/files changed since an admin enabled it/);
    // the directory vanishing is the same story
    await fs.rm(path.join(root, 'policy'), { recursive: true });
    clearPluginCache();
    expect((await activePlugins())!.problems).toEqual(['policy: its directory is gone']);
    // …even when the plugin directory is left with no plugin at all
    await fs.rm(path.join(root, 'audit-log'), { recursive: true });
    clearPluginCache();
    expect((await activePlugins())!.blockingHooks.map((h) => h.plugin)).toEqual(['policy']);
    const view = await getPluginsAdminView();
    expect(view.plugins.find((p) => p.name === 'policy')).toMatchObject({ status: 'missing' });
    await setPluginEnabled('policy', false, ADMIN); // an admin can still disable a vanished plugin
    expect(store.get(STORE_KEY).enabled.map((e: any) => e.name)).toEqual([]);
  });

  it('enable refuses an unknown (404), invalid (400) or unloadable (400) plugin — and writes nothing', async () => {
    await expect(setPluginEnabled('ghost', true, ADMIN)).rejects.toMatchObject({ statusCode: 404 });
    await write('broken/digby-plugin.json', '{"name": "broken", "version": "1"}');
    await expect(setPluginEnabled('broken', true, ADMIN)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/not valid: version: version must be semver/) });
    await write('noexport/digby-plugin.json', manifest('noexport'));
    await write('noexport/hooks.js', 'exports.other = () => undefined;');
    await expect(setPluginEnabled('noexport', true, ADMIN)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/does not export a function named "check"/) });
    await write('throws/digby-plugin.json', manifest('throws'));
    await write('throws/hooks.js', 'throw new Error("load-time failure");');
    await expect(setPluginEnabled('throws', true, ADMIN)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/load-time failure/) });
    expect(mockStorePut).not.toHaveBeenCalled();
    delete process.env.DIGBY_PLUGINS_DIR;
    await expect(setPluginEnabled('audit-log', true, ADMIN)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('a store error keeps the last applied set', async () => {
    await setPluginEnabled('audit-log', true, ADMIN);
    expect((await activePlugins())!.plugins).toHaveLength(1);
    mockStoreGet.mockRejectedValueOnce(new Error('db gone'));
    // force the TTL to lapse without dropping the applied set
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      expect((await activePlugins())!.plugins.map((p) => p.manifest.name)).toEqual(['audit-log']);
    } finally {
      (Date.now as jest.Mock).mockRestore();
    }
  });

  it('the admin view shows tools without header values or query strings', async () => {
    await write('lookup/digby-plugin.json', JSON.stringify({
      name: 'lookup', version: '0.1.0', description: 'Lookup tools.',
      tools: [
        { kind: 'mcp', name: 'find', description: 'Find a record.', endpoint: { url: 'https://tools.example.test/mcp?key=placeholder-key', headers: { Authorization: 'Bearer placeholder-token' } } },
        { kind: 'prompt', name: 'tip', description: 'A tip.', template: 'Do {{thing}}.' },
      ],
    }));
    const view = await getPluginsAdminView();
    const p = view.plugins.find((x) => x.name === 'lookup')!;
    expect(p.tools).toEqual([
      { name: 'find', exposedName: 'plugin_lookup_find', kind: 'mcp', readOnly: false, description: 'Find a record.', endpoint: 'https://tools.example.test/mcp' },
      { name: 'tip', exposedName: 'plugin_lookup_tip', kind: 'prompt', readOnly: true, description: 'A tip.', endpoint: null },
    ]);
    expect(JSON.stringify(view)).not.toMatch(/placeholder-token|placeholder-key/);
  });
});
