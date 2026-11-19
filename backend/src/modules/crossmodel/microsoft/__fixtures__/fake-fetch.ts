/**
 * A scripted `fetch` for the AGT-3 tests: routes are matched in order by
 * method + URL test; each route answers once (or every time with `sticky`).
 * Every call is recorded (method, url, headers, body) so tests can assert on
 * the exact Graph requests — $select, paging, the missing bearer token on a
 * pre-authenticated download, and so on.
 */

export interface FakeCall { method: string; url: string; headers: Record<string, string>; body: any }
export interface FakeRoute {
  method?: string;
  match: RegExp | ((url: string) => boolean);
  status?: number;
  json?: unknown;
  text?: string;
  bytes?: Buffer;
  headers?: Record<string, string>;
  sticky?: boolean;
  throws?: Error;
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function makeFakeFetch(routes: FakeRoute[]) {
  const calls: FakeCall[] = [];
  const pending = [...routes];
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    let body: any = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* form or text */ } }
    calls.push({ method, url, headers, body });
    const idx = pending.findIndex((r) => (!r.method || r.method === method) && (typeof r.match === 'function' ? r.match(url) : r.match.test(url)));
    if (idx < 0) throw new Error(`fake fetch: no route for ${method} ${url}`);
    const r = pending[idx];
    if (!r.sticky) pending.splice(idx, 1);
    if (r.throws) throw r.throws;
    const status = r.status ?? 200;
    if (r.bytes) return new Response(r.bytes, { status, headers: { 'content-length': String(r.bytes.length), ...(r.headers ?? {}) } });
    if (r.text !== undefined) return new Response(r.text, { status, headers: r.headers ?? {} });
    if (status === 202 || status === 204 || (status >= 300 && status < 400)) return new Response(null, { status, headers: r.headers ?? {} });
    return json(status, r.json ?? {}, r.headers ?? {});
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls, pending };
}
