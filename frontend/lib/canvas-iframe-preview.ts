/**
 * Ticket 6d26bb48 — the HTML canvas preview must not reload its document on
 * every content change.
 *
 * THE DEFECT. `CanvasPanel`'s HTML preview used to be
 *   <iframe srcDoc={canvas.content} sandbox="allow-scripts" title="HTML Preview" />
 * A `srcDoc` VALUE IS A NAVIGATION: every time React hands the frame a new
 * `srcdoc` string the engine tears the browsing context down and loads a fresh
 * document. Measured on Chromium 140 (docs/evidence/6d26bb48): 30 content
 * updates → 29 iframe load events. So each content change flashes the preview
 * white, re-runs its scripts from scratch and loses its scroll position.
 *
 * SCOPE — HONEST. This is a LATENT defect, not a reproduced cause of the
 * owner's report. An audit of the ordinary streaming path found that it does
 * NOT rewrite an open canvas's content per chunk:
 *   - `persistAndEmitCanvases` has exactly ONE call site
 *     (chat-agent/chat-agent.service.ts:7450), AFTER the answer is final, so a
 *     canvas arrives whole rather than chunk by chunk;
 *   - the page's `onCanvas` APPENDS a new canvas (page.tsx:4667) and never
 *     rewrites an existing one;
 *   - `handleCanvasUpdate` (page.tsx:3325) persists an already-complete edit.
 * The reload is real on any surface that DOES change content repeatedly while
 * the panel is open — an AI refine into an open canvas, a collaborative edit,
 * the code view's save-then-preview cycle — and it is a genuine per-chunk
 * navigation whenever such a surface streams. It has NOT been shown to be the
 * mechanism behind the owner's report, and this file does not claim it is.
 *
 * THE FIX. The frame's OWN document is a CONSTANT: one static shell, mounted
 * once per open canvas, so React never changes `srcdoc` and the frame never
 * navigates. Content is delivered into the shell over `postMessage` and the
 * shell repaints a NESTED frame inside itself. The outer frame — the one the
 * reader sees — keeps exactly one document for the lifetime of the open file.
 *
 * WHY A NESTED FRAME (and not `document.write` in the shell). Writing into the
 * shell's own document replaces it, which destroys the shell's own message
 * listener: the preview would work once and then go deaf. A nested frame keeps
 * the shell's script alive across every update.
 *
 * SANDBOX INVARIANT — DO NOT WEAKEN. The shell ships `sandbox="allow-scripts"`
 * and NEVER `allow-same-origin`: `srcDoc` inherits the digby.ai origin, so
 * scripts + same-origin would let AI- or collaborator-authored canvas HTML
 * read `window.parent.localStorage` (the JWT). A nested frame inherits the
 * outer sandbox flags, so the canvas's own scripts keep running with no access
 * to our origin. `canvas-preview.6d26bb48.test.ts` pins this.
 *
 * CADENCE. Chunks arrive far faster than a human can read, so the parent
 * coalesces: an update is delivered only after the content has been QUIET for
 * `CANVAS_PREVIEW_SETTLE_MS`. Measured on Chromium 140 (docs/evidence/
 * 6d26bb48/artifacts/canvas-preview-chromium.json), 30 chunks at 25 ms spacing
 * produced 4 nested repaints with the production cadence — roughly one per
 * settle window, not one per chunk, and never the outer document. The final,
 * complete content is always the one shown. The shell additionally drops
 * payloads identical to the last one it applied.
 */

/** `postMessage` discriminator for "here is the canvas HTML to repaint". */
export const CANVAS_PREVIEW_MESSAGE_TYPE = 'digby-canvas-preview';
/** `postMessage` bridge discriminators for sandboxed MCP Apps (`ui://`) JSON-RPC messages. */
export const MCP_APP_REQUEST_MESSAGE_TYPE = 'digby-mcp-app-request';
export const MCP_APP_REPLY_MESSAGE_TYPE = 'digby-mcp-app-reply';

/**
 * Quiet period (ms) after the last content change before the preview repaints.
 * Long enough to collapse a streaming burst into ONE repaint, short enough that
 * a settled canvas looks immediate. Also the ceiling on how stale a repaint can
 * be after the content stops changing.
 */
export const CANVAS_PREVIEW_SETTLE_MS = 180;

/** Payload the parent posts into the shell. */
export interface CanvasPreviewMessage {
  type: typeof CANVAS_PREVIEW_MESSAGE_TYPE;
  /** Full canvas HTML for the nested frame. */
  html: string;
}

/**
 * Should the shell repaint for `next` given what it already applied? The shell
 * runs this same rule (it is written into the shell source), and the parent
 * mirrors it so a no-op repaint never crosses the frame boundary at all.
 */
