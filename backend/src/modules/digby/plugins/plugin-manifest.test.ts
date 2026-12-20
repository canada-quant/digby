/**
 * ENG-9 — the digby-plugin.json schema (strict zod). Pins: the shipped
 * reference plugin parses; every malformed shape is refused with a reason
 * (never silently ignored): unknown keys, `required` outside beforeToolCall,
 * module paths that leave the plugin directory, bad names / versions, duplicate
 * hooks / tools, an empty plugin, non-http MCP endpoints, header injection.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { parsePluginManifest, parsePluginManifestText, MAX_TOOLS_PER_PLUGIN, PROMPT_TEMPLATE_MAX_CHARS } from './plugin-manifest';

const REFERENCE = path.resolve(__dirname, '../../../../../plugins/examples/audit-log/digby-plugin.json');

const base = (over: Record<string, unknown> = {}) => ({
  name: 'demo-plugin', version: '1.0.0', description: 'A demo.',
  hooks: [{ point: 'afterToolCall', module: 'hooks.js', export: 'afterToolCall' }],
  ...over,
});
const errorsOf = (raw: unknown): string[] => {
  const r = parsePluginManifest(raw);
  return r.ok ? [] : r.errors;
};

describe('plugin manifest (ENG-9)', () => {
  it('the shipped reference plugin (plugins/examples/audit-log) is a valid manifest', () => {
    const r = parsePluginManifestText(readFileSync(REFERENCE, 'utf8'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest).toMatchObject({ name: 'audit-log', version: '1.0.0', hooks: [{ point: 'afterToolCall', module: 'hooks.js', export: 'afterToolCall' }] });
  });

  it('accepts hooks at all four points, a required beforeToolCall, prompt and mcp tools', () => {
    const r = parsePluginManifest(base({
      hooks: [
        { point: 'beforeToolCall', module: 'lib/policy.cjs', export: 'check', required: true, timeoutMs: 300, order: 10 },
        { point: 'afterToolCall', module: 'hooks.js', export: 'after' },
        { point: 'beforeModelCall', module: 'hooks.js', export: 'note' },
        { point: 'afterModelCall', module: 'hooks.js', export: 'watch' },
      ],
      tools: [
        { kind: 'prompt', name: 'release_checklist', description: 'Steps.', template: 'Ship {{version}}.', inputSchema: { type: 'object', properties: { version: { type: 'string' } }, required: ['version'] } },
        { kind: 'mcp', name: 'lookup', description: 'Look up.', readOnly: true, endpoint: { url: 'https://tools.example.test/mcp', tool: 'lookup_v2', headers: { Authorization: 'Bearer placeholder' } } },
      ],
    }));
    expect(r.ok).toBe(true);
  });

  it('a plugin with only tools (no hooks) is valid; one with neither is refused', () => {
    expect(parsePluginManifest(base({ hooks: undefined, tools: [{ kind: 'prompt', name: 'tip', description: 'A tip.', template: 'x' }] })).ok).toBe(true);
    expect(errorsOf(base({ hooks: [] }))).toEqual(['a plugin must declare at least one hook or tool']);
  });

  it('refuses unknown keys anywhere (strict) — a typo never silently drops a hook', () => {
    expect(errorsOf(base({ extra: 1 })).join(' ')).toMatch(/Unrecognized key/i);
    expect(errorsOf(base({ hooks: [{ point: 'afterToolCall', module: 'hooks.js', export: 'a', requried: true }] })).join(' ')).toMatch(/hooks\[0\].*Unrecognized key/i);
  });

  it('only beforeToolCall can be required (observe hooks always fail open)', () => {
    for (const point of ['afterToolCall', 'beforeModelCall', 'afterModelCall']) {
      expect(errorsOf(base({ hooks: [{ point, module: 'hooks.js', export: 'a', required: true }] })).join(' ')).toMatch(/hooks\[0\]\.required: only a beforeToolCall hook can be "required"/);
    }
  });

  it('a hook module must stay inside the plugin directory and be .js / .cjs', () => {
    for (const module of ['../evil.js', '/abs/hooks.js', 'lib/../../x.js', './hooks.js', 'hooks.ts', 'hooks.mjs', 'a\\b.js', '.hidden.js']) {
      expect(errorsOf(base({ hooks: [{ point: 'afterToolCall', module, export: 'a' }] })).join(' ')).toMatch(/module must be a relative/);
    }
    expect(errorsOf(base({ hooks: [{ point: 'afterToolCall', module: 'hooks.js', export: 'not-an-identifier' }] })).join(' ')).toMatch(/export must be a JavaScript identifier/);
  });

  it('timeouts are bounded (50 ms – 10 s)', () => {
    expect(errorsOf(base({ hooks: [{ point: 'afterToolCall', module: 'hooks.js', export: 'a', timeoutMs: 10 }] })).join(' ')).toMatch(/timeoutMs/);
    expect(errorsOf(base({ hooks: [{ point: 'afterToolCall', module: 'hooks.js', export: 'a', timeoutMs: 60_000 }] })).join(' ')).toMatch(/timeoutMs/);
  });

  it('name, version and description rules', () => {
    expect(errorsOf(base({ name: 'Bad_Name' })).join(' ')).toMatch(/name must be/);
    expect(errorsOf(base({ name: 'x' })).join(' ')).toMatch(/name must be/);
    expect(errorsOf(base({ version: 'v1' })).join(' ')).toMatch(/version must be semver/);
    expect(errorsOf(base({ description: '   ' })).length).toBeGreaterThan(0);
    expect(errorsOf(base({ manifestVersion: 2 })).join(' ')).toMatch(/manifestVersion/);
  });

  it('duplicate hooks and duplicate tool names are refused; tools are capped', () => {
    const h = { point: 'afterToolCall', module: 'hooks.js', export: 'a' };
    expect(errorsOf(base({ hooks: [h, h] })).join(' ')).toMatch(/duplicate hook/);
    const t = { kind: 'prompt', name: 'tip', description: 'd', template: 'x' };
    expect(errorsOf(base({ tools: [t, t] })).join(' ')).toMatch(/duplicate tool name "tip"/);
    expect(errorsOf(base({ tools: Array.from({ length: MAX_TOOLS_PER_PLUGIN + 1 }, (_, i) => ({ ...t, name: `tip_${i}` })) })).join(' ')).toMatch(/tools/);
  });

  it('tool rules: names, prompt template size, inputSchema must be an object schema', () => {
    const t = { kind: 'prompt', name: 'tip', description: 'd', template: 'x' };
    expect(errorsOf(base({ tools: [{ ...t, name: 'Tip-1' }] })).join(' ')).toMatch(/tool name must be/);
    expect(errorsOf(base({ tools: [{ ...t, template: 'x'.repeat(PROMPT_TEMPLATE_MAX_CHARS + 1) }] })).length).toBeGreaterThan(0);
    expect(errorsOf(base({ tools: [{ ...t, inputSchema: { type: 'string' } }] })).join(' ')).toMatch(/inputSchema must describe an object/);
    expect(errorsOf(base({ tools: [{ ...t, kind: 'script', code: 'process.exit()' }] })).length).toBeGreaterThan(0);
  });

  it('an mcp tool needs an http(s) endpoint; header values cannot carry line breaks', () => {
    const t = { kind: 'mcp', name: 'lookup', description: 'd', endpoint: { url: 'https://tools.example.test/mcp' } };
    expect(parsePluginManifest(base({ tools: [t] })).ok).toBe(true);
    for (const url of ['file:///etc/passwd', 'ftp://tools.example.test/', 'not a url']) {
      expect(errorsOf(base({ tools: [{ ...t, endpoint: { url } }] })).join(' ')).toMatch(/endpoint\.url must be an http\(s\) URL/);
    }
    expect(errorsOf(base({ tools: [{ ...t, endpoint: { url: t.endpoint.url, headers: { 'X-Test': 'a\r\nInjected: 1' } } }] })).join(' ')).toMatch(/line breaks/);
    expect(errorsOf(base({ tools: [{ ...t, endpoint: { url: t.endpoint.url, command: 'sh' } }] })).join(' ')).toMatch(/Unrecognized key/i);
  });

  it('text that is not JSON reports a parse error', () => {
    const r = parsePluginManifestText('{ "name": ');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/digby-plugin\.json is not valid JSON/);
  });
});
