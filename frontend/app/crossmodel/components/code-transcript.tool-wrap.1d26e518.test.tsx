/**
 * Tool-call wrap contract (feedback ticket 1d26e518, owner: "ugly line breaks
 * mid tool calls").
 *
 * WHAT BROKE: the transcript rendered tool-call content with
 * `whitespace-pre-wrap break-words`. That is a SOFT WRAP: it permits a line
 * break inside any token that cannot fit the column by itself, so a file path,
 * a shell command, a URL or a JSON key was shredded mid-token — and a wrapped
 * diff line's continuation span carried the SAME `+`/`-` tint, so DiffText's
 * columns went ragged. The args block even carried `overflow-x-auto`, which is
 * DEAD CODE under `pre-wrap` (pre-wrap never overflows) — proof the intent was
 * scroll, not wrap.
 *
 * THE RULE THIS PINS: tool-call content is PRE-FORMATTED monospace and belongs
 * to the same tier as the fenced-code renderer (markdown-code-block.tsx), which
 * scrolls horizontally and never soft-wraps. Prose is the OTHER tier and keeps
 * its own wrapping contract ([overflow-wrap:anywhere], ticket 36714dda) —
 * pinned below so this fix can never be widened into a "remove all wrapping"
 * sweep. The ACTIONS-TAKEN tool chip (`todo_create ×3`) is a raw tool name and
 * must stay one unbreakable unit: it is `inline-flex` and inherits the item's
 * `[overflow-wrap:anywhere]`, whose min-content collapses to ~1 char, so a
 * crowded line split the name mid-token.
 *
 * Mutation-checked: restoring `whitespace-pre-wrap break-words` on either
 * DiffText branch fails cases 1-3; restoring `pre-wrap` on ToolArgsPre fails
 * case 4; dropping `whitespace-nowrap` from the actions chip fails case 5;
 * dropping `[overflow-wrap:anywhere]` from `p` fails the prose-tier guard.
 *
 * NOTE on case 4: the args `<pre>` originally lived behind `{open && …}` inside
 * ToolCard, so no static render could reach it and a mutation there went
 * UNPINNED — the first version of this file claimed coverage it did not have
 * (caught by the independent reviewer, ticket 1d26e518 finding F1). It is now
 * an exported `ToolArgsPre`, rendered directly below.
 *
 * SCOPE HONESTY: this suite has no layout engine (node environment,
 * renderToStaticMarkup), so it pins the rendered CLASS CONTRACT, not observed
 * pixel geometry — the same idiom as prose-link-wrap.e7be64e7.test.tsx. The
 * "no mid-token break" claim rests on CSS: `white-space: pre` introduces NO
 * break opportunity at all, so no wrap is possible at any width, whereas
 * `overflow-wrap: break-word` (removed) does create one.
 */

import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { DiffText, ToolArgsPre } from './code-transcript';
import { MarkdownContent } from '@/components/ui/custom/prompt/markdown-content';

const PATH = 'backend/src/modules/crossmodel/coding/agent-leaked-call.7345b333.test.ts';
const URL_ = 'https://llm.example.test/v1/chat/completions?stream=true&model=deepseek-flash';
const UGLY = `+see ${PATH}\n-${URL_}\n@@ -1,2 +1,2 @@`;

/** Class tokens of the FIRST `<pre>` in the markup, split so `whitespace-pre`
 *  can never be satisfied by matching inside `whitespace-pre-wrap`. */
function preTokens(html: string): Set<string> {
  const m = html.match(/<pre class="([^"]*)"/);
  expect(m, `no <pre> was rendered in: ${html}`).not.toBeNull();
  return new Set(m![1].split(/\s+/).filter(Boolean));
}

/** The class string of the first element carrying a data attribute. */
function attrsOf(html: string, attr: string): string {
  const m = html.match(new RegExp(`<[a-z]+ [^>]*${attr}[^>]*class="([^"]*)"`))
    || html.match(new RegExp(`<[a-z]+ [^>]*class="([^"]*)"[^>]*${attr}`));
  expect(m, `no element with ${attr} in: ${html}`).not.toBeNull();
  return m![1];
}

describe('tool output never wraps mid-token (ticket 1d26e518)', () => {
  it('a diff result keeps its lines whole and scrolls instead of breaking paths/URLs', () => {
    const t = preTokens(renderToStaticMarkup(createElement(DiffText, { text: UGLY })));
    expect(t).toContain('whitespace-pre');    // FAILS before: pre-wrap
    expect(t).not.toContain('whitespace-pre-wrap');
    expect(t).not.toContain('break-words');   // FAILS before: present
    expect(t).toContain('overflow-x-auto');   // FAILS before: absent
  });

  it('the non-diff branch obeys the same contract (grep/dir listings)', () => {
    const t = preTokens(renderToStaticMarkup(createElement(DiffText, { text: `Read ${PATH}` })));
    expect(t).toContain('whitespace-pre');
    expect(t).not.toContain('whitespace-pre-wrap');
    expect(t).not.toContain('break-words');
    expect(t).toContain('overflow-x-auto');
  });

  it('diff lines stay one block per line — alignment cannot be wrapped away', () => {
    const html = renderToStaticMarkup(createElement(DiffText, { text: UGLY }));
    expect((html.match(/class="block/g) ?? []).length).toBe(3);
    expect(html).not.toContain('pre-wrap');
  });

  it('the expanded tool-call ARGS block never wraps either (case 4 — the F1 gap)', () => {
    // The owner's screenshot surface: expand a tool row and the argument JSON
    // (command / path / query) shredded mid-token. This block sits behind
    // `{open && …}` in ToolCard, so nothing else in this suite reaches it.
    const args = { command: `grep -rn "${PATH}" backend/src | head -40`, pattern: PATH, url: URL_ };
    const t = preTokens(renderToStaticMarkup(createElement(ToolArgsPre, { args })));
    expect(t).toContain('whitespace-pre');    // FAILS before: pre-wrap
    expect(t).not.toContain('whitespace-pre-wrap');
    expect(t).not.toContain('break-words');
    expect(t).toContain('overflow-x-auto');
  });

  it('prose keeps its wrap policy — this is not a "remove all wrapping" sweep', () => {
    // 36714dda: a long unbroken token in prose must still break rather than
    // overflow a mobile bubble. Pinned so the tool fix cannot regress it.
    const html = renderToStaticMarkup(createElement(MarkdownContent, null, 'a `t` b'));
    expect(html).toMatch(/<p class="[^"]*\[overflow-wrap:anywhere\]/);
  });
});

describe('ACTIONS TAKEN tool chip is one unbreakable unit (ticket 1d26e518)', () => {
  it('a raw tool name never splits mid-token inside the actions card', () => {
    const md = ['ACTIONS TAKEN', '', '- todo_update ×3 → todo 0946fc49 progress note', ''].join('\n');
    const html = renderToStaticMarkup(createElement(MarkdownContent, null, md));
    const cls = attrsOf(html, 'data-action-tool');
    expect(cls).toContain('whitespace-nowrap'); // FAILS before: absent → splits
    expect(cls).toContain('inline-flex');
  });
});