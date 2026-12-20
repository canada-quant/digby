/**
 * SUP-7 telephony — the HTTP client the provider adapters use. One seam so a
 * test can replace it (no live provider call runs in any test) and so every
 * request has a timeout and never logs a body or a header.
 */

import type { HttpClient } from './types';

let injected: HttpClient | null = null;
/** Tests only: replace the HTTP layer (null restores axios). */
export function __setTelephonyHttpForTests(client: HttpClient | null): void {
  injected = client;
}

const axiosClient: HttpClient = {
  async request(input) {
    const axios = (await import('axios')).default;
    const res = await axios.request({
      method: input.method,
      url: input.url,
      headers: input.headers,
      data: input.body,
      timeout: 10_000,
      maxRedirects: 0,
      responseType: input.responseType === 'arraybuffer' ? 'arraybuffer' : 'json',
      validateStatus: () => true,
    });
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = String(v);
    return { status: res.status, data: res.data, headers };
  },
};

export function telephonyHttp(): HttpClient {
  return injected ?? axiosClient;
}

/** Form-encode a flat object (repeated keys from arrays). */
export function formEncode(fields: Record<string, string | number | boolean | string[] | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) for (const item of v) sp.append(k, item);
    else sp.append(k, String(v));
  }
  return sp.toString();
}

/** XML text / attribute escape for TwiML. */
export function xmlEscape(s: string): string {
  return String(s ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c] as string));
}
