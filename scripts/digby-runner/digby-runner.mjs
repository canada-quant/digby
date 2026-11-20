#!/usr/bin/env node
/**
 * digby-runner — the reference implementation of the Digby HTTP runner
 * protocol `digby-runner/1` (ENG-11). Run it on a machine Digby cannot ssh into
 * or schedule pods on (a DGX Spark, a B300 box, a customer server) and add it
 * in Admin → Settings → Workspaces as a "remote" target. Node 18+, no
 * dependencies. Full protocol: docs/WORKSPACES.md.
 *
 *   DIGBY_RUNNER_TOKEN       required, ≥ 32 characters — the bearer token Digby sends
 *   DIGBY_RUNNER_ROOT        where session checkouts live (default /var/lib/digby-runner)
 *   DIGBY_RUNNER_HOST        listen address (default 0.0.0.0)
 *   DIGBY_RUNNER_PORT        listen port (default 8443)
 *   DIGBY_RUNNER_TLS_CERT    PEM certificate path  ┐ required unless the runner listens on
 *   DIGBY_RUNNER_TLS_KEY     PEM private key path  ┘ loopback (behind an ssh tunnel / TLS proxy)
 *   DIGBY_RUNNER_NAME        shown in Digby (default: the hostname)
 *   DIGBY_RUNNER_MAX_BODY_MB largest exec body accepted (default 2048)
 *
 * Security: every request needs the bearer token (compared in constant time);
 * commands run as the runner's own user (run it as a dedicated unprivileged
 * account), in the session's checkout, with a minimal environment (none of the
 * runner's own variables); a whole process group is killed at the timeout or
 * when Digby disconnects. Network-off is enforced with an unprivileged network
 * namespace (`unshare --net --map-root-user`) when the kernel allows it — the
 * runner reports whether it can, and refuses a network-off exec it cannot
 * enforce. It offers no sandbox runtime (the `runtimes` list is empty): extend
 * RUNTIMES below if this host wraps commands in gVisor / Kata.
 */

import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, existsSync, writeFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

export const PROTOCOL = 'digby-runner/1';
export const VERSION = '1.0.0';
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** Sandbox runtimes this host offers: name → argv prefix wrapping `bash -c script`. Empty by default. */
const RUNTIMES = {};

export function loadConfig(env = process.env) {
  const token = String(env.DIGBY_RUNNER_TOKEN || '');
  if (token.length < 32) throw new Error('DIGBY_RUNNER_TOKEN must be set (at least 32 characters)');
  const host = env.DIGBY_RUNNER_HOST || '0.0.0.0';
  const cert = env.DIGBY_RUNNER_TLS_CERT;
  const key = env.DIGBY_RUNNER_TLS_KEY;
  if ((!cert || !key) && !LOOPBACK.has(host)) {
    throw new Error('TLS is required: set DIGBY_RUNNER_TLS_CERT and DIGBY_RUNNER_TLS_KEY, or listen on loopback (DIGBY_RUNNER_HOST=127.0.0.1) behind a tunnel');
  }
  return {
    token,
    root: path.resolve(env.DIGBY_RUNNER_ROOT || '/var/lib/digby-runner'),
    host,
    port: Number(env.DIGBY_RUNNER_PORT || 8443),
    cert, key,
    name: env.DIGBY_RUNNER_NAME || hostname(),
    maxBody: Number(env.DIGBY_RUNNER_MAX_BODY_MB || 2048) * 1024 * 1024,
  };
}

function probeNetworkOff() {
  try { return spawnSync('unshare', ['--net', '--map-root-user', '--', 'true'], { timeout: 5000 }).status === 0; } catch { return false; }
}

