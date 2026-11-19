import { describe, expect, it } from 'vitest';
import { normalizeMathDelimiters } from './math-delimiters';

describe('normalizeMathDelimiters', () => {
  it('leaves text without LaTeX delimiters untouched (and money stays money)', () => {
    expect(normalizeMathDelimiters('It costs $5 and $10.')).toBe('It costs $5 and $10.');
    expect(normalizeMathDelimiters('')).toBe('');
  });

  it('rewrites \\( … \\) to inline $$ … $$', () => {
    expect(normalizeMathDelimiters('Euler: \\( e^{i\\pi} + 1 = 0 \\) holds.')).toBe('Euler: $$e^{i\\pi} + 1 = 0$$ holds.');
  });

  it('rewrites \\[ … \\] (multi-line) to a display block', () => {
    expect(normalizeMathDelimiters('Area:\n\\[\n\\pi r^2\n\\]\nDone.')).toBe('Area:\n\n$$\n\\pi r^2\n$$\n\nDone.');
  });

  it('keeps escaped citation brackets and non-math parentheses as written', () => {
    expect(normalizeMathDelimiters('See \\[1\\] and \\[2\\].')).toBe('See \\[1\\] and \\[2\\].');
    expect(normalizeMathDelimiters('An aside \\(see above\\).')).toBe('An aside \\(see above\\).');
  });

  it('never touches code: fenced blocks (closed or streaming) and inline code', () => {
    const fenced = '```latex\n\\[ x^2 \\]\n```\nthen \\( y_1 \\)';
    expect(normalizeMathDelimiters(fenced)).toBe('```latex\n\\[ x^2 \\]\n```\nthen $$y_1$$');
    expect(normalizeMathDelimiters('use `\\(a^2\\)` literally')).toBe('use `\\(a^2\\)` literally');
    expect(normalizeMathDelimiters('```\n\\( x^2 \\)')).toBe('```\n\\( x^2 \\)');
  });

  it('is idempotent', () => {
    const once = normalizeMathDelimiters('a \\( x^2 \\) b \\[ \\frac{1}{2} \\]');
    expect(normalizeMathDelimiters(once)).toBe(once);
  });
});
