import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PAGE = fs.readFileSync(path.resolve(__dirname, './page.tsx'), 'utf8');

describe('login left-panel Frontier UI parity', () => {
  it('uses monochrome Lucide icons instead of emoji literals in LOGIN_FEATURES', () => {
    expect(PAGE).toContain('icon: LucideIcon');
    expect(PAGE).toContain('<Icon className="size-4 shrink-0 text-white/80"');
    for (const emoji of ['🧠', '🎭', '📋', '📁', '🚀', '⏰', '🛠️']) {
      expect(PAGE).not.toContain(emoji);
    }
  });

  it('uses compact vertical spacing and pb-24 footer clearance so all 7 feature cards clear the bottom footer', () => {
    expect(PAGE).toContain('px-10 pt-10 pb-24');
    expect(PAGE).toContain('size-20 rounded-2xl');
  });
});
