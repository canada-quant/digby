/**
 * Glob → RegExp, with git `:(glob)` semantics (the server's glob tool uses
 * them): the pattern is anchored at the checkout root, `*` and `?` never cross
 * a `/`, a double star (alone or followed by a slash) spans directories, `{a,b}` alternates, `[...]` is a class.
 */

export function globToRegExp(pattern: string): RegExp {
  const p = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  let re = '';
  let i = 0;
  let braces = 0;
  while (i < p.length) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        const atStart = i === 0 || p[i - 1] === '/';
        const slashAfter = p[i + 2] === '/';
        if (atStart && slashAfter) { re += '(?:.*/)?'; i += 3; continue; }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i++;
      continue;
    }
    if (c === '?') { re += '[^/]'; i++; continue; }
    if (c === '[') {
      const end = p.indexOf(']', i + 1);
      if (end > i + 1) {
        let cls = p.slice(i + 1, end).replace(/\\/g, '\\\\');
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
        re += `[${cls}]`;
        i = end + 1;
        continue;
      }
      re += '\\[';
      i++;
      continue;
    }
    if (c === '{') { braces++; re += '(?:'; i++; continue; }
    if (c === '}' && braces > 0) { braces--; re += ')'; i++; continue; }
    if (c === ',' && braces > 0) { re += '|'; i++; continue; }
    re += c.replace(/[.+^$()|\\]/g, '\\$&');
    i++;
  }
  while (braces-- > 0) re += ')';
  return new RegExp(`^${re}$`);
}
