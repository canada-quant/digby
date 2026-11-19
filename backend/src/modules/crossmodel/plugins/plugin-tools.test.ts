/**
 * ENG-9 — plugin tools: declarative, never plugin JS.
 *  - prompt tools render {{placeholders}} (bounded, unknown → empty), framed as
 *    admin-installed instructions;
 *  - names are plugin_<slug>_<tool>; read-only flags; an unattended run keeps
 *    the read-only tools only; a prefix clash keeps the first plugin's tool;
 *  - mcp tools call a REAL local MCP endpoint through the user-MCP client — the
 *    SSRF fence applies (refused with it on; the loopback fixture lifts it via
 *    the two documented switches) and header values never reach the result.
 */

import http from 'http';
import { AddressInfo } from 'net';
import { executePluginTool, pluginToolEntries, renderPromptTemplate } from './plugin-tools';
import { isPluginToolName, pluginToolExposedName } from './plugin-tool-names';
import { parsePluginManifest, type PluginManifest } from './plugin-manifest';
import type { ActivePlugin } from './plugin-registry';

const plugin = (raw: Record<string, unknown>): ActivePlugin => {
  const r = parsePluginManifest({ version: '1.0.0', description: 'd', ...raw });
  if (!r.ok) throw new Error(r.errors.join('; '));
  return { manifest: r.manifest as PluginManifest, dir: '/x', digest: 'd', hooks: [] };
};

async function startMcp(handler: (msg: any, headers: http.IncomingHttpHeaders) => any): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      if (msg.id === undefined) { res.writeHead(202).end(); return; }
      const result = msg.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : handler(msg, req.headers);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const ENV = { ...process.env };
afterEach(() => { process.env = { ...ENV }; });

describe('plugin tool names', () => {
  it('plugin_<slug>_<tool>, disjoint from the user-MCP namespace', () => {
    expect(pluginToolExposedName('release-notes', 'draft')).toBe('plugin_releasenotes_draft');
    expect(pluginToolExposedName('a-very-long-plugin-name', 'x_y')).toBe('plugin_averylongplu_x_y');
    expect(isPluginToolName('plugin_audit_lookup')).toBe(true);
    expect(isPluginToolName('mcp_audit_lookup')).toBe(false);
    expect(isPluginToolName('plugin_')).toBe(false);
    expect(isPluginToolName('write_file')).toBe(false);
  });
});

describe('prompt tools', () => {
  it('renders placeholders (bounded); unknown ones become empty; never evaluates anything', () => {
    expect(renderPromptTemplate('Ship {{ version }} to {{env}}{{missing}}.', { version: '1.2.3', env: 'prod' })).toBe('Ship 1.2.3 to prod.');
    expect(renderPromptTemplate('{{list}} {{n}} {{flag}}', { list: ['a', 'b'], n: 3, flag: false })).toBe('["a","b"] 3 false');
    expect(renderPromptTemplate('{{x}}', { x: 'y'.repeat(10_000) }).length).toBe(4_000);
    expect(renderPromptTemplate('{{constructor}}{{__proto__}}', {})).toBe('');
    expect(renderPromptTemplate('${process.exit()} {{v}}', { v: '`x`' })).toBe('${process.exit()} `x`');
  });

  it('executes as framed admin-installed instructions', async () => {
    const p = plugin({ name: 'release', tools: [{ kind: 'prompt', name: 'checklist', description: 'Release steps.', template: 'Release {{version}}: tag, notes, announce.', inputSchema: { type: 'object', properties: { version: { type: 'string' } } } }] });
    const { entries } = pluginToolEntries([p], { machine: false });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ plugin: 'release', exposed: 'plugin_release_checklist', readOnly: true });
    expect(entries[0].schema.function).toEqual({
      name: 'plugin_release_checklist',
      description: '[Plugin · release · instructions] Release steps.',
      parameters: { type: 'object', properties: { version: { type: 'string' } } },
    });
    const out = await executePluginTool(entries[0], { version: '2.0.0' });
    expect(out).toBe('───── BEGIN PLUGIN "release" · checklist (instructions installed by this instance\'s admin) ─────\nRelease 2.0.0: tag, notes, announce.\n───── END PLUGIN checklist ─────');
  });
});

