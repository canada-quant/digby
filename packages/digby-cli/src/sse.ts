/**
 * A minimal Server-Sent Events parser (the WHATWG grammar subset the Digby
 * streams use): `id:` / `data:` fields, multi-line data joined with "\n",
 * `:` comment lines (heartbeats) ignored, LF / CRLF / CR line endings, an
 * event dispatched on a blank line. Pure — bytes in, events out.
 */

export interface SseMessage {
  id?: string;
  event?: string;
  data: string;
}

export class SseParser {
  private buf = '';
  private data: string[] = [];
  private id: string | undefined;
  private event: string | undefined;
  /** The last id seen (the reconnect cursor — Last-Event-ID). */
  lastEventId: string | undefined;

  feed(chunk: string): SseMessage[] {
    this.buf += chunk;
    const out: SseMessage[] = [];
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.buf);
      if (!m) break;
      // A lone CR at the very end may be the first half of CRLF — wait for more.
      if (m[0] === '\r' && m.index === this.buf.length - 1) break;
      const line = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      const msg = this.line(line);
      if (msg) out.push(msg);
    }
    return out;
  }

  private line(line: string): SseMessage | null {
    if (line === '') {
      if (!this.data.length) { this.event = undefined; return null; }
      const msg: SseMessage = { data: this.data.join('\n'), ...(this.id !== undefined ? { id: this.id } : {}), ...(this.event ? { event: this.event } : {}) };
      if (this.id !== undefined) this.lastEventId = this.id;
      this.data = [];
      this.event = undefined;
      return msg;
    }
    if (line.startsWith(':')) return null;
    const i = line.indexOf(':');
    const field = i === -1 ? line : line.slice(0, i);
    let value = i === -1 ? '' : line.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
    else if (field === 'id') { if (!value.includes('\0')) this.id = value; }
    else if (field === 'event') this.event = value;
    return null;
  }
}

/** A Digby run event: `data: {"type": …, "data": …, "ts"?: …}`. */
export interface RunEvent {
  type: string;
  data: any;
  id?: string;
  ts?: string;
}

export function toRunEvent(msg: SseMessage): RunEvent | null {
  try {
    const p = JSON.parse(msg.data);
    if (!p || typeof p.type !== 'string') return null;
    return { type: p.type, data: p.data ?? {}, ...(msg.id ? { id: msg.id } : {}), ...(typeof p.ts === 'string' ? { ts: p.ts } : {}) };
  } catch {
    return null;
  }
}
