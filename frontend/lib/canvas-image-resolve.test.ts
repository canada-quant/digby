// @vitest-environment jsdom
/**
 * Tests for lib/canvas-image-resolve.ts — the parent-side authed data-URI
 * rewrite that makes app-file images render inside the sandboxed html-canvas
 * preview frame (ticket 404ca7e8).
 *
 * Root cause pinned here: the preview frame is `sandbox="allow-scripts"`
 * srcDoc → OPAQUE origin → an /api byte-route <img> carries no cm_access
 * cookie (SameSite=lax) → 401 → the owner saw broken "?" placeholders for 8
 * generated PNGs. The fix resolves those URLs in the PARENT with the Bearer
 * token and hands the frame data URIs.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  resolveCanvasImages,
  canvasFileTargetFromUrl,
  isDataUriRenderableImage,
  __clearCanvasImageCacheForTests,
} from './canvas-image-resolve';
import { API_PREFIX_PATH } from './api-prefix';

const GEN_ID = '27587f9f-04d4-4970-8cd7-e6704074896f';
const CHAT_ID = 'cf1b2c3d-0000-4000-8000-123456789abc';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const pngDataUri = (bytes: Uint8Array) => {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return `data:image/png;base64,${btoa(binary)}`;
};

/** A fetch stub keyed by URL path → { mime, bytes, status }. */
const fetchStub = (routes: Record<string, { mime?: string; bytes?: Uint8Array; status?: number }>): typeof fetch => {
  return (async (input: any) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    const path = new URL(url).pathname;
    const route = routes[path];
    if (!route) return new Response('nope', { status: 404 });
    if (route.status) return new Response('nope', { status: route.status });
    const bytes = route.bytes ?? PNG_BYTES;
    return new Response(bytes.slice().buffer as ArrayBuffer, { status: 200, headers: { 'Content-Type': route.mime ?? 'image/png' } });
  }) as unknown as typeof fetch;
};

beforeEach(() => {
  __clearCanvasImageCacheForTests();
});

describe('canvasFileTargetFromUrl', () => {
  it('recognizes the generated + chat-file inline routes under BOTH API prefixes (history is never rewritten)', () => {
    for (const prefix of ['/api/digby', '/api/crossmodel']) {
      expect(canvasFileTargetFromUrl(`${prefix}/generated-files/${GEN_ID}/inline`)).toEqual({ kind: 'generated', id: GEN_ID });
      expect(canvasFileTargetFromUrl(`${prefix}/files/${CHAT_ID}/inline`)).toEqual({ kind: 'chat-file', id: CHAT_ID });
    }
  });

  it('recognizes the ABSOLUTE same-origin form and ignores query strings', () => {
    const abs = `${window.location.origin}/api/digby/generated-files/${GEN_ID}/inline?x=1`;
    expect(canvasFileTargetFromUrl(abs)).toEqual({ kind: 'generated', id: GEN_ID });
  });

  it('review F2: a FOREIGN absolute url whose path merely looks like an API route is refused (no confused-deputy fetch)', () => {
    expect(canvasFileTargetFromUrl(`https://evil.example.com/api/digby/files/${CHAT_ID}/inline`)).toBeNull();
    expect(canvasFileTargetFromUrl(`https://evil.example.com/api/digby/generated-files/${GEN_ID}/inline`)).toBeNull();
  });

  it('rejects download routes, other paths, and non-UUID ids', () => {
    expect(canvasFileTargetFromUrl(`/api/digby/generated-files/${GEN_ID}/download`)).toBeNull();
    expect(canvasFileTargetFromUrl('/api/digby/files/not-a-uuid/inline')).toBeNull();
    expect(canvasFileTargetFromUrl('/api/digby/some/other/route')).toBeNull();
    expect(canvasFileTargetFromUrl('https://evil.example.com/api/digby/files/x/inline')).toBeNull();
    expect(canvasFileTargetFromUrl('')).toBeNull();
  });
});

