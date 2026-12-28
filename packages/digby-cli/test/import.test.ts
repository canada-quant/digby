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
      if (url.endsWith('/api/digby/platform/code/skills') && init?.method === 'GET') {
        return new Response(JSON.stringify({ skills: [{ id: '1', name: 'existing-skill', description: 'Already there' }] }), { status: 200 });
      }
      if (url.endsWith('/api/digby/platform/code/skills') && init?.method === 'POST') {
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
});
