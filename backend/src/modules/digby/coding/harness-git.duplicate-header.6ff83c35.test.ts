/**
 * Ticket 6ff83c35 (2026-11-24) — git_push / open_pull_request returned HTTP 400
 * `remote: Duplicate header: "Authorization"` (live: 29 app_error_logs rows in
 * 24h — session-history sync pushes/ls-remotes on two projects + the mirror
 * fetch — starting when the Wave-E residual 4d346b10f1 deployed).
 *
 * ROOT CAUSE (measured, raw-socket capture): `harnessGitRemoteAuthPairs`
 * emitted the SAME `Authorization: Basic` header under BOTH
 * `http.<origin>.extraHeader` AND `http.<exact-url>.extraHeader`; git sends
 * ONE header line per DISTINCT matching key-string, so every harness remote
 * request carried TWO Authorization lines and GitHub's smart-HTTP endpoint
 * rejects that with 400. A Node http capture server cannot see this (its
 * parser surfaces only the FIRST duplicate Authorization header — that is why
 * the Wave-E suite stayed green), so this suite captures the RAW socket bytes.
 *
 * REGRESSION PINS:
 *   1. defect replay — the PRE-FIX pair shape sends TWO Authorization lines
 *      (the rig detects the old bug, so the fix assertions are not vacuous);
 *   2. clean repo — the harness push/fetch path sends EXACTLY ONE
 *      Authorization line (this is the git_push / open_pull_request /
 *      session-history / mirror-fetch surface from the ticket);
 *   3. stored repo-local URL-scoped Authorization (the swapped-container /
 *      re-provision shape the ticket suspected): still exactly ONE line and
 *      the STALE stored value NEVER reaches the wire — the neutralization
 *      empties the scope and reassertAuthExtraHeaderPairs overrides it with
 *      the harness credential;
 *   4. planted unscoped extraHeader is neutralized (one line, ours).
 */
import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-header-6ff83c35-'));
const ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const PLAIN_ENV = { PATH: process.env.PATH, HOME: ROOT, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...ID };

import { harnessGitEnv, harnessGitRemoteAuthPairs, harnessGitRemoteInvocation } from './harness-git';

const SECRET_TOKEN = ['gho', '6ff83c35', 'TestSecret'].join('_');
const EXPECTED_LINE = `Authorization: Basic ${Buffer.from(`x-access-token:${SECRET_TOKEN}`).toString('base64')}`;
const STALE_TOKEN = ['gho', 'STALE', '6ff83c35', 'stored', 'header'].join('_');
const STALE_LINE = `Authorization: Basic ${Buffer.from(`x-access-token:${STALE_TOKEN}`).toString('base64')}`;

interface RawReq {
  requestLine: string;
  authLines: string[];
  otherHeaderLines: string[];
}

/**
 * Raw-TCP capture server: records the VERBATIM header block of every HTTP
 * request (Node's http parser collapses duplicate Authorization headers —
 * only the raw socket shows what GitHub actually receives).
 */
async function startRawCaptureServer(): Promise<{ srv: net.Server; origin: string; reqs: RawReq[] }> {
  const reqs: RawReq[] = [];
  const srv = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const headerBlock = buf.slice(0, idx);
      const lines = headerBlock.split('\r\n');
      reqs.push({
        requestLine: lines[0],
        authLines: lines.slice(1).filter((l) => /^authorization:/i.test(l)),
        otherHeaderLines: lines.slice(1).filter((l) => !/^authorization:/i.test(l)),
      });
      buf = '';
      sock.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      sock.end();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as net.AddressInfo;
  return { srv, origin: `http://127.0.0.1:${addr.port}/`, reqs };
}

