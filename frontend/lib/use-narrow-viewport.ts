'use client';

/**
 * useNarrowViewport — true on a SHEET viewport: below the app's ONE md
 * breakpoint (768px), OR any landscape phone / short viewport (height ≤ 480px
 * — an 844×390 landscape phone is md+ wide but the ticket's landscape clause
 * gives it the full-screen sheet, not the side panel). Mirrors
 * CANVAS_SHEET_VIEWPORT_MEDIA so the JS gate, the CSS containment rule and
 * the sheet's md:hidden guard can never disagree.
 *
 * SSR/hydration-safe: the FIRST render (server AND first client render) is
 * always false — the desktop markup — and the real value lands in an effect,
 * so narrow clients re-render into the sheet without a hydration mismatch.
 */
import { useEffect, useState } from 'react';
import { CANVAS_SHEET_LANDSCAPE_MEDIA, CANVAS_SHEET_VIEWPORT_MEDIA } from '@/lib/canvas-sheet';

export function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(CANVAS_SHEET_VIEWPORT_MEDIA);
    const update = () => setNarrow(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  return narrow;
}

/**
 * useLandscapeShortViewport — the LANDSCAPE half of the sheet gate alone
 * (ticket f2319443): true on a landscape phone / short viewport (height ≤
 * 480px) even when it is md+ WIDE. CanvasSheet already exempts its wrapper
 * from md:hidden there; FilesPane's reopen pill needs the same flag, or a
 * dismissed canvas has NO affordance at all on a short md+ window.
 */
export function useLandscapeShortViewport(): boolean {
  const [short, setShort] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(CANVAS_SHEET_LANDSCAPE_MEDIA);
    const update = () => setShort(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  return short;
}
