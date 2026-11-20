'use client';

import { useEffect, useState } from 'react';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';

/**
 * Rotating hero tagline for the logged-out home screen (owner request
 * 2026-08-31): cycles the Canadian-flavoured one-liners every few seconds
 * with a soft fade/slide on each swap. prefers-reduced-motion shows the
 * swaps without animation. No aria-live — announcing every rotation would
 * spam screen readers; the current phrase is simply read as-is.
 */
// SEC-8: the phrases live in the home catalog (French adapts the wordplay).
const TAGLINES: readonly MessageKey<'home'>[] = [
  'taglineSoil',
  'taglineSovereign',
  'taglineWrites',
  'taglineEhI',
  'taglinePolite',
  'taglineDoubleDouble',
];

const ROTATE_MS = 3000;

export default function RotatingTagline() {
  const t = useT('home');
  const [index, setIndex] = useState(0);

  useEffect(() => {
    const id = setInterval(() => setIndex((i) => (i + 1) % TAGLINES.length), ROTATE_MS);
    return () => clearInterval(id);
  }, []);

  return (
    <h2 className="m-0 font-serif text-[clamp(28px,7vw,40px)] font-normal leading-[1.1] tracking-[-0.015em] text-balance text-ink">
      {/* key remounts per phrase so the entrance animation replays on each swap */}
      <span key={index} className="rotating-tagline-swap">
        {t(TAGLINES[index])}
      </span>
      <style>{`
        .rotating-tagline-swap {
          display: inline-block;
          animation: rotating-tagline-in 0.45s ease both;
        }
        @keyframes rotating-tagline-in {
          from { opacity: 0; transform: translateY(6px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @media (prefers-reduced-motion: reduce) {
          .rotating-tagline-swap { animation: none; }
        }
      `}</style>
    </h2>
  );
}