export function shouldRepaint(applied: string | null, next: string): boolean {
  return applied !== next;
}

/**
 * Collapses a burst of content updates into ONE repaint payload.
 *
 * The parent feeds every render here; the timer is what decides when the
 * content has SETTLED. `push` returns true when a repaint is now due (the
 * caller owns the timer, so this stays pure and testable). A payload identical
 * to the last DELIVERED one is never re-delivered — a re-render that changes
 * nothing while streaming (a parent state bump, a sibling section opening)
 * must not touch the frame.
 */
export class CanvasPreviewCoalescer {
  private lastDelivered: string | null = null;
  private pending: string | null = null;

  /** Queue `html`. Returns true when THIS push changed the queued payload. */
  push(html: string): boolean {
    if (html === this.pending) return false;
    if (html === this.lastDelivered) {
      // The content is back to what the frame ALREADY shows — nothing is owed.
      // Clearing (not keeping the stale pending value) is load-bearing: a
      // revert A→B→A must leave the queue EMPTY, or the next flush would paint
      // B over a frame whose content is A (verified by a regression test).
      this.pending = null;
      return false;
    }
    this.pending = html;
    return true;
  }

  /**
   * Is there undelivered work? True when a payload is queued that differs
   * from what the frame last received.
   *
   * This — not `push()`'s return value — is what the delivery timer must be
   * armed on. A `push()` that changes nothing can still leave work owed: when
   * the content oscillates A→B→A→B, the revert-to-A push returns false (A is
   * what the frame already shows) while B sits queued, and the effect's own
   * cleanup has just disarmed B's timer. Arming on `push()`'s return value
   * strands the queue with no timer, forever (review finding, 6d26bb48).
   */
  hasWork(): boolean {
    return this.pending !== null && shouldRepaint(this.lastDelivered, this.pending);
  }

  /** The payload owed to the frame right now, or null when nothing changed. */
  take(): string | null {
    if (this.pending === null || !shouldRepaint(this.lastDelivered, this.pending)) {
      this.pending = null;
      return null;
    }
    const html = this.pending;
    this.lastDelivered = html;
    this.pending = null;
    return html;
  }

  /** What the frame is believed to be showing (null = nothing applied yet). */
  get delivered(): string | null {
    return this.lastDelivered;
  }

  /** Drop queued work without delivering it (canvas closed, or switching files). */
  reset(): void {
    this.pending = null;
    this.lastDelivered = null;
  }
}

/**
 * The constant shell document. MUST be a compile-time constant: any value that
 * varies per render re-introduces the per-chunk navigation this fixes.
 *
 * Contract with the parent (see CanvasPanel):
 *   - accepts only messages whose `source` is `window.parent`
 *   - ignores a payload identical to the one already applied
 *   - repaints by setting `srcdoc` on a nested `sandbox="allow-scripts"` frame
 */
export const CANVAS_PREVIEW_SHELL_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;height:100%;background:#fff}
#digby-canvas-preview-host{display:block;width:100%;height:100%;border:0}
</style></head><body>
<iframe id="digby-canvas-preview-host" sandbox="allow-scripts" title="HTML Preview"></iframe>
<script>
(function () {
  var host = document.getElementById('digby-canvas-preview-host');
  var applied = null;
  window.addEventListener('message', function (ev) {
    var data = ev.data;
    if (!data || typeof data !== 'object') return;
    // Relay MCP Apps (ui://) JSON-RPC requests from the nested sandboxed app up to the host.
    if (ev.source === host.contentWindow) {
      if (data.jsonrpc === '2.0' && typeof data.method === 'string' && data.method.indexOf('ui/') === 0) {
        window.parent.postMessage({ type: ${JSON.stringify(MCP_APP_REQUEST_MESSAGE_TYPE)}, message: data }, '*');
      }
      return;
    }
    // Only the embedding window may drive this preview or answer MCP App requests.
    if (ev.source !== window.parent) return;
    if (data.type === ${JSON.stringify(MCP_APP_REPLY_MESSAGE_TYPE)} && host.contentWindow) {
      host.contentWindow.postMessage(data.message, '*');
      return;
    }
    if (data.type !== ${JSON.stringify(CANVAS_PREVIEW_MESSAGE_TYPE)}) return;
    var html = typeof data.html === 'string' ? data.html : '';
    // A repaint with unchanged content is pure cost — skip it.
    if (html === applied) return;
    applied = html;
    host.setAttribute('srcdoc', html === '' ? '<!DOCTYPE html><html><body></body></html>' : html);
  });
})();
</script>
</body></html>`;
