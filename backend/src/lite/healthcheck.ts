/**
 * Digby Lite container healthcheck (Dockerfile HEALTHCHECK, compose): healthy
 * when, through the public port, the backend reports healthy (database + the
 * in-process store answer) AND the frontend serves a page. Exit 0 / 1.
 * No curl/wget in the image — node is already there.
 */
import http from 'http';

function get(url: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { if (body.length < 4096) body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
  });
}

export async function liteHealthy(base: string, timeoutMs = 4000): Promise<{ ok: boolean; reason: string }> {
  try {
    const api = await get(`${base}/api/health`, timeoutMs);
    if (api.status !== 200) return { ok: false, reason: `backend /api/health answered ${api.status}` };
    const status = (() => { try { return JSON.parse(api.body)?.status; } catch { return undefined; } })();
    if (status !== 'healthy') return { ok: false, reason: `backend reports ${String(status)}` };
    const page = await get(`${base}/login`, timeoutMs);
    if (page.status >= 500 || page.status === 0) return { ok: false, reason: `frontend answered ${page.status}` };
    return { ok: true, reason: 'ok' };
  } catch (err: any) {
    return { ok: false, reason: err?.message ?? String(err) };
  }
}

if (require.main === module) {
  const port = /^\d+$/.test(process.env.LITE_HTTP_PORT ?? '') ? process.env.LITE_HTTP_PORT : '8080';
  void liteHealthy(`http://127.0.0.1:${port}`).then((r) => {
    if (!r.ok) console.error(`unhealthy: ${r.reason}`);
    process.exit(r.ok ? 0 : 1);
  });
}
