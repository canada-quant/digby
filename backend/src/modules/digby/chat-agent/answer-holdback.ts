/**
 * ANSWER HOLDBACK — shared fast-reply holdback & follow-ups marker contract.
 *
 * The SSE adapter (`sse-adapter.ts`) holds answer text back until a segment
 * reaches `ANSWER_HOLDBACK_CHARS` (120 chars), then flushes and streams live;
 * before that, text is delivered earlier only on a tool call or stream end.
 */
export const ANSWER_HOLDBACK_CHARS = 120;

/**
 * The marker the SSE adapter (`sse-adapter.ts`) cuts answer text at: everything
 * from it on is a follow-ups block, never delivered as an answer chunk.
 */
export const FOLLOWUPS_MARKER_RE = /[\[<]followups/i;

/**
 * Tracks how many answer characters the SSE adapter has made client-visible for
 * the text fed so far.
 */
export class AnswerVisibilityCounter {
  private visible = 0;
  private segment = '';
  private suppressed = false;
  private cutAnswerDelivered = false;

  feed(s: string): void {
    if (this.suppressed) return;
    this.segment += s;
    const idx = this.segment.search(FOLLOWUPS_MARKER_RE);
    if (idx !== -1) {
      this.suppressed = true;
      const cut = this.segment.slice(0, idx).trimEnd();
      this.visible += cut.length;
      if (cut) this.cutAnswerDelivered = true;
      this.segment = '';
      return;
    }
    if (this.segment.length >= ANSWER_HOLDBACK_CHARS) {
      this.visible += this.segment.length;
      this.segment = '';
    }
  }

  /** True once the client has been shown at least ANSWER_HOLDBACK_CHARS, or the
   * whole (short) answer through a follow-ups cut. */
  get isContentVisible(): boolean {
    return this.visible >= ANSWER_HOLDBACK_CHARS || this.cutAnswerDelivered;
  }
}