describe('resolveCanvasImages — the ticket-404ca7e8 rewrite', () => {
  it('rewrites BOTH route families anywhere in the document (img, srcset, CSS url) to authed data URIs', async () => {
    const html = `<div>
      <img src="/api/digby/generated-files/${GEN_ID}/inline">
      <img src="/api/crossmodel/files/${CHAT_ID}/inline">
      <style>body { background: url("/api/digby/files/${CHAT_ID}/inline") }</style>
      <img src="https://picsum.example/250.png">
    </div>`;
    const r = await resolveCanvasImages(html, fetchStub({
      [`${API_PREFIX_PATH}/generated-files/${GEN_ID}/inline`]: {},
      [`${API_PREFIX_PATH}/files/${CHAT_ID}/inline`]: {},
    }));
    expect(r.resolved).toBe(3); // three DISTINCT urls (prefix variants differ)
    expect(r.failed).toBe(0);
    expect(r.html).toContain(pngDataUri(PNG_BYTES));
    expect(r.html).not.toContain('/api/digby/generated-files/');
    expect(r.html).not.toContain('/api/crossmodel/files/');
    // foreign URL untouched — it loads normally in the frame
    expect(r.html).toContain('https://picsum.example/250.png');
  });

  it('is the reporter’s exact shape: <img src="/api/digby/files/<GEN_ID>/inline"> (the guessed route) heals too, once the id is a generated one', async () => {
    // The chat surface served this route for a generated id via the backend
    // heal; the canvas side fetches it with Bearer, so it also resolves.
    const html = `<img src="/api/digby/files/${GEN_ID}/inline">`;
    const r = await resolveCanvasImages(html, fetchStub({
      [`${API_PREFIX_PATH}/files/${GEN_ID}/inline`]: {},
    }));
    expect(r.resolved).toBe(1);
    expect(r.html).toContain('data:image/png;base64,');
    expect(r.html).not.toContain(`/api/digby/files/${GEN_ID}/inline`);
  });

  it('a failed fetch (401/404/network) leaves the URL as-is — the heal never breaks rendering', async () => {
    const html = `<img src="/api/digby/generated-files/${GEN_ID}/inline">`;
    const failing = (async () => new Response('denied', { status: 401 })) as unknown as typeof fetch;
    const r = await resolveCanvasImages(html, failing);
    expect(r.resolved).toBe(0);
    expect(r.failed).toBe(1);
    expect(r.html).toBe(html);
  });

  it('non-image and svg blobs are refused (B1 surface: svg never rides a data URI into the frame)', async () => {
    for (const mime of ['application/pdf', 'text/html', 'image/svg+xml']) {
      const html = `<img src="/api/digby/generated-files/${GEN_ID}/inline">`;
      const r = await resolveCanvasImages(html, fetchStub({
        [`${API_PREFIX_PATH}/generated-files/${GEN_ID}/inline`]: { mime },
      }));
      expect(r.resolved).toBe(0);
      expect(r.html).toBe(html);
    }
  });

  it('caches per URL: a second resolve does not refetch', async () => {
    const html = `<img src="/api/digby/generated-files/${GEN_ID}/inline">`;
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(PNG_BYTES.slice().buffer as ArrayBuffer, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }) as unknown as typeof fetch;
    await resolveCanvasImages(html, counting);
    const r2 = await resolveCanvasImages(html, (async () => { throw new Error('must not be called'); }) as unknown as typeof fetch);
    expect(r2.resolved).toBe(1);
    expect(calls).toBe(1);
  });

  it('html with no app-file URLs is returned byte-identical (no fetch at all)', async () => {
    const html = '<p>plain canvas</p>';
    const r = await resolveCanvasImages(html, (async () => { throw new Error('must not be called'); }) as unknown as typeof fetch);
    expect(r).toEqual({ html, resolved: 0, failed: 0 });
  });

  it('isDataUriRenderableImage mirrors the B1 rule (essence-compared, svg excluded)', () => {
    expect(isDataUriRenderableImage('image/png')).toBe(true);
    expect(isDataUriRenderableImage('image/webp; charset=binary')).toBe(true);
    expect(isDataUriRenderableImage('image/svg+xml')).toBe(false);
    expect(isDataUriRenderableImage('image/SVG+XML')).toBe(false);
    expect(isDataUriRenderableImage('application/pdf')).toBe(false);
    expect(isDataUriRenderableImage('')).toBe(false);
  });
});
