/**
 * Streaming UI stability & anti-jiggle regression pins (2026-12-24):
 *
 * Root cause captured from 4K macOS WKWebView screen recording:
 *  1. `@keyframes dg-fade` animated `filter: blur(3px) -> none` on every step
 *     transition (`<div key={current} className="dg-fade">`) and on every
 *     streamed word (`.dg-word`). WebKit expanded the Gaussian blur backing
 *     store by 3x radius (9px), colliding with the Thinking header row 6px
 *     above and shaking `Thinking · 4s · > 3 steps` vertically by ±3px on
 *     every step update while smearing the text into a blurry smudge.
 *  2. `ThinkingBlock` had no fixed header/subtitle row heights, no min-width
 *     on the ticking `ElapsedTimer`, and echoed redundant `"Thinking..."` right
 *     below `"Thinking"`.
 *  3. `StreamingDot` kept displaying stale pre-prose tool statuses (e.g.
 *     `"Reviewing results..."`) underneath already-streaming final prose.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  LiveRunStatus,
  StreamingDot,
  ThinkingBlock,
  appendThinkingStep,
  isRedundantThinkingLabel,
  streamingStatusLabel,
} from './LiveRunStatus';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('Streaming UI zero-jiggle CSS & component stability', () => {
  const CSS = readFileSync(new URL('../../globals.css', import.meta.url), 'utf8');
  const LIVE_STATUS = readFileSync(new URL('./LiveRunStatus.tsx', import.meta.url), 'utf8');

  it('dg-fade never uses filter: blur() (prevents WebKit CA backing-store jiggle and blurry text smears)', () => {
    const fadeRule = CSS.match(/@keyframes dg-fade\s*\{[^}]*\}/)?.[0] ?? '';
    expect(fadeRule).toBeTruthy();
    expect(fadeRule).not.toMatch(/filter\s*:\s*blur/i);
  });

  it('.digby-loader isolates its float animation on a GPU transform layer with layout containment', () => {
    const loaderRule = CSS.match(/\.digby-loader\s*\{[^}]*\}/)?.[0] ?? '';
    const floatRule = CSS.match(/@keyframes digby-loader-float\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(loaderRule).toContain('will-change: transform');
    expect(loaderRule).toContain('contain: layout style');
    expect(floatRule).toContain('translate3d');
  });

  it('ThinkingBlock does not remount the current-step line with key={current} or dg-fade', () => {
    expect(LIVE_STATUS).not.toMatch(/<div[^>]*key=\{current\}/);
    expect(LIVE_STATUS).not.toContain('className="dg-fade');
  });

  it('ThinkingBlock locks header (h-7), timer width (min-w-[3.2ch]), and reserves subtitle height (h-5) before step 1 arrives', () => {
    const empty = html(createElement(ThinkingBlock, { since: Date.now() - 2_000 }));
    expect(empty).toContain('h-7');
    expect(empty).toContain('min-w-[3.2ch]');
    expect(empty).toContain('tabular-nums');
    expect(empty).toContain('h-5');
    expect(empty).not.toContain('data-thinking-current');

    const active = html(createElement(ThinkingBlock, {
      steps: ['Analyzing your request…', 'Checking Drive files…'],
      since: Date.now() - 4_000,
    }));
    expect(active).toContain('data-thinking-current');
    expect(active).toContain('Checking Drive files…');
    expect(active).toContain('data-thinking-toggle');
    expect(active).toContain('2 steps');
  });

  it('suppresses redundant bare "Thinking..." subtitles/steps beneath the Thinking header', () => {
    expect(isRedundantThinkingLabel('Thinking...')).toBe(true);
    expect(isRedundantThinkingLabel('Thinking…')).toBe(true);
    expect(isRedundantThinkingLabel('Digby is thinking it through…')).toBe(true);
    expect(isRedundantThinkingLabel('Searching the web…')).toBe(false);

    expect(appendThinkingStep(['Analyzing your request…'], 'Thinking...')).toEqual(['Analyzing your request…']);

    const out = html(createElement(ThinkingBlock, {
      steps: ['Analyzing your request…', 'Thinking...'],
      since: Date.now() - 3_000,
    }));
    expect(out).toContain('Analyzing your request…');
    expect(out).not.toContain('Thinking...');
    expect(out).not.toContain('data-thinking-toggle');
  });

  it('StreamingDot drops stale pre-prose tool labels while keeping stopping, reconnect, and active check notices', () => {
    expect(streamingStatusLabel('Reviewing results...', false)).toBeNull();
    expect(streamingStatusLabel('Analyzing your request…', false)).toBeNull();
    expect(streamingStatusLabel('Reviewing files...', false)).toBeNull();
    expect(streamingStatusLabel('Thinking...', false)).toBeNull();
    expect(streamingStatusLabel('Still writing — 0:48 so far…', false)).toBeNull();
    expect(streamingStatusLabel('Answering now — the Double Checker is still checking…', false)).toContain('Double Checker');
    expect(streamingStatusLabel('Reconnecting…', false)).toBe('Reconnecting…');
    expect(streamingStatusLabel('Reviewing results...', true)).toBe('Stopping…');

    const stale = html(createElement(StreamingDot, { status: 'Reviewing results...' }));
    expect(stale).not.toContain('Reviewing results');
    const active = html(createElement(StreamingDot, { status: 'Answering now — weighing second opinion…' }));
    expect(active).toContain('weighing second opinion');
  });

  it('LiveRunStatus locks row height and timer width', () => {
    const out = html(createElement(LiveRunStatus, { status: 'Searching the web', since: Date.now() - 5_000 }));
    expect(out).toContain('h-6');
    expect(out).toContain('min-w-[3.2ch]');
    expect(out).toContain('tabular-nums');
  });
});