function initRepo(name: string): string {
  const wt = path.join(ROOT, name);
  execFileSync('git', ['init', '-q', '-b', 'main', wt], { env: PLAIN_ENV });
  fs.writeFileSync(path.join(wt, 'a.txt'), 'one\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: wt, env: PLAIN_ENV });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: wt, env: PLAIN_ENV });
  return wt;
}

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('6ff83c35: exactly one Authorization header on harness git remote ops (raw socket)', () => {
  it('DETECTOR REPLAY: the pre-fix pair shape (origin + exact-URL scopes) sends TWO Authorization lines — the capture rig catches the defect', async () => {
    const { srv, origin, reqs } = await startRawCaptureServer();
    try {
      const wt = initRepo('defect-replay');
      const targetUrl = `${origin}o/r.git`;
      // The PRE-FIX postNeutralizeConfig (commit 4d346b10f1): the same header
      // under BOTH the origin scope and the exact-URL scope.
      const b64 = Buffer.from(`x-access-token:${SECRET_TOKEN}`).toString('base64');
      const header = `Authorization: Basic ${b64}`;
      const env = harnessGitEnv({
        cwd: wt, home: wt, noGlobalConfig: true,
        postNeutralizeConfig: [
          ['http.extraHeader', ''],
          [`http.${origin}.extraHeader`, header],
          [`http.${targetUrl}.extraHeader`, header],
        ],
      });
      await execFileAsync('git', ['ls-remote', targetUrl], { cwd: wt, env }).catch(() => {});
      expect(reqs.length).toBeGreaterThan(0);
      for (const r of reqs) expect(r.authLines).toHaveLength(2); // the defect, pinned
      expect(reqs[0].authLines.every((l) => l === EXPECTED_LINE)).toBe(true);
    } finally {
      srv.close();
    }
  });

  it('FIX, clean repo: harnessGitRemoteInvocation sends EXACTLY ONE Authorization line on fetch and push', async () => {
    const { srv, origin, reqs } = await startRawCaptureServer();
    try {
      const wt = initRepo('clean-repo');
      const targetUrl = `${origin}o/r.git`;
      const remote = harnessGitRemoteInvocation(targetUrl, SECRET_TOKEN, {
        cwd: wt, home: wt, noGlobalConfig: true,
      });
      expect(remote.url).toBe(targetUrl);
      await execFileAsync('git', ['fetch', remote.url, 'main'], { cwd: wt, env: remote.env }).catch(() => {});
      await execFileAsync('git', ['push', remote.url, 'HEAD:refs/heads/main'], { cwd: wt, env: remote.env }).catch(() => {});
      expect(reqs.length).toBeGreaterThanOrEqual(2);
      expect(reqs[0].requestLine).toContain('service=git-upload-pack');
      for (const r of reqs) {
        expect(r.authLines).toHaveLength(1);
        expect(r.authLines[0]).toBe(EXPECTED_LINE);
      }
    } finally {
      srv.close();
    }
  });

  it('FIX, stored repo-local URL-scoped Authorization (swapped-container shape): ONE line, the STALE stored value NEVER reaches the wire', async () => {
    const { srv, origin, reqs } = await startRawCaptureServer();
    try {
      const wt = initRepo('stored-header');
      const targetUrl = `${origin}o/r.git`;
      // A stored (stale) credential header in the repo's own config — the
      // "previously-stored Authorization header" the ticket suspected rides
      // here; the harness must not double it with its own.
      fs.appendFileSync(path.join(wt, '.git', 'config'), [
        `[http "${targetUrl}"]`,
        `\textraHeader = ${STALE_LINE}`,
        '',
      ].join('\n'));
      const remote = harnessGitRemoteInvocation(targetUrl, SECRET_TOKEN, {
        cwd: wt, home: wt, noGlobalConfig: true,
      });
      await execFileAsync('git', ['ls-remote', remote.url], { cwd: wt, env: remote.env }).catch(() => {});
      expect(reqs.length).toBeGreaterThan(0);
      for (const r of reqs) {
        expect(r.authLines).toHaveLength(1);
        expect(r.authLines[0]).toBe(EXPECTED_LINE);
      }
      const wire = reqs.map((r) => r.authLines.join('\n')).join('\n');
      expect(wire).not.toContain(Buffer.from(STALE_TOKEN).toString('base64'));
      expect(wire).not.toContain('STALE');
    } finally {
      srv.close();
    }
  });

  it('FIX, planted unscoped extraHeader: neutralized — ONE Authorization line, no planted header on the wire', async () => {
    const { srv, origin, reqs } = await startRawCaptureServer();
    try {
      const wt = initRepo('unscoped-plant');
      const targetUrl = `${origin}o/r.git`;
      fs.appendFileSync(path.join(wt, '.git', 'config'), [
        '[http]',
        '\textraHeader = X-Evil: 6ff83c35-global',
        '',
      ].join('\n'));
      const remote = harnessGitRemoteInvocation(targetUrl, SECRET_TOKEN, {
        cwd: wt, home: wt, noGlobalConfig: true,
      });
      await execFileAsync('git', ['ls-remote', remote.url], { cwd: wt, env: remote.env }).catch(() => {});
      expect(reqs.length).toBeGreaterThan(0);
      for (const r of reqs) {
        expect(r.authLines).toHaveLength(1);
        expect(r.authLines[0]).toBe(EXPECTED_LINE);
        expect(r.otherHeaderLines.some((l) => /x-evil/i.test(l))).toBe(false);
      }
    } finally {
      srv.close();
    }
  });

  it('PAIR SHAPE: harnessGitRemoteAuthPairs contributes exactly ONE Authorization-bearing extraHeader pair (origin-scoped, no exact-URL duplicate)', () => {
    const url = 'https://github.com/example-org/sample-repo.git';
    const { cleanUrl, pairs } = harnessGitRemoteAuthPairs(url, SECRET_TOKEN);
    expect(cleanUrl).toBe(url);
    const authPairs = pairs.filter(([k, v]) => /extraHeader$/i.test(k) && v.toLowerCase().startsWith('authorization:'));
    expect(authPairs).toHaveLength(1);
    expect(authPairs[0][0]).toBe('http.https://github.com/.extraHeader');
    expect(authPairs[0][1]).toBe(EXPECTED_LINE);
  });

  it('TOKEN-FREE URL: no token pair when no origin / no token — never an Authorization header at all', () => {
    const { pairs } = harnessGitRemoteAuthPairs('https://github.com/o/r.git', null);
    expect(pairs.some(([k, v]) => /extraHeader$/i.test(k) && v.toLowerCase().startsWith('authorization:'))).toBe(false);
    const local = harnessGitRemoteAuthPairs('/some/local/path', SECRET_TOKEN);
    expect(local.pairs.some(([k, v]) => /extraHeader$/i.test(k) && v.toLowerCase().startsWith('authorization:'))).toBe(false);
  });
});
