/**
 * REPLAY of ticket fefa1ca4 — "Sourced/'check it' answers take ~75 s with no visible
 * progress — feels unusably slow".
 *
 * The mishap: a multi-round verification (search → scrape → a SECOND search round) showed
 * the same style of status line every round, so the wait read as a hang. The adapter now
 * stamps the lookup round from round 2 on ("… — lookup 2…").
 */
import { ChatAgentSSEAdapter } from './sse-adapter';
import { isLookupToolName, lookupRoundLine } from './turn-progress';

function collect() {
  const events: Array<{ type: string; data: any }> = [];
  const adapter = new ChatAgentSSEAdapter((type, data) => events.push({ type, data }));
  return { adapter, events };
}

test('replay fefa1ca4: a multi-round sourced turn says which lookup round it is on', () => {
  const { adapter, events } = collect();
  // Round 1: one search + its scrape (the same model turn).
  adapter.handle('tool_call', { name: 'web_search', args: { query: 'acme ceo' } });
  adapter.handle('tool_result', { name: 'web_search', result: 'ok' });
  adapter.handle('tool_call', { name: 'scrape_as_markdown', args: { url: 'https://acme.example/about' } });
  adapter.handle('tool_result', { name: 'scrape_as_markdown', result: 'ok' });
  // Round 2: the model verified with a fresh search — the status line must now say lookup 2.
  adapter.handle('tool_call', { name: 'web_search', args: { query: 'acme ceo verified' } });
  adapter.handle('tool_result', { name: 'web_search', result: 'ok' });
  // Round 3: one more check.
  adapter.handle('tool_call', { name: 'web_search', args: { query: 'acme ceo statement' } });

  const lines = events.filter((e) => e.type === 'progress').map((e) => String(e.data?.message ?? ''));
  expect(lines.some((l) => /searching the web for “acme ceo verified” — lookup 2…$/i.test(l))).toBe(true);
  expect(lines.some((l) => / — lookup 3…$/.test(l))).toBe(true);
  // Round 1 is the plain line — the first lookup carries no round noise.
  expect(lines.some((l) => l.includes('“acme ceo” — lookup'))).toBe(false);
  // The scrape of round 1 is still round 1.
  expect(lines.some((l) => l.includes('acme.example') && l.includes('lookup'))).toBe(false);
});

test('lookupRoundLine keeps round 1 plain and appends the round from 2 on', () => {
  expect(lookupRoundLine('Digby is searching the web for “x”…', 1)).toBe('Digby is searching the web for “x”…');
  expect(lookupRoundLine('Digby is searching the web for “x”…', 2)).toBe('Digby is searching the web for “x” — lookup 2…');
  expect(lookupRoundLine('Digby is reading a source page…', 3)).toBe('Digby is reading a source page — lookup 3…');
  expect(lookupRoundLine('', 3)).toBe('');
  expect(lookupRoundLine('Digby is searching…', NaN)).toBe('Digby is searching…');
});

test('isLookupToolName: source lookups yes, memory / code / delegation no', () => {
  expect(isLookupToolName('web_pipe')).toBe(true);
  expect(isLookupToolName('youtube_pipe')).toBe(true);
  expect(isLookupToolName('web_search')).toBe(true);
  expect(isLookupToolName('scrape_as_markdown')).toBe(true);
  expect(isLookupToolName('browser_task')).toBe(true);
  expect(isLookupToolName('search_engine')).toBe(true);
  expect(isLookupToolName('gmail_search')).toBe(false);
  expect(isLookupToolName('search_memory')).toBe(false);
  expect(isLookupToolName('search_code_semantic')).toBe(false);
  expect(isLookupToolName('search_work_files')).toBe(false);
  expect(isLookupToolName('github_search_code')).toBe(false);
  expect(isLookupToolName('run_python')).toBe(false);
  expect(isLookupToolName('delegate')).toBe(false);
  expect(isLookupToolName('')).toBe(false);
});
