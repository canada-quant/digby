/**
 * stream-highlight — the "never paint stale highlight markup" rule.
 *
 * Replay of ticket 335f7c15: while a fenced code block streams, each new chunk
 * changes `code` and starts an async highlight; the pass for the PREVIOUS chunk
 * is still in flight. A component that held only the html painted the previous
 * chunk's markup for that window, then snapped to the new text when the promise
 * resolved — "poor formatting … when it is generating".
 *
 * These cases drive the exact sequence a stream produces. The failure they
 * convict: `highlightFor(staleBlob, newCode)` returning markup instead of null.
 */
import { describe, it, expect } from 'vitest';
import { highlightFor, type HighlightValue } from './stream-highlight';

const blob = (code: string, html: string): HighlightValue => ({ code, html });

describe('335f7c15 — a code fence never paints the previous chunk’s highlight', () => {
  it('paints markup that was produced from THIS exact code', () => {
    expect(highlightFor(blob('const a = 1;', '<pre>HL(const a = 1;)</pre>'), 'const a = 1;'))
      .toBe('<pre>HL(const a = 1;)</pre>');
  });

  it('refuses the previous chunk’s markup while the next highlight is in flight', () => {
    // THE REPLAY: chunk 1 finished highlighting; chunk 2 arrives and its pass
    // has not resolved yet. Holding only `html` would have returned chunk 1's.
    const chunk1 = 'const a = 1;';
    const chunk2 = 'const a = 1;\nconst b = 2;';
    const afterChunk1 = blob(chunk1, '<pre>HL(chunk 1)</pre>');
    expect(highlightFor(afterChunk1, chunk2)).toBeNull();
  });

  it('refuses a PREFIX of the current code (a shorter, older accumulation)', () => {
    // A stream can also SHRINK its rendered text (a half-streamed fence that
    // gets re-parsed), so neither direction may be treated as "close enough".
    expect(highlightFor(blob('const a', '<pre>HL(const a)</pre>'), 'const a = 1;')).toBeNull();
  });

  it('refuses a SUPERSET (a longer, newer accumulation)', () => {
    expect(highlightFor(blob('const a = 1;\nconst b = 2;', '<pre>HL(both)</pre>'), 'const a = 1;')).toBeNull();
  });

  it('refuses DIFFERENT code that happens to be the SAME LENGTH', () => {
    // Teeth (adversarial review F1): without this case a length-comparing
    // implementation (`current.code.length === code.length`) passes every other
    // test in this file — a mutant that still paints stale markup. Value
    // equality is the invariant, so it needs a witness that length cannot fake.
    expect(highlightFor(blob('const a = 1;', '<pre>HL(a)</pre>'), 'const b = 2;')).toBeNull();
    expect(highlightFor(blob('aaaa', '<pre>HL</pre>'), 'bbbb')).toBeNull();
  });

  it('refuses an empty or non-string html rather than rendering a blank block', () => {
    expect(highlightFor(blob('x', ''), 'x')).toBeNull();
    expect(highlightFor(blob('x', undefined as unknown as string), 'x')).toBeNull();
  });

  it('renders the plain <pre> path when nothing has been highlighted yet', () => {
    // The very first paint of a streamed fence: no highlight exists at all.
    expect(highlightFor(null, 'const a = 1;')).toBeNull();
    expect(highlightFor(undefined, 'const a = 1;')).toBeNull();
  });

  it('treats code differing only in trailing whitespace as DIFFERENT', () => {
    // Shiki output is whitespace-significant; an off-by-one-newline blob is the
    // exact "last line blank vs not" glitch a stale highlight produces.
    expect(highlightFor(blob('a\n', '<pre>HL</pre>'), 'a')).toBeNull();
  });
});