function tokenOk(header, token) {
  const m = /^Bearer (.+)$/.exec(String(header || ''));
  if (!m) return false;
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

function wsDir(cfg, id) { return path.join(cfg.root, 'workspaces', id); }
function wsHome(cfg, id) { return path.join(cfg.root, 'homes', id); }

/** Resolve a relative file path inside the checkout without escaping it (no '..', no symlink out). */
function confined(dir, rel) {
  const r = String(rel || '');
  if (!r || r.startsWith('/') || r.split('/').some((s) => s === '..' || s === '') || r.includes('\0')) return null;
  const abs = path.join(dir, r);
  const real = realpathSync(dir);
  let probe = path.dirname(abs);
  while (!existsSync(probe) && probe.startsWith(dir)) probe = path.dirname(probe);
  const realParent = realpathSync(probe);
  if (realParent !== real && !realParent.startsWith(`${real}${path.sep}`)) return null;
  if (existsSync(abs)) {
    const ra = realpathSync(abs);
    if (ra !== real && !ra.startsWith(`${real}${path.sep}`)) return null;
  }
  return abs;
}

const running = new Map(); // workspace id → Set<ChildProcess>

function killGroup(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleExec(cfg, caps, req, res, id, url) {
  const dir = wsDir(cfg, id);
  if (!existsSync(dir)) return json(res, 404, { error: 'unknown workspace — POST /v1/workspaces/:id first' });
  const timeoutMs = Math.min(Math.max(Number(url.searchParams.get('timeoutMs')) || 300_000, 1000), 24 * 3600_000);
  const network = url.searchParams.get('network') === 'off' ? 'off' : 'on';
  const runtime = url.searchParams.get('runtime') || '';
  if (network === 'off' && !caps.networkOff) return json(res, 409, { error: 'this runner cannot enforce network-off (no unprivileged network namespaces)' });
  if (runtime && !RUNTIMES[runtime]) return json(res, 409, { error: `this runner does not offer the sandbox runtime "${runtime}"` });
  let body;
  try { body = await readBody(req, cfg.maxBody); } catch (err) { return json(res, err.status || 400, { error: err.message }); }
  const len = Number(body.subarray(0, 10).toString('ascii'));
  if (!Number.isInteger(len) || len < 0 || 10 + len > body.length) return json(res, 400, { error: 'malformed exec body (10-digit script length, script, stdin bytes)' });
  const script = body.subarray(10, 10 + len).toString('utf8');
  const stdin = body.subarray(10 + len);
  let argv = ['bash', '-c', script];
  if (runtime) argv = [...RUNTIMES[runtime], ...argv];
  if (network === 'off') argv = ['unshare', '--net', '--map-root-user', '--', ...argv];
  mkdirSync(wsHome(cfg, id), { recursive: true });
  const child = spawn(argv[0], argv.slice(1), {
    cwd: dir, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: wsHome(cfg, id), LANG: 'C.UTF-8', DIGBY_RUNNER: '1' },
  });
  if (!running.has(id)) running.set(id, new Set());
  running.get(id).add(child);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  const line = (o) => { if (!res.writableEnded) res.write(`${JSON.stringify(o)}\n`); };
  let timedOut = false; let finished = false;
  const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
  child.stdout.on('data', (b) => line({ t: 'o', d: b.toString('base64') }));
  child.stderr.on('data', (b) => line({ t: 'e', d: b.toString('base64') }));
  child.stdin.on('error', () => { /* the script stopped reading — fine */ });
  child.stdin.end(stdin);
  res.on('close', () => { if (!finished) killGroup(child); });
  child.on('error', (err) => { line({ t: 'e', d: Buffer.from(`[runner] ${err.message}\n`).toString('base64') }); });
  child.on('close', (code) => {
    finished = true;
    clearTimeout(timer);
    running.get(id)?.delete(child);
    line({ t: 'x', code: typeof code === 'number' ? code : null, timedOut });
    res.end();
  });
}

export function createRunner(cfg, opts = {}) {
  const caps = { networkOff: opts.networkOff ?? probeNetworkOff(), runtimes: Object.keys(RUNTIMES), persistentDisk: true, interactive: false };
  mkdirSync(path.join(cfg.root, 'workspaces'), { recursive: true });
  const handler = async (req, res) => {
    try {
      if (!tokenOk(req.headers.authorization, cfg.token)) return json(res, 401, { error: 'unauthorized' });
      const url = new URL(req.url, 'http://runner.local');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/v1/info') {
        return json(res, 200, { protocol: PROTOCOL, name: cfg.name, version: VERSION, capabilities: caps });
      }
      if (parts[0] !== 'v1' || parts[1] !== 'workspaces' || !ID_RE.test(parts[2] || '')) return json(res, 404, { error: 'not found' });
      const id = parts[2];
      const dir = wsDir(cfg, id);
      if (parts.length === 3 && req.method === 'POST') { mkdirSync(dir, { recursive: true }); return json(res, 200, { dir: realpathSync(dir) }); }
      if (parts.length === 3 && req.method === 'DELETE') {
        for (const c of running.get(id) || []) killGroup(c);
        running.delete(id);
        if (url.searchParams.get('purge') === '1') { rmSync(dir, { recursive: true, force: true }); rmSync(wsHome(cfg, id), { recursive: true, force: true }); }
        return json(res, 200, { ok: true });
      }
      if (parts[3] === 'exec' && req.method === 'POST') return await handleExec(cfg, caps, req, res, id, url);
      if (parts[3] === 'files') {
        if (!existsSync(dir)) return json(res, 404, { error: 'unknown workspace' });
        const abs = confined(dir, url.searchParams.get('path'));
        if (!abs) return json(res, 400, { error: 'path must be relative and stay inside the checkout' });
        if (req.method === 'GET') {
          if (!existsSync(abs) || !statSync(abs).isFile()) return json(res, 404, { error: 'no such file' });
          const data = readFileSync(abs);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
          return res.end(data);
        }
        if (req.method === 'PUT') {
          const data = await readBody(req, cfg.maxBody);
          mkdirSync(path.dirname(abs), { recursive: true });
          writeFileSync(abs, data);
          return json(res, 200, { ok: true });
        }
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: String(err && err.message || err).slice(0, 200) });
      else res.end();
    }
  };
  const server = cfg.cert && cfg.key
    ? createHttpsServer({ cert: readFileSync(cfg.cert), key: readFileSync(cfg.key) }, handler)
    : createHttpServer(handler);
  return { server, caps };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const cfg = loadConfig();
  const { server, caps } = createRunner(cfg);
  server.listen(cfg.port, cfg.host, () => {
    const port = server.address().port;
    process.stdout.write(`digby-runner ${VERSION} (${PROTOCOL}) listening on ${cfg.cert ? 'https' : 'http'}://${cfg.host}:${port} · root ${cfg.root} · network-off ${caps.networkOff ? 'enforced' : 'not available'}\n`);
  });
}
