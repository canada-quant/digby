/**
 * ENG-5 — JSONL helpers (results.jsonl, predictions.jsonl, SWE-bench instance files).
 */

import * as fs from 'fs';
import * as path from 'path';

export interface JsonlLine<T> { line: number; value: T }

/**
 * Parse JSONL text. Blank lines are skipped. A malformed line throws with its
 * line number — except a malformed LAST line when `tolerateTruncatedTail` is
 * set (a run killed mid-append leaves half a line; resume must not die on it).
 */
export function parseJsonl<T = unknown>(text: string, opts: { tolerateTruncatedTail?: boolean; source?: string } = {}): Array<JsonlLine<T>> {
  const out: Array<JsonlLine<T>> = [];
  const lines = String(text ?? '').split('\n');
  let lastNonBlank = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) if (lines[i].trim()) { lastNonBlank = i; break; }
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    try {
      out.push({ line: i + 1, value: JSON.parse(raw) as T });
    } catch (err: any) {
      if (opts.tolerateTruncatedTail && i === lastNonBlank) break;
      throw new Error(`${opts.source ?? 'JSONL'} line ${i + 1}: not valid JSON (${String(err?.message ?? err).slice(0, 120)})`);
    }
  }
  return out;
}

export function readJsonlFile<T = unknown>(file: string, opts: { tolerateTruncatedTail?: boolean } = {}): Array<JsonlLine<T>> {
  if (!fs.existsSync(file)) return [];
  return parseJsonl<T>(fs.readFileSync(file, 'utf8'), { ...opts, source: path.basename(file) });
}

/**
 * An append-only JSONL writer that serializes its writes (concurrent tasks in
 * one process never interleave a line) and makes each line durable before the
 * promise resolves.
 */
export class JsonlAppender {
  private chain: Promise<void> = Promise.resolve();

  constructor(readonly file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // A crash mid-append leaves a partial last line: drop it (it is no record) so our first line starts clean.
    if (fs.existsSync(file)) {
      const buf = fs.readFileSync(file);
      if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) {
        const lastNl = buf.lastIndexOf(0x0a);
        fs.truncateSync(file, lastNl + 1);
      }
    }
  }

  append(value: unknown): Promise<void> {
    const line = `${JSON.stringify(value)}\n`;
    // A failed write rejects ITS caller only; the next line still gets written.
    const p = this.chain.catch(() => undefined).then(() => fs.promises.appendFile(this.file, line, 'utf8'));
    this.chain = p;
    return p;
  }

  flush(): Promise<void> { return this.chain.catch(() => undefined); }
}
