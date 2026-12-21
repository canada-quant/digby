import { describe, it, expect } from 'vitest';
import {
  buildReactCanvasHtml,
  isReactCanvas,
  transpileJsxToJs,
} from './react-canvas-runtime';

describe('react-canvas-runtime (SOTA Phase 4B)', () => {
  it('detects react type and jsx/tsx code canvases cleanly', () => {
    expect(isReactCanvas('react')).toBe(true);
    expect(isReactCanvas('code', 'tsx')).toBe(true);
    expect(isReactCanvas('code', 'JSX')).toBe(true);
    expect(isReactCanvas('code', 'python')).toBe(false);
    expect(isReactCanvas('html')).toBe(false);
    expect(isReactCanvas('document')).toBe(false);
  });

  it('transpiles React JSX/TSX with hooks, fragments, expressions, and lucide imports into valid JS', () => {
    const src = `
import React, { useState } from 'react';
import { Plus } from 'lucide-react';

interface Item { id: number; label: string; }

export default function Counter() {
  const [count, setCount] = useState<number>(0);
  return (
    <>
      <div className="p-4 flex gap-2">
        <button onClick={() => setCount((c) => c + 1)}>
          <Plus size={14} /> Count: {count}
        </button>
      </div>
    </>
  );
}
`;
    const js = transpileJsxToJs(src);
    expect(js).toContain('const { useState } = __DigbyReact;');
    expect(js).toContain('const { Plus } = __DigbyIcons;');
    expect(js).toContain('h(Fragment, null,');
    expect(js).toContain('h("button"');
    expect(js).toContain('__DigbyDefaultExport = Counter');
    // Must parse as valid JavaScript via Function constructor
    expect(() => new Function(js)).not.toThrow();
  });

  it('emits 100% self-hosted HTML with zero external CDNs and safely escapes </script>', () => {
    const html = buildReactCanvasHtml('export default function App() { return <p>{"</script>"}</p>; }', 'Demo <App>');
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<title>Demo &lt;App&gt;</title>');
    expect(html).not.toMatch(/https?:\/\/(?:cdn|unpkg|esm\.sh|jsdelivr)/i);
    expect(html).not.toContain('"</script>"');
    expect(html).toContain('<\\/script');
  });

  it('handles multi-line imports, multi-line type aliases, parameter annotations, as-casts, <select value>, and SVG attrs', () => {
    const src = `
import {
  useState,
  useMemo,
} from 'react';
import {
  Check,
  TrendingUp,
} from 'lucide-react';

type FilterState = {
  category: string;
  minVal: number;
};

function formatVal(v: number, unit?: string) {
  return \`\${v}\${unit || ''}\`;
}

export default function Dashboard() {
  const [cat, setCat] = useState<string>('b');
  const label: string = formatVal(42, '%');
  return (
    <div className="p-4">
      <select value={cat} onChange={(e) => setCat((e.target as HTMLSelectElement).value)}>
        <option value="a">Alpha</option>
        <option value="b">Beta</option>
      </select>
      <svg viewBox="0 0 24 24"><path d="M0 0h24" strokeWidth={2} strokeLinecap="round" /></svg>
      <span>{label}</span>
      <Check size={14} />
      <TrendingUp size={14} />
    </div>
  );
}
`;
    const js = transpileJsxToJs(src);
    expect(js).toContain('const { useState, useMemo } = __DigbyReact;');
    expect(js).toContain('const { Check, TrendingUp } = __DigbyIcons;');
    expect(() => new Function(js)).not.toThrow();

    const html = buildReactCanvasHtml(src, 'Dashboard');
    expect(html).toContain('deferredSelectValue');
    expect(html).toContain("strokeWidth: 'stroke-width'");
    expect(html).toContain('unhandledrejection');
  });
});
