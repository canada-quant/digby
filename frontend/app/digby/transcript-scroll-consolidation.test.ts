/**
 * Consolidation pins across all web streaming chat transcript surfaces so every
 * chat UI in Digby shares the same hardened turn-anchor + pin scroll discipline
 * (`lib/transcript-pin.ts` / `lib/use-transcript-scroll.ts`).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf8');

describe('consolidated transcript streaming & scroll discipline across all web chat UIs', () => {
  it('CodeSessionView uses transform-free readLayoutOffset, gesture-gated decideCappedTurnScroll, per-turn capReleaseRef, self-collapsing turn spacer, and turn-anchored initial landing', () => {
    const src = read('app/digby/components/CodeSessionView.tsx');
    expect(src).toContain('readLayoutOffset(scroller, row)');
    expect(src).toContain('decideCappedTurnScroll({');
    expect(src).toContain('isTurnAnchorReleased(capReleaseRef.current, anchor)');
    expect(src).toContain('shouldHoldCappedTurnAnchor(capAnchorRef.current, anchor)');
    expect(src).toContain('isScrollbarPointerDown(e)');
    expect(src).toContain('data-turn-spacer=""');
    expect(src).toContain('turnStageSpacerHeight({');
    expect(src).not.toContain('capOffKeyRef');
    expect(src).not.toContain('if (Date.now() - sentAtRef.current > 10_000) releaseTurnAnchor()');
    expect(src).toContain('onPointerDown={onTranscriptPointerDown}');
  });

  it('SupervisorChatTab uses the same turn-anchor, transform-free offset, self-collapsing spacer, and gesture-gated cap release', () => {
    const src = read('app/digby/management/SupervisorChatTab.tsx');
    expect(src).toContain('readLayoutOffset(scroller, row)');
    expect(src).toContain('decideCappedTurnScroll({');
    expect(src).toContain('isTurnAnchorReleased(capReleaseRef.current, anchor)');
    expect(src).toContain('shouldHoldCappedTurnAnchor(capAnchorRef.current, anchor)');
    expect(src).toContain('isScrollbarPointerDown(e)');
    expect(src).toContain('data-row-role=');
    expect(src).toContain('data-turn-spacer=""');
    expect(src).toContain('[overflow-anchor:none]');
  });

  it('secondary chat surfaces (instances, profile) delegate to shared useTranscriptScroll with zero blind scrollIntoView chasing', () => {
    for (const rel of [
      'app/digby/instances/[instanceId]/page.tsx',
      'app/digby/profile/page.tsx',
    ]) {
      const src = read(rel);
      expect(src, `${rel} must use shared useTranscriptScroll`).toContain('useTranscriptScroll(');
      expect(src, `${rel} must disable browser scroll anchoring`).toContain('[overflow-anchor:none]');
      expect(src, `${rel} must stamp data-row-role for turnAnchorIndex`).toContain('data-row-role=');
      expect(src, `${rel} must mount the self-collapsing turn spacer`).toContain('data-turn-spacer=""');
      expect(src, `${rel} must expose Jump to latest`).toContain('Jump to latest');
      expect(src, `${rel} must not chase messages via blind scrollIntoView`).not.toContain('scrollIntoView(');
    }
  });
});
