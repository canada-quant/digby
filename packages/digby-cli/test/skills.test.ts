import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { parseCommandLine } from '../src/args';
import { main } from '../src/cli';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-cli-skills-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function makeIo(cwd: string, fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>) {
  let out = '';
  let err = '';
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (c) => { out += c.toString(); });
  stderr.on('data', (c) => { err += c.toString(); });
  return {
    io: {
      stdin: new PassThrough(),
      stdout,
      stderr,
      cwd,
      configFile: path.join(cwd, 'nonexistent-config.json'),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      env: {
        DIGBY_URL: 'https://digby.example.test',
        DIGBY_TOKEN: 'dgt_test_cli_token_0001',
      },
    } as any,
    getOut: () => out,
    getErr: () => err,
  };
}

describe('digby skills CLI', () => {
  it('parses skills subcommands and flags cleanly', () => {
    expect(parseCommandLine(['skills'])).toMatchObject({ kind: 'skills', action: 'list' });
    expect(parseCommandLine(['skills', 'list', '--json'])).toMatchObject({ kind: 'skills', action: 'list', json: true });
    expect(parseCommandLine(['skills', 'install', 'agentskills.io/skills/deploy', '--name', 'my-deploy']))
      .toMatchObject({ kind: 'skills', action: 'install', target: 'agentskills.io/skills/deploy', name: 'my-deploy' });
    expect(parseCommandLine(['skills', 'import', './my-skills']))
      .toMatchObject({ kind: 'skills', action: 'import', target: './my-skills' });
    expect(parseCommandLine(['skills', 'review', '--accept', 'abc12345']))
      .toMatchObject({ kind: 'skills', action: 'review', accept: 'abc12345' });
    expect(() => parseCommandLine(['skills', 'install'])).toThrow(/usage/i);
    expect(() => parseCommandLine(['skills', 'review', '--accept', 'a', '--reject', 'b'])).toThrow(/only one/i);
  });

  it('lists skills and installs remote SKILL.md URLs via /platform/code/skills/import-url', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/skills') && init?.method === 'GET') {
        return new Response(JSON.stringify({
          skills: [{ id: 's1', name: 'release-notes', description: 'Draft release notes', scan: { verdict: 'clean' } }],
          library: [{ name: 'tdd', description: 'Test driven development' }],
          pendingSuggestions: 1,
          limit: 50,
        }), { status: 200 });
      }
      if (url.endsWith('/skills/import-url') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          id: 's2',
          name: 'deploy-check',
          description: 'Check deploy health',
          resolvedUrl: 'https://raw.githubusercontent.com/acme/skills/main/deploy-check/SKILL.md',
          ignoredKeys: ['allowed-tools'],
          scan: { verdict: 'clean' },
        }), { status: 201 });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const cwd = makeTmpDir();
    const listRun = makeIo(cwd, fetchMock);
    expect(await main(['skills', 'list'], listRun.io)).toBe(0);
    expect(listRun.getOut()).toContain('release-notes');
    expect(listRun.getOut()).toContain('Pending proposals: 1');

    const instRun = makeIo(cwd, fetchMock);
    expect(await main(['skills', 'install', 'https://github.com/acme/skills/blob/main/deploy-check/SKILL.md'], instRun.io)).toBe(0);
    expect(instRun.getOut()).toContain('Installed skill "deploy-check"');
    expect(instRun.getErr()).toContain('allowed-tools');
  });

  it('imports a directory of local SKILL.md files and reviews proposals by unique ID prefix', async () => {
    const cwd = makeTmpDir();
    fs.mkdirSync(path.join(cwd, 'my-skills', 'alpha'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'my-skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Alpha helper\n---\nAlways verify.\n',
    );

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/skills/import') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 's3', name: 'alpha', description: 'Alpha helper' }), { status: 201 });
      }
      if (url.endsWith('/skills/suggestions') && init?.method === 'GET') {
        return new Response(JSON.stringify({
          pending: [{ id: '11112222-3333-4444-5555-666677778888', name: 'db-audit', description: 'Audit queries', rationale: 'Reused twice', status: 'pending', createdAt: '2026-12-27T00:00:00Z' }],
          recent: [],
          limit: 20,
        }), { status: 200 });
      }
      if (url.includes('/skills/suggestions/11112222-3333-4444-5555-666677778888/accept')) {
        return new Response(JSON.stringify({
          suggestion: { id: '11112222-3333-4444-5555-666677778888', name: 'db-audit', status: 'accepted' },
          skill: { id: 'aaaa1111-0000-0000-0000-000000000000', name: 'db-audit', description: 'Audit queries' },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const impRun = makeIo(cwd, fetchMock);
    expect(await main(['skills', 'import', './my-skills'], impRun.io)).toBe(0);
    expect(impRun.getOut()).toContain('Imported "alpha"');

    const revRun = makeIo(cwd, fetchMock);
    expect(await main(['skills', 'review', '--accept', '11112222'], revRun.io)).toBe(0);
    expect(revRun.getOut()).toContain('Accepted proposal "db-audit"');
  });
});
