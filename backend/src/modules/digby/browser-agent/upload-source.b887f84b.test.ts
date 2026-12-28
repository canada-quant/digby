/**
 * Ticket b887f84b — the browser sub-agent's `upload` action: source resolution
 * (owner-scoped ids, public https only, size cap) and the caller-facing
 * "step N of M" cap banner. Keyless unit tests — no DB, no browser.
 */
import { BROWSER_TASK_UNATTENDED_MAX_STEPS, resolveBrowserTaskBudget } from './browser-budget';
import { SafeFetchRefusedError, SAFE_FETCH_TOO_LARGE_CODE, type SafeFetchResult, type safeFetchBuffer } from '../safe-fetch';
import {
  BROWSER_UPLOAD_MAX_BYTES,
  BROWSER_UPLOAD_FETCH_TIMEOUT_MS,
  resolveUploadSource,
  safeUploadName,
  type UploadResolverDeps,
  type UploadRow,
} from './upload-source';

// A stand-in for the shared guard: records the bound it was called with.
const stubFetch = (run: (url: string, opts: { timeoutMs: number; maxBytes: number }) => Promise<SafeFetchResult>) => {
  const calls: Array<{ url: string; timeoutMs: number; maxBytes: number }> = [];
  const deps: UploadResolverDeps = { fetchBuffer: (async (url: string, opts: { timeoutMs: number; maxBytes: number }) => { calls.push({ url, ...opts }); return run(url, opts); }) as unknown as typeof safeFetchBuffer };
  return { calls, deps };
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const rowOf = (over: Partial<UploadRow> = {}): UploadRow => ({ filename: 'photo.png', mimeType: 'image/png', data: PNG, ...over });

describe('b887f84b upload-source resolver', () => {
  it('resolves a GeneratedFile id for its owner and never carries the id back as bytes', async () => {
    const seen: Array<[string, string]> = [];
    const r = await resolveUploadSource({ fileId: 'f-123' }, 'u1', {
      findGeneratedFile: async (id, uid) => { seen.push([id, uid]); return rowOf(); },
    });
    expect(seen).toEqual([['f-123', 'u1']]);
    expect(r).toMatchObject({ ok: true, name: 'photo.png', mimeType: 'image/png', dataBase64: PNG.toString('base64') });
  });

  it('a file of ANOTHER user (lookup returns null) is not found — never served', async () => {
    const r = await resolveUploadSource({ fileId: 'f-123' }, 'u2', { findGeneratedFile: async () => null });
    expect(r).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('an id source with no signed-in user is refused', async () => {
    const r = await resolveUploadSource({ chatFileId: 'c-1' }, null, { findChatFile: async () => rowOf() });
    expect(r).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('requires exactly one source', async () => {
    for (const r of [await resolveUploadSource({}, 'u1'), await resolveUploadSource({ fileId: 'a', url: 'https://x.example/a.png' }, 'u1')]) {
      expect(r).toMatchObject({ ok: false, code: 'invalid_request' });
    }
  });

  it('decodes base64 (GeneratedFile) and bytea (ChatFile) rows alike and caps size', async () => {
    const fromB64 = await resolveUploadSource({ fileId: 'a' }, 'u1', { findGeneratedFile: async () => rowOf({ data: PNG.toString('base64') }) });
    expect(fromB64).toMatchObject({ ok: true, dataBase64: PNG.toString('base64') });
    const tooBig = await resolveUploadSource({ chatFileId: 'a' }, 'u1', {
      findChatFile: async () => rowOf({ data: Buffer.alloc(BROWSER_UPLOAD_MAX_BYTES + 1) }),
    });
    expect(tooBig).toMatchObject({ ok: false, code: 'too_large' });
  });

  it('url source: public https only, bytes fetched with the response content-type', async () => {
    const { calls, deps } = stubFetch(async () => ({ buffer: PNG, contentType: 'image/webp; charset=binary', status: 200, finalUrl: 'https://cdn.example/img.bin' }));
    const r = await resolveUploadSource({ url: 'https://cdn.example/img.bin', fileName: 'pic.webp' }, 'u1', deps);
    expect(calls).toEqual([{ url: 'https://cdn.example/img.bin', timeoutMs: BROWSER_UPLOAD_FETCH_TIMEOUT_MS, maxBytes: BROWSER_UPLOAD_MAX_BYTES + 1 }]);
    expect(r).toMatchObject({ ok: true, name: 'pic.webp', mimeType: 'image/webp' });
  });

  it('url source without fileName: name and MIME come from the FINAL url and content-type', async () => {
    const { deps } = stubFetch(async () => ({ buffer: PNG, contentType: '', status: 200, finalUrl: 'https://cdn.example/redirected/photo.png' }));
    const r = await resolveUploadSource({ url: 'https://cdn.example/a' }, 'u1', deps);
    expect(r).toMatchObject({ ok: true, name: 'photo.png', mimeType: 'image/png' });
  });

  it('the shared guard refusing a non-public target (private IP, DNS answer, redirect hop) is invalid_request', async () => {
    const { deps } = stubFetch(async () => { throw new SafeFetchRefusedError('172.16.0.1 is a private address'); });
    const r = await resolveUploadSource({ url: 'https://172.16.0.1/a.png' }, 'u1', deps);
    expect(r).toMatchObject({ ok: false, code: 'invalid_request' });
  });

  it('a body the guard cuts at the byte cap (no content-length declared) is too_large', async () => {
    const { deps } = stubFetch(async () => { throw Object.assign(new Error('too large'), { code: SAFE_FETCH_TOO_LARGE_CODE }); });
    const r = await resolveUploadSource({ url: 'https://cdn.example/big.bin' }, 'u1', deps);
    expect(r).toMatchObject({ ok: false, code: 'too_large' });
    const { deps: d2 } = stubFetch(async () => ({ buffer: Buffer.alloc(BROWSER_UPLOAD_MAX_BYTES + 1), contentType: '', status: 200, finalUrl: '' }));
    expect(await resolveUploadSource({ url: 'https://cdn.example/big.bin' }, 'u1', d2)).toMatchObject({ ok: false, code: 'too_large' });
  });

  it.each([
    'http://cdn.example/a.png', 'file:///etc/passwd', 'https://127.0.0.1/a.png', 'https://10.0.0.5/a.png',
    'https://localhost/a.png', 'https://[::1]/a.png', 'https://box.internal/a.png', 'not a url',
  ])('refuses non-public url source %s without fetching', async (url) => {
    let fetched = 0;
    const { deps } = stubFetch(async () => { fetched++; throw new Error('must not fetch'); });
    const r = await resolveUploadSource({ url }, 'u1', deps);
    expect(r).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(fetched).toBe(0);
  });

  it('a failing fetch reports fetch_failed, not a crash', async () => {
    const { deps } = stubFetch(async () => ({ buffer: Buffer.alloc(0), contentType: '', status: 404, finalUrl: '' }));
    const r = await resolveUploadSource({ url: 'https://cdn.example/a.png' }, 'u1', deps);
    expect(r).toMatchObject({ ok: false, code: 'fetch_failed' });
    if (r.ok) throw new Error('expected failure');
    expect(r.error).toContain('404');
  });

  it('safeUploadName strips path traversal and control characters', () => {
    expect(safeUploadName('../../etc/passwd')).toBe('passwd');
    expect(safeUploadName('a\u0000b<c>:d.png')).toBe('a_b_c__d.png');
    expect(safeUploadName(undefined)).toBe('upload.bin');
  });
});

describe('b887f84b unattended step cap', () => {
  it('unattended runs get 8 steps so a 7-8 step web form can reach its last step', () => {
    expect(BROWSER_TASK_UNATTENDED_MAX_STEPS).toBe(8);
    expect(resolveBrowserTaskBudget({ machineTriggered: true }).maxSteps).toBe(8);
    expect(resolveBrowserTaskBudget({ machineTriggered: true, requestedMaxSteps: 50 }).maxSteps).toBe(8);
    expect(resolveBrowserTaskBudget({ machineTriggered: true, requestedMaxSteps: 3 }).maxSteps).toBe(3);
    expect(resolveBrowserTaskBudget({}).maxSteps).toBe(16);
  });
});