describe('which tools a run is offered', () => {
  const p1 = plugin({ name: 'tools-a', tools: [
    { kind: 'prompt', name: 'tip', description: 't', template: 'x' },
    { kind: 'mcp', name: 'read_thing', description: 'r', readOnly: true, endpoint: { url: 'https://a.example.test/mcp' } },
    { kind: 'mcp', name: 'write_thing', description: 'w', endpoint: { url: 'https://a.example.test/mcp' } },
  ] });
  const clash = plugin({ name: 'toolsa', tools: [{ kind: 'prompt', name: 'tip', description: 'clash', template: 'y' }] });

  it('a human run gets them all; an unattended run only the read-only ones (said once)', () => {
    expect(pluginToolEntries([p1], { machine: false }).entries.map((e) => [e.exposed, e.readOnly])).toEqual([
      ['plugin_toolsa_tip', true], ['plugin_toolsa_read_thing', true], ['plugin_toolsa_write_thing', false],
    ]);
    const machine = pluginToolEntries([p1], { machine: true });
    expect(machine.entries.map((e) => e.exposed)).toEqual(['plugin_toolsa_tip', 'plugin_toolsa_read_thing']);
    expect(machine.statusLines).toEqual(['1 plugin tool that change data is not offered on this unattended run']);
  });

  it('two plugins mapping to the same prefix: the first by name keeps the tool, the other is reported', () => {
    const { entries, statusLines } = pluginToolEntries([clash, p1], { machine: false });
    expect(entries.filter((e) => e.exposed === 'plugin_toolsa_tip').map((e) => e.plugin)).toEqual(['tools-a']);
    expect(statusLines).toEqual(['Plugin "toolsa": tool tip skipped — another plugin already offers plugin_toolsa_tip']);
  });
});

describe('mcp tools', () => {
  it('call the endpoint (remote tool name, arguments, static headers) and never echo a header value', async () => {
    const seen: any[] = [];
    const fx = await startMcp((msg, headers) => {
      seen.push({ method: msg.method, params: msg.params, auth: headers.authorization });
      return { content: [{ type: 'text', text: `found ${msg.params.arguments.id} (auth was ${headers.authorization})` }] };
    });
    process.env.USER_MCP_ALLOW_PRIVATE_HOSTS = '1';
    process.env.USER_MCP_ALLOW_HTTP = '1';
    try {
      const p = plugin({ name: 'records', tools: [{ kind: 'mcp', name: 'find', description: 'Find.', readOnly: true, endpoint: { url: fx.url, tool: 'records.find', headers: { Authorization: 'Bearer placeholder-secret' } } }] });
      const [entry] = pluginToolEntries([p], { machine: false }).entries;
      const out = await executePluginTool(entry, { id: 'r-1' });
      expect(out).toBe('[Plugin · records · find]\nfound r-1 (auth was •••)');
      expect(seen.find((s) => s.method === 'tools/call')).toMatchObject({ params: { name: 'records.find', arguments: { id: 'r-1' } }, auth: 'Bearer placeholder-secret' });
    } finally {
      await fx.close();
    }
  });

  it('the SSRF fence applies: a loopback / plain-http endpoint is refused unless the instance lifts it', async () => {
    delete process.env.USER_MCP_ALLOW_PRIVATE_HOSTS;
    delete process.env.USER_MCP_ALLOW_HTTP;
    const p = plugin({ name: 'local', tools: [{ kind: 'mcp', name: 'poke', description: 'p', endpoint: { url: 'http://127.0.0.1:9/mcp' } }] });
    const [entry] = pluginToolEntries([p], { machine: false }).entries;
    const out = JSON.parse(await executePluginTool(entry, {}));
    expect(out).toMatchObject({ ok: false, tool: 'plugin_local_poke', reason: 'blocked_url' });
  });

  it('an endpoint error comes back as { ok:false } with the reason', async () => {
    const fx = await startMcp(() => ({ isError: true, content: [{ type: 'text', text: 'record not found' }] }));
    process.env.USER_MCP_ALLOW_PRIVATE_HOSTS = '1';
    process.env.USER_MCP_ALLOW_HTTP = '1';
    try {
      const p = plugin({ name: 'records', tools: [{ kind: 'mcp', name: 'find', description: 'Find.', endpoint: { url: fx.url } }] });
      const [entry] = pluginToolEntries([p], { machine: false }).entries;
      expect(JSON.parse(await executePluginTool(entry, {}))).toEqual({ ok: false, tool: 'plugin_records_find', reason: 'tool_error', message: 'The "records" plugin\'s endpoint answered with an error: record not found' });
    } finally {
      await fx.close();
    }
  });
});
