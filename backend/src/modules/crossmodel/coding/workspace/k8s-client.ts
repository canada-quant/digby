/**
 * ENG-11 — a minimal Kubernetes API client (no client library).
 *
 * WHY NOT global fetch: Node's fetch cannot take a per-request CA bundle or a
 * client certificate (it would need undici's Agent, which is not a dependency),
 * and a cluster API server almost always presents a private CA. So requests go
 * through node:https with `ca` / `cert` / `key` — the same JSON-over-HTTP calls
 * fetch would make, nothing more.
 *
 * Credentials (from the encrypted target secret, or the pod's own service
 * account): a bearer token and/or a client certificate, plus the cluster CA.
 * Plain http:// is accepted ONLY for a loopback API (a `kubectl proxy` on the
 * Digby host, which authenticates by itself); any other http:// server is
 * refused. TLS verification is never disabled.
 */

import * as fs from 'fs/promises';
import * as http from 'http';
import * as https from 'https';

export interface K8sConnection {
  server: string;
  token?: string;
  ca?: string;
  cert?: string;
  key?: string;
  namespace?: string;
}

export interface KubernetesSecrets {
  token?: string;
  caCert?: string;
  clientCert?: string;
  clientKey?: string;
  /** A kubeconfig in JSON form (`kubectl config view --raw --minify --flatten -o json`). */
  kubeconfig?: string;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Validate an API server URL: https anywhere, http only on loopback. Pure. */
export function validateApiServer(url: unknown): string | null {
  if (typeof url !== 'string' || !url.trim()) return 'the API server URL is required';
  let u: URL;
  try { u = new URL(url); } catch { return 'the API server URL is not a valid URL'; }
  if (u.username || u.password) return 'the API server URL must not carry credentials';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && LOOPBACK.has(u.hostname)) return null;
  return 'the API server must be https:// (plain http:// only for a loopback kubectl proxy)';
}

/** Resolve a JSON kubeconfig's current context into a connection. Throws with a readable reason. Pure. */
export function connectionFromKubeconfig(raw: string): K8sConnection {
  const text = String(raw || '').trim();
  if (!text.startsWith('{')) {
    throw new Error('paste the kubeconfig in JSON form: kubectl config view --raw --minify --flatten -o json');
  }
  let cfg: any;
  try { cfg = JSON.parse(text); } catch { throw new Error('the kubeconfig is not valid JSON'); }
  const ctxName = cfg['current-context'] || cfg.contexts?.[0]?.name;
  const ctx = (cfg.contexts || []).find((c: any) => c?.name === ctxName)?.context;
  if (!ctx) throw new Error('the kubeconfig has no current context');
  const cluster = (cfg.clusters || []).find((c: any) => c?.name === ctx.cluster)?.cluster;
  const user = (cfg.users || []).find((u: any) => u?.name === ctx.user)?.user ?? {};
  if (!cluster?.server) throw new Error('the kubeconfig context has no cluster server');
  if (cluster['insecure-skip-tls-verify']) throw new Error('kubeconfigs with insecure-skip-tls-verify are refused');
  if (user.exec || user['auth-provider']) throw new Error('kubeconfig exec / auth-provider credentials are not supported — use a service-account token or a client certificate');
  const b64 = (v: unknown) => (typeof v === 'string' && v ? Buffer.from(v, 'base64').toString('utf8') : undefined);
  return {
    server: String(cluster.server),
    ca: b64(cluster['certificate-authority-data']),
    token: typeof user.token === 'string' ? user.token : undefined,
    cert: b64(user['client-certificate-data']),
    key: b64(user['client-key-data']),
    namespace: typeof ctx.namespace === 'string' ? ctx.namespace : undefined,
  };
}

export const IN_CLUSTER_SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

/** The pod's own service account (Digby running inside the cluster). */
export async function inClusterConnection(env: NodeJS.ProcessEnv = process.env, saDir = IN_CLUSTER_SA_DIR): Promise<K8sConnection> {
  const host = env.KUBERNETES_SERVICE_HOST;
  const port = env.KUBERNETES_SERVICE_PORT || '443';
  if (!host) throw new Error('not running inside a Kubernetes cluster (KUBERNETES_SERVICE_HOST is unset)');
  const [token, ca, ns] = await Promise.all([
    fs.readFile(`${saDir}/token`, 'utf8'),
    fs.readFile(`${saDir}/ca.crt`, 'utf8'),
    fs.readFile(`${saDir}/namespace`, 'utf8').catch(() => ''),
  ]);
  const h = host.includes(':') ? `[${host}]` : host;
  return { server: `https://${h}:${port}`, token: token.trim(), ca, namespace: ns.trim() || undefined };
}

export interface K8sResponse { status: number; json: any; text: string }

export interface K8sRequester { (method: string, path: string, body?: unknown): Promise<K8sResponse> }

/** A JSON requester bound to one connection. Never logs a credential. */
export function k8sRequester(conn: K8sConnection, opts: { timeoutMs?: number } = {}): K8sRequester {
  const bad = validateApiServer(conn.server);
  if (bad) throw new Error(bad);
  const base = new URL(conn.server);
  return (method, p, body) => new Promise((resolve, reject) => {
    const u = new URL(p, base);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const isHttps = u.protocol === 'https:';
    const reqOpts: https.RequestOptions = {
      method, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (isHttps ? 443 : 80), path: `${u.pathname}${u.search}`,
      headers: {
        Accept: 'application/json',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
        ...(conn.token ? { Authorization: `Bearer ${conn.token}` } : {}),
      },
      timeout: opts.timeoutMs ?? 30_000,
      agent: false, // per-connection TLS material; nothing lingers in a keep-alive pool
      ...(isHttps ? { ca: conn.ca || undefined, cert: conn.cert || undefined, key: conn.key || undefined, rejectUnauthorized: true } : {}),
    };
    const req = (isHttps ? https : http).request(reqOpts, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode ?? 0, json, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('the Kubernetes API did not answer in time')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** A short, credential-free reason from a failed API response. */
export function k8sErrorText(r: K8sResponse): string {
  const msg = r.json?.message || r.text?.slice(0, 200) || '';
  return `HTTP ${r.status}${msg ? `: ${String(msg).slice(0, 240)}` : ''}`;
}
