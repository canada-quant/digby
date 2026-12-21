'use client';
/**
 * HtmlCanvasPreview — the HTML canvas's live preview frame (ticket 6d26bb48).
 *
 * The frame's OWN document is a CONSTANT shell (lib/canvas-iframe-preview.ts):
 * mounting it once means React never changes `srcdoc`, so the frame the reader
 * sees never navigates while the canvas content updates. Content reaches it by
 * postMessage and repaints a NESTED frame inside the shell.
 *
 * WHY A NESTED FRAME (and not `document.write` in the shell). Writing into the
 * shell's own document replaces it, which destroys the shell's own message
 * listener: the preview would work once and then go deaf.
 *
 * DELIVERY CONTRACT (the two things review found the first cut got wrong):
 *
 * 1. NEVER post before the shell is READY. The shell registers its message
 *    listener only when its document parses and executes, which is asynchronous
 *    relative to this component's settle timer — and a dropped postMessage is
 *    silently lost. The parent therefore waits for the outer frame's `load`
 *    event (which fires only after the shell document, including its inline
 *    script, has finished loading) before posting anything. Work that settles
 *    earlier stays queued and is flushed on readiness — the normal path is
 *    exactly ONE post per open (a canvas arrives whole; see the audit in
 *    lib/canvas-iframe-preview.ts), so a fire-once drop would leave a blank
 *    preview for the life of the view.
 *
 * 2. ARM THE TIMER ON OWED WORK, NOT ON WHETHER A PUSH CHANGED ANYTHING. When
 *    the content oscillates A→B→A→B, the revert-to-A push changes nothing (A is
 *    already on screen) while B sits queued, and the effect's own cleanup has
 *    just disarmed B's timer — arming on `push()`'s return value strands the
 *    queue with no timer, forever. `hasWork()` is derived from state, so it
 *    stays true however many no-op pushes intervene, and the newest content is
 *    always what lands.
 *
 * SANDBOX — DO NOT WEAKEN. `sandbox="allow-scripts"`, never `allow-same-origin`:
 * `srcDoc` inherits the digby.ai origin, so scripts + same-origin would let AI-
 * or collaborator-authored canvas HTML read `window.parent.localStorage` (the
 * JWT). Scripts still run, just with no access to our origin.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CANVAS_PREVIEW_MESSAGE_TYPE,
  CANVAS_PREVIEW_SETTLE_MS,
  CANVAS_PREVIEW_SHELL_HTML,
  CanvasPreviewCoalescer,
  MCP_APP_REPLY_MESSAGE_TYPE,
  MCP_APP_REQUEST_MESSAGE_TYPE,
  type CanvasPreviewMessage,
} from '@/lib/canvas-iframe-preview';
import { resolveCanvasImages } from '@/lib/canvas-image-resolve';

export function HtmlCanvasPreview({
  html,
  onMcpAppMessage,
}: {
  html: string;
  onMcpAppMessage?: (message: { method: string; params?: Record<string, unknown> }) => void;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const coalescerRef = useRef<CanvasPreviewCoalescer | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Set by the shell frame's `load` event — before it, posts are dropped by
   *  the browser, not by us, so we do not post at all. */
  const readyRef = useRef(false);
  if (coalescerRef.current === null) coalescerRef.current = new CanvasPreviewCoalescer();

  // Ticket 404ca7e8: the sandboxed frame has an OPAQUE origin — it cannot
  // fetch /api byte routes (no cm_access cookie crosses an opaque origin, and
  // SameSite=lax would block it anyway), so an app-file <img> in canvas HTML
  // rendered as a broken "?". Resolve such images to authed data URIs in the
  // PARENT (Bearer fetch, the same path the chat transcript uses) and hand
  // the frame self-contained HTML. The resolved string is what gets posted;
  // a failed resolution keeps the original HTML (never a new failure mode).
  // FIRST render shows the raw HTML (no async gap), then the resolved version
  // lands as soon as the fetches do; LATER html changes optimistically show
  // the new raw content immediately (the data URIs are cached, so the
  // resolved repaint follows fast).
  const [resolvedHtml, setResolvedHtml] = useState(html);
  useEffect(() => {
    let cancelled = false;
    setResolvedHtml(html);
    resolveCanvasImages(html)
      .then((r) => { if (!cancelled) setResolvedHtml(r.html); })
      .catch(() => { /* keep the raw HTML — the heal never breaks rendering */ });
    return () => { cancelled = true; };
  }, [html]);

  const flush = useCallback(() => {
    timerRef.current = null;
    // Before the shell's listener exists a postMessage is silently dropped —
    // hold the work instead; `onShellLoad` flushes the moment it is safe.
    if (!readyRef.current) return;
    const next = coalescerRef.current?.take() ?? null;
    if (next === null) return;
    frameRef.current?.contentWindow?.postMessage(
      { type: CANVAS_PREVIEW_MESSAGE_TYPE, html: next } satisfies CanvasPreviewMessage,
      // Sandboxed frames have an OPAQUE origin; '*' is the only workable target
      // and is safe because the payload is the canvas's own HTML, which the
      // nested frame is already allowed to run.
      '*',
    );
  }, []);

  /** The outer frame finished loading its CONSTANT shell document — the
   *  shell's inline script has registered its listener, so posting is now
   *  safe. Deliver anything that settled while it was parsing. */
  const onShellLoad = useCallback(() => {
    readyRef.current = true;
    flush();
  }, [flush]);

  // Queue every content change; (re)arm the settle timer whenever work is
  // owed — NOT merely when this push changed something (see the contract note
  // above: a no-op push can leave work queued after a cleanup disarmed it).
  // 404ca7e8: the posted string is the RESOLVED html (app-file images already
  // authed data URIs) — the coalescer never sees the raw /api URLs.
  useEffect(() => {
    coalescerRef.current!.push(resolvedHtml);
    if (coalescerRef.current!.hasWork()) {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(flush, CANVAS_PREVIEW_SETTLE_MS);
    }
    return () => {
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    };
  }, [resolvedHtml, flush]);

  // Closing/hiding the preview drops queued work — a repaint into an unmounted
  // frame is pure waste and would make the next open flash the old content.
  useEffect(() => () => { coalescerRef.current?.reset(); }, []);

  // Safe MCP Apps (`ui://`) JSON-RPC postMessage host bridge — keeps the iframe
  // strictly sandbox="allow-scripts" (opaque origin, zero JWT access) while
  // answering ui/initialize and safe https:// ui/open-link calls.
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!frameRef.current?.contentWindow || ev.source !== frameRef.current.contentWindow) return;
      const envelope = ev.data;
      if (!envelope || envelope.type !== MCP_APP_REQUEST_MESSAGE_TYPE) return;
      const rpc = envelope.message;
      if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') return;
      const reply = (payload: Record<string, unknown>) => {
        frameRef.current?.contentWindow?.postMessage(
          { type: MCP_APP_REPLY_MESSAGE_TYPE, message: payload },
          '*',
        );
      };
      if (rpc.method === 'ui/initialize' && rpc.id !== undefined) {
        reply({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'Digby', version: '1.0.0' },
            hostCapabilities: { openLinks: {} },
          },
        });
        return;
      }
      if (rpc.method === 'ui/open-link') {
        const rawUrl = typeof rpc.params?.url === 'string' ? rpc.params.url.trim() : '';
        if (/^https?:\/\//i.test(rawUrl)) {
          window.open(rawUrl, '_blank', 'noopener,noreferrer');
          if (rpc.id !== undefined) reply({ jsonrpc: '2.0', id: rpc.id, result: {} });
        } else if (rpc.id !== undefined) {
          reply({ jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'Only http(s) URLs are allowed' } });
        }
        return;
      }
      onMcpAppMessage?.({ method: rpc.method, params: rpc.params && typeof rpc.params === 'object' ? rpc.params : undefined });
      if (rpc.id !== undefined) {
        reply({ jsonrpc: '2.0', id: rpc.id, result: {} });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onMcpAppMessage]);

  return (
    <iframe
      ref={frameRef}
      /* CONSTANT — never interpolate canvas content into this attribute. */
      srcDoc={CANVAS_PREVIEW_SHELL_HTML}
      className="w-full h-full border-0 bg-white"
      /* NEVER add allow-same-origin here: srcDoc inherits the digby.ai
         origin, so allow-scripts + allow-same-origin would let AI/collab-
         authored canvas HTML read window.parent.localStorage (the JWT).
         Scripts still run, just with no access to our origin. */
      sandbox="allow-scripts"
      title="HTML Preview"
      onLoad={onShellLoad}
    />
  );
}

export default HtmlCanvasPreview;
