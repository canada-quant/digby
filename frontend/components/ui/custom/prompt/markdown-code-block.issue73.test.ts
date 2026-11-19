import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Issue #73 (perf(frontend): home ships 2.48 MB decoded): the chat shell's
 * shared client chunks carried the ENTIRE shiki grammar bundle — the TextMate
 * grammars (Emacs Lisp, C++, …), the vscode-languageserver/oniguruma engine
 * machinery — because markdown-code-block.tsx imported `codeToHtml` statically,
 * so every page load paid for the highlighter whether or not any code fence
 * was ever rendered.
 *
 * Mermaid got the lazy-import treatment in ticket 3d674f10 (`await
 * import('mermaid')` inside the effect — pinned by
 * mermaid-diagram.3d674f10.test.tsx). This pin is the same rule for shiki:
 * the highlighter must be loaded dynamically, so it lands in an async chunk
 * fetched only when a code fence actually hydrates.
 *
 * Fail-first history: on main (0954a18) the static `import { codeToHtml }
 * from 'shiki'` made this suite fail on both cases below.
 */
const SRC = readFileSync(
  new URL('./markdown-code-block.tsx', import.meta.url),
  'utf8',
);

describe('issue #73 — shiki loads lazily, not in the shared shell chunk', () => {
  it('has no static shiki import (the grammar bundle must stay out of the shell)', () => {
    expect(SRC).not.toMatch(/import\s*\{[^}]*codeToHtml[^}]*\}\s*from\s*['"]shiki['"]/);
    expect(SRC).not.toMatch(/from\s*['"]shiki['"]\s*;?\s*$/m);
  });

  it('loads the highlighter through a dynamic import inside the render path', () => {
    expect(SRC).toMatch(/import\(['"]shiki['"]\)/);
  });
});
