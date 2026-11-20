/**
 * Notes (CHAT-15) — a small line diff for the revision history ("what changed
 * in this version"). Pure; no React.
 *
 * LCS over lines after trimming the common head and tail. Past a size bound
 * (a huge rewrite) it degrades to "the middle was replaced" instead of
 * spending seconds on the table — the history view stays responsive.
 */

export type DiffLine = { type: 'same' | 'add' | 'del'; text: string };
export type DiffRow = DiffLine | { type: 'gap'; count: number };

/** Cells of the LCS table we are willing to fill (rows × columns of the changed middle). */
const MAX_CELLS = 2_000_000;

export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const head: DiffLine[] = a.slice(0, start).map((text) => ({ type: 'same', text }));
  const tail: DiffLine[] = a.slice(endA).map((text) => ({ type: 'same', text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  let mid: DiffLine[];
  if (midA.length * midB.length > MAX_CELLS) {
    mid = [...midA.map((text) => ({ type: 'del' as const, text })), ...midB.map((text) => ({ type: 'add' as const, text }))];
  } else {
    const n = midA.length;
    const m = midB.length;
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i][j] = midA[i] === midB[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    mid = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { mid.push({ type: 'same', text: midA[i] }); i++; j++; }
      else if (lcs[i + 1][j] >= lcs[i][j + 1]) { mid.push({ type: 'del', text: midA[i] }); i++; }
      else { mid.push({ type: 'add', text: midB[j] }); j++; }
    }
    while (i < n) mid.push({ type: 'del', text: midA[i++] });
    while (j < m) mid.push({ type: 'add', text: midB[j++] });
  }
  return [...head, ...mid, ...tail];
}

/** Collapse long unchanged runs to `context` lines around each change. */
export function collapseDiff(lines: DiffLine[], context = 2): DiffRow[] {
  const changed = lines.map((l) => l.type !== 'same');
  const keep = lines.map((_, i) => {
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) if (changed[k]) return true;
    return false;
  });
  const out: DiffRow[] = [];
  let gap = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (gap) { out.push({ type: 'gap', count: gap }); gap = 0; }
      out.push(l);
    } else gap++;
  });
  if (gap) out.push({ type: 'gap', count: gap });
  return out;
}

/** Lines added / removed. */
export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.type === 'add') added++;
    else if (l.type === 'del') removed++;
  }
  return { added, removed };
}
