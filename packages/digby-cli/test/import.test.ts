import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseCommandLine } from '../src/args';
import { importCommand, scanLocalImportSource } from '../src/commands/import';

const FAKE_KEY = ['sk', 'proj', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'].join('-');

function makeIo(cwd: string, env: Record<string, string> = {}) {
  let out = '';
  let err = '';
  return {
    io: {
      stdin: process.stdin,
      stdout: { write: (s: string) => { out += s; return true; } } as any,
      stderr: { write: (s: string) => { err += s; return true; } } as any,
      env: { ...env },
      cwd,
    },
    getOut: () => out,
    getErr: () => err,
  };
}

describe('digby import CLI command', () => {
  let tmpDir: string;
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-cli-import-'));
  });
  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('parses digby import argv variants cleanly', () => {
    expect(parseCommandLine(['import'])).toMatchObject({ kind: 'import', source: 'auto', apply: false });
    expect(parseCommandLine(['import', '/tmp/h', '--source', 'hermes', '--apply', '--json'])).toMatchObject({
      kind: 'import',
      source: 'hermes',
      targetPath: '/tmp/h',
      apply: true,
      json: true,
    });
  });

  it('scans Hermes ~/.hermes layout with nested skills and scrubs secrets in dry-run', async () => {
    await fs.mkdir(path.join(tmpDir, 'skills', 'ops', 'deploy-check'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'MEMORY.md'), `Prod notes. Leaked: ${FAKE_KEY}`);
    await fs.writeFile(path.join(tmpDir, 'USER.md'), 'Concise responses.');
    await fs.writeFile(
      path.join(tmpDir, 'skills', 'ops', 'deploy-check', 'SKILL.md'),
      `---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nRun smoke tests. Never expose ${FAKE_KEY}\n`,
    );
    await fs.writeFile(
      path.join(tmpDir, 'config.yaml'),
      'mcp_servers:\n  github:\n    command: npx\n',
    );

    const summary = await scanLocalImportSource('hermes', tmpDir);
    expect(summary.detected).toBe(true);
    expect(summary.memories).toHaveLength(2);
    expect(summary.skills).toHaveLength(1);
    expect(summary.skills[0].name).toBe('deploy-check');
    expect(summary.skills[0].body).not.toContain(FAKE_KEY);
    expect(summary.mcpServerNames).toEqual(['github']);
    expect(summary.secretsScrubbed).toBeGreaterThanOrEqual(2);

    const { io, getOut } = makeIo(tmpDir);
    const code = await importCommand({ source: 'hermes', targetPath: tmpDir, apply: false, json: false }, io);
    expect(code).toBe(0);
    expect(getOut()).toContain('deploy-check');
    expect(getOut()).toContain('Dry run only');
    expect(getOut()).not.toContain(FAKE_KEY);
  });

  it('uploads scrubbed skills with --apply and skips existing ones', async () => {
    await fs.mkdir(path.join(tmpDir, 'skills', 'new-skill'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'skills', 'existing-skill'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'skills', 'new-skill', 'SKILL.md'), '---\nname: new-skill\ndescription: Brand new\n---\nDo X.');
    await fs.writeFile(path.join(tmpDir, 'skills', 'existing-skill', 'SKILL.md'), '---\nname: existing-skill\ndescription: Already there\n---\nDo Y.');

    const posted: any[] = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/skills') && init?.method === 'GET') {
        return new Response(JSON.stringify({ skills: [{ id: '1', name: 'existing-skill', description: 'Already there' }] }), { status: 200 });
      }
      if (url.endsWith('/skills') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posted.push(body);
        return new Response(JSON.stringify({ id: '2', ...body }), { status: 201 });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
    };

    const { io, getOut } = makeIo(tmpDir, { DIGBY_URL: 'https://digby.example.test', DIGBY_TOKEN: 'dgt_test_token_1234567890' });
    const code = await importCommand({ source: 'hermes', targetPath: tmpDir, apply: true, json: false }, io, { fetch: fakeFetch });
    expect(code).toBe(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ name: 'new-skill', description: 'Brand new', body: 'Do X.' });
    expect(getOut()).toContain('[created] new-skill');
    expect(getOut()).toContain('[skipped] existing-skill');
  });

  it('supports Antigravity/Gemini alias, multiline YAML description, plugin skills, and --apply --update upsert', async () => {
    expect(parseCommandLine(['import', '/tmp/g', '--source', 'antigravity', '--apply', '--update'])).toMatchObject({
      kind: 'import',
      source: 'gemini',
      targetPath: '/tmp/g',
      apply: true,
      update: true,
    });

    await fs.writeFile(path.join(tmpDir, 'GEMINI.md'), '# Global Standing Rules\nAlways test.');
    await fs.mkdir(path.join(tmpDir, 'skills', 'ship-and-verify'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'skills', 'ship-and-verify', 'SKILL.md'),
      '---\nname: ship-and-verify\ndescription: >-\n  End-to-end ship\n  and live verification.\n---\n# Ship\nRun checks.\n',
    );
    await fs.mkdir(path.join(tmpDir, 'plugins', 'council', 'skills', 'frontier-council'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'plugins', 'council', 'skills', 'frontier-council', 'SKILL.md'),
      '---\nname: frontier-council\ndescription: Convene 3-seat council.\n---\nUse council_deliberate.\n',
    );
    await fs.writeFile(
      path.join(tmpDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { docs: { command: 'npx' } } }),
    );

    const summary = await scanLocalImportSource('gemini', tmpDir);
    expect(summary.detected).toBe(true);
    expect(summary.instructions).toHaveLength(1);
    expect(summary.skills.map((s) => s.name).sort()).toEqual(['frontier-council', 'ship-and-verify']);
    expect(summary.skills.find((s) => s.name === 'ship-and-verify')?.description).toBe('End-to-end ship and live verification.');
    expect(summary.mcpServerNames).toEqual(['docs']);

    const created: any[] = [];
    const patched: any[] = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/skills') && init?.method === 'GET') {
        return new Response(JSON.stringify({ skills: [{ id: 'sk-1', name: 'ship-and-verify', description: 'Old' }] }), { status: 200 });
      }
      if (url.endsWith('/skills/sk-1') && init?.method === 'PATCH') {
        patched.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: 'sk-1', name: 'ship-and-verify', description: 'Updated' }), { status: 200 });
      }
      if (url.endsWith('/skills') && init?.method === 'POST') {
        created.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: 'sk-2', name: 'frontier-council', description: 'New' }), { status: 201 });
      }
      return new Response(JSON.stringify({ error: `unexpected ${init?.method} ${url}` }), { status: 500 });
    };

    const { io, getOut } = makeIo(tmpDir, { DIGBY_URL: 'https://digby.example.test', DIGBY_TOKEN: 'dgt_test_token_1234567890' });
    const code = await importCommand({ source: 'gemini', targetPath: tmpDir, apply: true, update: true, json: false }, io, { fetch: fakeFetch });
    expect(code).toBe(0);
    expect(patched).toHaveLength(1);
    expect(patched[0].description).toBe('End-to-end ship and live verification.');
    expect(created).toHaveLength(1);
    expect(created[0].name).toBe('frontier-council');
    expect(getOut()).toContain('[updated] ship-and-verify');
    expect(getOut()).toContain('[created] frontier-council');
  });

  it('supports future-proof generic open-standard (.agents/skills) and other harnesses (windsurf, opencode, copilot, cline, aider)', async () => {
    await fs.mkdir(path.join(tmpDir, '.agents', 'skills', 'future-agent'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.agents', 'skills', 'future-agent', 'SKILL.md'),
      '---\nname: future-agent\ndescription: Cross-harness standard skill.\n---\nFollow spec.\n',
    );
    await fs.mkdir(path.join(tmpDir, '.opencode', 'skills', 'oc-lint'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.opencode', 'skills', 'oc-lint', 'SKILL.md'),
      '---\nname: oc-lint\ndescription: OpenCode linter.\n---\nRun lint.\n',
    );
    const { io, getOut } = makeIo(tmpDir);
    const code = await importCommand({ source: 'auto', targetPath: tmpDir, apply: false, json: true }, io);
    expect(code).toBe(0);
    const payload = JSON.parse(getOut());
    const sources = payload.results.map((r: any) => r.source).sort();
    expect(sources).toEqual(['generic', 'opencode']);
    const skillNames = payload.results.flatMap((r: any) => r.skills.map((s: any) => s.name)).sort();
    expect(skillNames).toEqual(['future-agent', 'oc-lint']);
  });
});
