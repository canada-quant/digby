/**
 * Self-Hosted Interactive React / JSX / Tailwind Canvas Runtime (SOTA Phase 4B).
 *
 * Compiles React / JSX / TSX artifact code into a self-contained HTML document
 * executed inside Digby's existing hardened `HtmlCanvasPreview`
 * (`sandbox="allow-scripts"`, NEVER `allow-same-origin`).
 *
 * Zero external CDNs — 100% self-hosted and air-gap safe:
 *   - Built-in lightweight JSX/TSX → `h(...)` transpiler
 *   - Built-in React-compatible hooks runtime (`useState`, `useEffect`,
 *     `useMemo`, `useCallback`, `useRef`, `useReducer`, `Fragment`)
 *   - Built-in Tailwind-compatible utility CSS classes
 *   - Graceful `lucide-react` SVG icon proxy + clean runtime error boundary
 */

export function isReactCanvas(type: string, language?: string | null): boolean {
  if (type === 'react') return true;
  if (type === 'code' && typeof language === 'string') {
    const lang = language.trim().toLowerCase();
    return lang === 'jsx' || lang === 'tsx' || lang === 'react';
  }
  return false;
}

interface JsxParseResult {
  code: string;
  end: number;
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$.-]/.test(ch);
}

function skipWs(src: string, i: number): number {
  while (i < src.length && /\s/.test(src[i])) i++;
  return i;
}

function parseBalancedBraces(src: string, start: number): { inner: string; end: number } {
  // start points to '{'
  let i = start + 1;
  let depth = 1;
  let quote: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i += 2; continue; }
      i++;
      continue;
    }
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i += 2; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 2; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return { inner: src.slice(start + 1, i - 1), end: i };
}

function looksLikeJsxStart(src: string, i: number): boolean {
  if (src[i] !== '<') return false;
  // Fragment <>
  if (src[i + 1] === '>') return true;
  if (!isIdentStart(src[i + 1] || '')) return false;
  // Check preceding non-whitespace token to distinguish `<` comparison/generic from JSX
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  if (j < 0) return true;
  const prev = src[j];
  if (/[(\[,=:?&|!{};>+\-*]/.test(prev)) {
    // Exclude arrow `=>`? No, `() => <div>` IS JSX!
    return true;
  }
  // Check keywords like `return`, `case`, `yield`, `await`, `default`, `else`
  const tail = src.slice(Math.max(0, j - 10), j + 1);
  if (/\b(return|case|yield|await|else|do|throw|in|of)$/.test(tail)) return true;
  return false;
}

function parseJsxElement(src: string, start: number): JsxParseResult | null {
  let i = start + 1; // past '<'
  let tag = '';
  let isFragment = false;

  if (src[i] === '>') {
    isFragment = true;
    i += 1;
  } else {
    const tagStart = i;
    while (i < src.length && isIdentPart(src[i])) i++;
    tag = src.slice(tagStart, i);
    if (!tag) return null;
  }

  // Parse attributes
  const propParts: string[] = [];
  let selfClosing = false;
  if (!isFragment) {
    while (i < src.length) {
      i = skipWs(src, i);
      if (i >= src.length) return null;
      if (src[i] === '/' && src[i + 1] === '>') {
        selfClosing = true;
        i += 2;
        break;
      }
      if (src[i] === '>') {
        i += 1;
        break;
      }
      if (src[i] === '{' && src.slice(i + 1, i + 4) === '...') {
        const { inner, end } = parseBalancedBraces(src, i);
        propParts.push(`...(${transformJsxExpressions(inner.slice(3).trim())})`);
        i = end;
        continue;
      }
      if (!isIdentStart(src[i])) return null;
      const attrStart = i;
      while (i < src.length && /[A-Za-z0-9_$-]/.test(src[i])) i++;
      const attrName = src.slice(attrStart, i);
      i = skipWs(src, i);
      const keyExpr = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(attrName) ? attrName : JSON.stringify(attrName);
      if (src[i] === '=') {
        i = skipWs(src, i + 1);
        if (src[i] === '"' || src[i] === "'") {
          const q = src[i++];
          let val = '';
          while (i < src.length && src[i] !== q) {
            if (src[i] === '\\' && i + 1 < src.length) {
              val += src[i] + src[i + 1];
              i += 2;
            } else {
              val += src[i++];
            }
          }
          i++; // closing quote
          propParts.push(`${keyExpr}: ${JSON.stringify(val)}`);
        } else if (src[i] === '{') {
          const { inner, end } = parseBalancedBraces(src, i);
          propParts.push(`${keyExpr}: (${transformJsxExpressions(inner.trim())})`);
          i = end;
        } else {
          return null;
        }
      } else {
        propParts.push(`${keyExpr}: true`);
      }
    }
  }

  const tagExpr = isFragment
    ? 'Fragment'
    : /^[A-Z]/.test(tag) || tag.includes('.')
      ? tag
      : JSON.stringify(tag);
  const propsExpr = propParts.length ? `{ ${propParts.join(', ')} }` : 'null';

  if (selfClosing) {
    return { code: `h(${tagExpr}, ${propsExpr})`, end: i };
  }

  // Parse children until matching closing tag
  const children: string[] = [];
  while (i < src.length) {
    if (src[i] === '<' && src[i + 1] === '/') {
      let j = i + 2;
      if (isFragment) {
        j = skipWs(src, j);
        if (src[j] !== '>') return null;
        i = j + 1;
        break;
      } else {
        const closeStart = j;
        while (j < src.length && isIdentPart(src[j])) j++;
        const closeTag = src.slice(closeStart, j);
        j = skipWs(src, j);
        if (closeTag !== tag || src[j] !== '>') return null;
        i = j + 1;
        break;
      }
    }
    if (src[i] === '<' && (src[i + 1] === '>' || isIdentStart(src[i + 1] || ''))) {
      const child = parseJsxElement(src, i);
      if (child) {
        children.push(child.code);
        i = child.end;
        continue;
      }
    }
    if (src[i] === '{') {
      const { inner, end } = parseBalancedBraces(src, i);
      const trimmed = inner.trim();
      // Ignore JSX comments `{/* ... */}`
      if (trimmed && !/^\/\*[\s\S]*\*\/$/.test(trimmed)) {
        children.push(`(${transformJsxExpressions(trimmed)})`);
      }
      i = end;
      continue;
    }
    // Plain text child
    const textStart = i;
    while (i < src.length && src[i] !== '<' && src[i] !== '{') i++;
    const rawText = src.slice(textStart, i);
    // Collapse JSX multi-line indentation whitespace cleanly while preserving inline spaces
    const cleaned = rawText.replace(/\r?\n\s*/g, ' ');
    if (cleaned.trim().length > 0) {
      children.push(JSON.stringify(cleaned));
    }
  }

  const args = children.length ? `${tagExpr}, ${propsExpr}, ${children.join(', ')}` : `${tagExpr}, ${propsExpr}`;
  return { code: `h(${args})`, end: i };
}

function transformJsxExpressions(src: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        inBlockComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (quote) {
      if (ch === '\\' && i + 1 < src.length) {
        out += ch + next;
        i += 2;
        continue;
      }
      out += ch;
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; out += '//'; i += 2; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; out += '/*'; i += 2; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i++; continue; }

    if (ch === '<' && looksLikeJsxStart(src, i)) {
      const parsed = parseJsxElement(src, i);
      if (parsed) {
        out += parsed.code;
        i = parsed.end;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function stripTsInterfaces(src: string): string {
  const re = /(?:^|\n)[ \t]*(?:export[ \t]+)?interface[ \t]+\w+[^{;\n]*\{/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out += src.slice(last, m.index);
    const braceStart = m.index + m[0].length - 1;
    const { end } = parseBalancedBraces(src, braceStart);
    last = end;
    re.lastIndex = end;
  }
  return out + src.slice(last);
}

function stripTsTypeAliases(src: string): string {
  // Strip both single-line `type Foo = ...;` and multi-line braced `type Foo = { ... };`
  const blockRe = /(?:^|\n)[ \t]*(?:export[ \t]+)?type[ \t]+\w+(?:<[^>]+>)?[ \t]*=[ \t]*\{/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(src)) !== null) {
    out += src.slice(last, m.index);
    const braceStart = m.index + m[0].length - 1;
    const { end } = parseBalancedBraces(src, braceStart);
    let next = end;
    if (src[next] === ';') next += 1;
    last = next;
    blockRe.lastIndex = next;
  }
  out += src.slice(last);
  return out.replace(/^\s*(?:export\s+)?type\s+\w+(?:<[^>]+>)?\s*=\s*[^;\n]+;?\s*$/gm, '');
}

/**
 * Strip common TypeScript constructs and rewrite ES imports/exports so React/JSX
 * component code runs directly inside the sandboxed browser iframe.
 */
export function transpileJsxToJs(source: string): string {
  let code = String(source ?? '').replace(/^\uFEFF/, '');
  // Strip outer markdown code fence if the model included one
  const fence = /^```(?:jsx|tsx|javascript|typescript|react)?\s*\n([\s\S]*?)\n```\s*$/i.exec(code.trim());
  if (fence) code = fence[1];

  // Rewrite single-line AND multi-line `import ... from 'react' | 'lucide-react'`
  code = code.replace(
    /^\s*import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
    (_m, specRaw: string, mod: string) => {
      const spec = specRaw.replace(/\s+/g, ' ').trim();
      if (/^type\s+/.test(spec)) return '';
      if (mod === 'react') {
        const named = /\{([^}]+)\}/.exec(spec);
        if (named) {
          const bindings = named[1]
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s && !/^type\s+/.test(s))
            .map((s) => s.replace(/\s+as\s+/g, ': '))
            .join(', ');
          return bindings ? `const { ${bindings} } = __DigbyReact;` : '';
        }
        return '';
      }
      if (mod === 'lucide-react') {
        const named = /\{([^}]+)\}/.exec(spec);
        if (named) {
          const bindings = named[1]
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s && !/^type\s+/.test(s))
            .map((s) => s.replace(/\s+as\s+/g, ': '))
            .join(', ');
          return bindings ? `const { ${bindings} } = __DigbyIcons;` : '';
        }
        return '';
      }
      return '';
    },
  );
  // Strip bare side-effect imports (e.g. `import './styles.css';`)
  code = code.replace(/^\s*import\s+['"][^'"]+['"]\s*;?\s*$/gm, '');

  // Strip top-level TS interfaces and single/multi-line type aliases
  code = stripTsInterfaces(code);
  code = stripTsTypeAliases(code);

  // Strip generic hook call type args like `useState<number>(0)` or `useRef<HTMLDivElement | null>(null)`
  code = code.replace(/\b(useState|useRef|useReducer|useMemo|useCallback)<[^>()\n]+>\(/g, '$1(');
  // Strip common TS `as Type` assertions (e.g. `e.target as HTMLInputElement`, `as const`, `as string[]`)
  code = code.replace(/\s+as\s+(?:const|[A-Z][A-Za-z0-9_.<>|\[\] ]*(?=[),;\]\n}]))/g, '');
  // Strip simple TS variable type annotations (`const count: number = 0`, `let items: Item[] = []`)
  code = code.replace(
    /^([ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+[A-Za-z_$][\w$]*)[ \t]*:[ \t]*[A-Za-z_$][\w$.<>|\[\] ?,]*([ \t]*=)/gm,
    '$1$2',
  );
  // Strip simple TS parameter annotations inside function/arrow signatures (`(x: number, y?: string)`)
  code = code.replace(
    /\(([A-Za-z_$][\w$]*\??[ \t]*:[ \t]*[A-Za-z_$][\w$.<>|\[\] ]*(?:[ \t]*,[ \t]*[A-Za-z_$][\w$]*\??[ \t]*:[ \t]*[A-Za-z_$][\w$.<>|\[\] ]*)*)\)/g,
    (_m, params: string) =>
      `(${params
        .split(',')
        .map((p) => p.replace(/\??[ \t]*:[ \t]*[\s\S]+$/, '').trim())
        .join(', ')})`,
  );

  // Rewrite `export default function Name` / `export default () =>` / `export default Name`
  let explicitExport = false;
  code = code.replace(/^\s*export\s+default\s+function\s+(\w+)/gm, (_m, name) => {
    explicitExport = true;
    return `function ${name}`;
  });
  code = code.replace(/^\s*export\s+default\s+class\s+(\w+)/gm, (_m, name) => {
    explicitExport = true;
    return `class ${name}`;
  });
  if (explicitExport) {
    const fnMatch = /function\s+(\w+)/.exec(source.match(/export\s+default\s+(?:function|class)\s+(\w+)/)?.[0] ?? '');
    if (fnMatch) {
      code += `\nvar __DigbyDefaultExport = ${fnMatch[1]};`;
    }
  } else if (/^\s*export\s+default\s+/m.test(code)) {
    code = code.replace(/^\s*export\s+default\s+/m, 'var __DigbyDefaultExport = ');
  }
  // Strip remaining named `export ` keywords
  code = code.replace(/^\s*export\s+(?=(?:const|let|var|function|class)\b)/gm, '');

  // Transpile JSX elements & fragments into `h(...)`
  code = transformJsxExpressions(code);
  return code;
}

const SELF_HOSTED_UTILITY_CSS = `
*,*::before,*::after{box-sizing:border-box}
html,body,#root{margin:0;padding:0;min-height:100%;font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#18181b;background:#ffffff;-webkit-font-smoothing:antialiased}
button,input,select,textarea{font:inherit;color:inherit}
button{cursor:pointer}
.flex{display:flex}.inline-flex{display:inline-flex}.grid{display:grid}.block{display:block}.hidden{display:none}
.flex-col{flex-direction:column}.flex-row{flex-direction:row}.flex-wrap{flex-wrap:wrap}.flex-1{flex:1 1 0%}
.items-center{align-items:center}.items-start{align-items:flex-start}.items-end{align-items:flex-end}
.justify-center{justify-content:center}.justify-between{justify-content:space-between}.justify-end{justify-content:flex-end}
.grid-cols-1{grid-template-columns:repeat(1,minmax(0,1fr))}.grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}.grid-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}
.gap-1{gap:.25rem}.gap-2{gap:.5rem}.gap-3{gap:.75rem}.gap-4{gap:1rem}.gap-6{gap:1.5rem}.gap-8{gap:2rem}
.space-y-2>*+*{margin-top:.5rem}.space-y-3>*+*{margin-top:.75rem}.space-y-4>*+*{margin-top:1rem}.space-y-6>*+*{margin-top:1.5rem}
.p-2{padding:.5rem}.p-3{padding:.75rem}.p-4{padding:1rem}.p-5{padding:1.25rem}.p-6{padding:1.5rem}.p-8{padding:2rem}
.px-2{padding-left:.5rem;padding-right:.5rem}.px-3{padding-left:.75rem;padding-right:.75rem}.px-4{padding-left:1rem;padding-right:1rem}.px-6{padding-left:1.5rem;padding-right:1.5rem}
.py-1{padding-top:.25rem;padding-bottom:.25rem}.py-1\\.5{padding-top:.375rem;padding-bottom:.375rem}.py-2{padding-top:.5rem;padding-bottom:.5rem}.py-3{padding-top:.75rem;padding-bottom:.75rem}.py-4{padding-top:1rem;padding-bottom:1rem}
.m-auto,.mx-auto{margin-left:auto;margin-right:auto}.mt-1{margin-top:.25rem}.mt-2{margin-top:.5rem}.mt-3{margin-top:.75rem}.mt-4{margin-top:1rem}.mt-6{margin-top:1.5rem}.mb-2{margin-bottom:.5rem}.mb-3{margin-bottom:.75rem}.mb-4{margin-bottom:1rem}.mb-6{margin-bottom:1.5rem}
.w-full{width:100%}.h-full{height:100%}.min-h-screen{min-height:100vh}.max-w-md{max-width:28rem}.max-w-lg{max-width:32rem}.max-w-xl{max-width:36rem}.max-w-2xl{max-width:42rem}.max-w-3xl{max-width:48rem}.max-w-4xl{max-width:56rem}.max-w-5xl{max-width:64rem}
.text-xs{font-size:.75rem;line-height:1rem}.text-sm{font-size:.875rem;line-height:1.25rem}.text-base{font-size:1rem;line-height:1.5rem}.text-lg{font-size:1.125rem;line-height:1.75rem}.text-xl{font-size:1.25rem;line-height:1.75rem}.text-2xl{font-size:1.5rem;line-height:2rem}.text-3xl{font-size:1.875rem;line-height:2.25rem}.text-4xl{font-size:2.25rem;line-height:2.5rem}
.font-medium{font-weight:500}.font-semibold{font-weight:600}.font-bold{font-weight:700}.font-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.tabular-nums{font-variant-numeric:tabular-nums}
.text-center{text-align:center}.text-right{text-align:right}.text-left{text-align:left}.truncate{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.text-white{color:#fff}.text-black{color:#000}.text-gray-400,.text-slate-400,.text-zinc-400{color:#9ca3af}.text-gray-500,.text-slate-500,.text-zinc-500{color:#6b7280}.text-gray-600,.text-slate-600,.text-zinc-600{color:#4b5563}.text-gray-700,.text-slate-700,.text-zinc-700{color:#374151}.text-gray-900,.text-slate-900,.text-zinc-900{color:#111827}
.text-blue-600{color:#2563eb}.text-emerald-600,.text-green-600{color:#059669}.text-red-600,.text-rose-600{color:#dc2626}.text-amber-600{color:#d97706}.text-indigo-600{color:#4f46e5}
.bg-white{background:#ffffff}.bg-gray-50,.bg-slate-50,.bg-zinc-50{background:#f9fafb}.bg-gray-100,.bg-slate-100,.bg-zinc-100{background:#f3f4f6}.bg-gray-900,.bg-slate-900,.bg-zinc-900{background:#111827}.bg-black{background:#09090b}
.bg-blue-50{background:#eff6ff}.bg-blue-600{background:#2563eb}.hover\\:bg-blue-700:hover{background:#1d4ed8}.bg-emerald-50,.bg-green-50{background:#ecfdf5}.bg-emerald-600,.bg-green-600{background:#059669}.bg-red-50{background:#fef2f2}.bg-red-600{background:#dc2626}.bg-indigo-600{background:#4f46e5}.bg-amber-50{background:#fffbeb}
.border{border:1px solid #e5e7eb}.border-b{border-bottom:1px solid #e5e7eb}.border-t{border-top:1px solid #e5e7eb}.border-gray-200,.border-slate-200,.border-zinc-200{border-color:#e5e7eb}.border-gray-300,.border-slate-300{border-color:#d1d5db}
.rounded{border-radius:.25rem}.rounded-md{border-radius:.375rem}.rounded-lg{border-radius:.5rem}.rounded-xl{border-radius:.75rem}.rounded-2xl{border-radius:1rem}.rounded-full{border-radius:9999px}
.shadow-sm{box-shadow:0 1px 2px rgba(0,0,0,.05)}.shadow{box-shadow:0 1px 3px rgba(0,0,0,.1),0 1px 2px rgba(0,0,0,.06)}.shadow-md{box-shadow:0 4px 6px -1px rgba(0,0,0,.1)}.shadow-lg{box-shadow:0 10px 15px -3px rgba(0,0,0,.1)}
.overflow-hidden{overflow:hidden}.overflow-auto{overflow:auto}.overflow-x-auto{overflow-x:auto}.transition,.transition-colors{transition:all .15s ease}.cursor-pointer{cursor:pointer}.select-none{user-select:none}
.digby-err{margin:24px;padding:16px 20px;border:1px solid #fecaca;background:#fef2f2;color:#991b1b;border-radius:10px;font-family:ui-monospace,Menlo,monospace;font-size:13px;white-space:pre-wrap}
`;

const MINI_REACT_RUNTIME = `
(function(){
  var rootEl = document.getElementById('root');
  var rootComponent = null;
  var hookStates = Object.create(null);
  var activeCleanups = Object.create(null);
  var currentScope = 'root';
  var hookCursor = 0;
  var pendingEffects = [];
  var scheduled = false;

  function nextHookKey() {
    return currentScope + '#' + (hookCursor++);
  }

  function Fragment(props) { return props && props.children ? props.children : []; }

  function h(type, props) {
    var children = [];
    for (var i = 2; i < arguments.length; i++) {
      flattenChild(arguments[i], children);
    }
    var p = props ? Object.assign({}, props) : {};
    if (children.length === 1) p.children = children[0];
    else if (children.length > 1) p.children = children;
    return { $$v: 1, type: type, props: p, children: children };
  }

  function flattenChild(c, out) {
    if (c === null || c === undefined || typeof c === 'boolean') return;
    if (Array.isArray(c)) {
      for (var i = 0; i < c.length; i++) flattenChild(c[i], out);
      return;
    }
    out.push(c);
  }

  function scheduleRender() {
    if (scheduled) return;
    scheduled = true;
    Promise.resolve().then(function() {
      scheduled = false;
      renderNow();
    });
  }

  function useState(initial) {
    var idx = nextHookKey();
    if (!(idx in hookStates)) {
      hookStates[idx] = typeof initial === 'function' ? initial() : initial;
    }
    var setState = function(next) {
      var prev = hookStates[idx];
      var val = typeof next === 'function' ? next(prev) : next;
      if (!Object.is(prev, val)) {
        hookStates[idx] = val;
        scheduleRender();
      }
    };
    return [hookStates[idx], setState];
  }

  function useReducer(reducer, initial, initFn) {
    var pair = useState(function() { return initFn ? initFn(initial) : initial; });
    var state = pair[0], setState = pair[1];
    var dispatch = function(action) { setState(function(prev) { return reducer(prev, action); }); };
    return [state, dispatch];
  }

  function useRef(initial) {
    var idx = nextHookKey();
    if (!(idx in hookStates)) hookStates[idx] = { current: initial };
    return hookStates[idx];
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    for (var i = 0; i < next.length; i++) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function useMemo(fn, deps) {
    var idx = nextHookKey();
    var entry = hookStates[idx];
    if (!entry || !deps || depsChanged(entry.deps, deps)) {
      var val = fn();
      hookStates[idx] = { val: val, deps: deps };
      return val;
    }
    return entry.val;
  }

  function useCallback(fn, deps) {
    return useMemo(function() { return fn; }, deps);
  }

  function useEffect(fn, deps) {
    var idx = nextHookKey();
    var entry = hookStates[idx];
    if (!entry || !deps || depsChanged(entry.deps, deps)) {
      pendingEffects.push({ idx: idx, fn: fn, deps: deps });
    }
  }

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var SVG_ATTR_MAP = {
    strokeWidth: 'stroke-width',
    strokeLinecap: 'stroke-linecap',
    strokeLinejoin: 'stroke-linejoin',
    strokeDasharray: 'stroke-dasharray',
    strokeDashoffset: 'stroke-dashoffset',
    strokeOpacity: 'stroke-opacity',
    fillOpacity: 'fill-opacity',
    fillRule: 'fill-rule',
    clipRule: 'clip-rule',
    clipPath: 'clip-path',
    textAnchor: 'text-anchor',
    dominantBaseline: 'dominant-baseline',
    stopColor: 'stop-color',
    stopOpacity: 'stop-opacity',
    fontSize: 'font-size',
    fontWeight: 'font-weight',
  };
  function toDom(node, isSvg, pathPrefix) {
    if (node === null || node === undefined || typeof node === 'boolean') return document.createTextNode('');
    if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node));
    if (Array.isArray(node)) {
      var frag = document.createDocumentFragment();
      for (var i = 0; i < node.length; i++) frag.appendChild(toDom(node[i], isSvg, pathPrefix + '.' + i));
      return frag;
    }
    if (node.$$v !== 1) return document.createTextNode(String(node));
    if (typeof node.type === 'function') {
      var prevScope = currentScope;
      var prevCursor = hookCursor;
      var keyPart = node.props && node.props.key !== undefined ? String(node.props.key) : '';
      currentScope = pathPrefix + ':' + (node.type.name || 'C') + (keyPart ? ':' + keyPart : '');
      hookCursor = 0;
      try {
        return toDom(node.type(node.props || {}), isSvg, currentScope);
      } finally {
        currentScope = prevScope;
        hookCursor = prevCursor;
      }
    }
    var tag = String(node.type);
    var nextSvg = isSvg || tag === 'svg';
    var el = nextSvg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
    var props = node.props || {};
    var keys = Object.keys(props);
    var deferredSelectValue = undefined;
    for (var k = 0; k < keys.length; k++) {
      var name = keys[k];
      var val = props[name];
      if (name === 'children' || name === 'key' || val === undefined || val === null || val === false) continue;
      if (name === 'ref' && typeof val === 'object') { val.current = el; continue; }
      if (name === 'className' || name === 'class') { el.setAttribute('class', String(val)); continue; }
      if (name === 'htmlFor') { el.setAttribute('for', String(val)); continue; }
      if (name === 'style' && typeof val === 'object') {
        Object.keys(val).forEach(function(sk) {
          var sv = val[sk];
          if (sv !== null && sv !== undefined) el.style[sk] = typeof sv === 'number' && !/^(opacity|zIndex|fontWeight|lineHeight|flex|flexGrow|flexShrink|order)$/.test(sk) ? sv + 'px' : String(sv);
        });
        continue;
      }
      if (name.slice(0, 2) === 'on' && typeof val === 'function') {
        var evName = name.slice(2).toLowerCase();
        if (evName === 'change' && (tag === 'input' || tag === 'textarea')) evName = 'input';
        el.addEventListener(evName, val);
        continue;
      }
      if (name === 'value' && ('value' in el)) {
        if (tag === 'select') { deferredSelectValue = String(val); continue; }
        el.value = String(val);
        continue;
      }
      if (name === 'checked' && ('checked' in el)) { el.checked = Boolean(val); continue; }
      var attrName = nextSvg && SVG_ATTR_MAP[name] ? SVG_ATTR_MAP[name] : name;
      if (val === true) el.setAttribute(attrName, '');
      else el.setAttribute(attrName, String(val));
    }
    var ch = node.children || [];
    for (var c = 0; c < ch.length; c++) el.appendChild(toDom(ch[c], nextSvg, pathPrefix + '/' + tag + c));
    // Apply <select value={...}> AFTER <option> children exist so controlled selects keep selection.
    if (deferredSelectValue !== undefined) el.value = deferredSelectValue;
    return el;
  }

  function showError(err) {
    rootEl.innerHTML = '';
    var box = document.createElement('div');
    box.className = 'digby-err';
    box.textContent = 'Preview error: ' + (err && err.message ? err.message : String(err));
    rootEl.appendChild(box);
  }

  function renderNow() {
    if (!rootComponent) return;
    // Preserve focused input identity & caret across re-renders
    var active = document.activeElement;
    var activeIdx = -1;
    var selStart = null, selEnd = null;
    if (active && rootEl.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      var inputs = rootEl.querySelectorAll('input,textarea');
      for (var i = 0; i < inputs.length; i++) { if (inputs[i] === active) { activeIdx = i; break; } }
      try { selStart = active.selectionStart; selEnd = active.selectionEnd; } catch(e) {}
    }
    currentScope = 'root';
    hookCursor = 0;
    pendingEffects = [];
    try {
      var vnode = h(rootComponent, null);
      var dom = toDom(vnode, false, 'root');
      rootEl.innerHTML = '';
      rootEl.appendChild(dom);
      if (activeIdx >= 0) {
        var nextInputs = rootEl.querySelectorAll('input,textarea');
        if (nextInputs[activeIdx]) {
          nextInputs[activeIdx].focus();
          if (selStart !== null && selEnd !== null) {
            try { nextInputs[activeIdx].setSelectionRange(selStart, selEnd); } catch(e) {}
          }
        }
      }
      var effects = pendingEffects.slice();
      for (var e = 0; e < effects.length; e++) {
        var ef = effects[e];
        if (typeof activeCleanups[ef.idx] === 'function') {
          try { activeCleanups[ef.idx](); } catch(_) {}
        }
        var cleanup = ef.fn();
        activeCleanups[ef.idx] = typeof cleanup === 'function' ? cleanup : null;
        hookStates[ef.idx] = { deps: ef.deps };
      }
    } catch (err) {
      showError(err);
    }
  }

  var ReactObj = {
    createElement: h,
    Fragment: Fragment,
    useState: useState,
    useEffect: useEffect,
    useMemo: useMemo,
    useCallback: useCallback,
    useRef: useRef,
    useReducer: useReducer,
  };
  window.React = ReactObj;
  window.__DigbyReact = ReactObj;
  window.h = h;
  window.Fragment = Fragment;
  window.useState = useState;
  window.useEffect = useEffect;
  window.useMemo = useMemo;
  window.useCallback = useCallback;
  window.useRef = useRef;
  window.useReducer = useReducer;

  // Lightweight inline SVG icon proxy with real paths for common lucide-react icons
  var ICON_PATHS = {
    Check: 'M20 6 9 17l-5-5',
    X: 'M18 6 6 18M6 6l12 12',
    Plus: 'M12 5v14M5 12h14',
    Minus: 'M5 12h14',
    Search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM21 21l-4.3-4.3',
    ChevronRight: 'm9 18 6-6-6-6',
    ChevronDown: 'm6 9 6 6 6-6',
    ChevronLeft: 'm15 18-6-6 6-6',
    ArrowRight: 'M5 12h14M12 5l7 7-7 7',
    Trash2: 'M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
    Play: 'm6 3 14 9-14 9V3Z',
    Pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
    RefreshCw: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5',
    Download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
    Copy: 'M8 8h12v12H8zM4 16V4h12',
    Star: 'm12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z',
    AlertTriangle: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3ZM12 9v4M12 17h.01',
    TrendingUp: 'm22 7-8.5 8.5-5-5L2 17M16 7h6v6',
  };
  window.__DigbyIcons = new Proxy({}, {
    get: function(_t, name) {
      return function Icon(props) {
        var cls = (props && props.className) ? props.className : '';
        var sz = (props && props.size) ? props.size : 16;
        var d = ICON_PATHS[String(name)];
        return h('svg', {
          width: sz, height: sz, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
          className: cls, 'aria-label': String(name),
        }, d ? h('path', { d: d }) : h('circle', { cx: 12, cy: 12, r: 9 }));
      };
    }
  });

  window.addEventListener('error', function(ev) {
    showError(ev && ev.error ? ev.error : (ev && ev.message ? ev.message : 'Uncaught script error'));
  });
  window.addEventListener('unhandledrejection', function(ev) {
    showError(ev && ev.reason ? ev.reason : 'Unhandled promise rejection');
  });

  window.__DigbyMount = function(comp) {
    if (typeof comp !== 'function') {
      showError('No React component was exported. Export a default function component (e.g. export default function App() { ... }).');
      return;
    }
    rootComponent = comp;
    renderNow();
  };
  window.__DigbyShowError = showError;
})();
`;

function escapeScriptClose(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script');
}

/**
 * Compile React / JSX / TSX artifact source into a self-contained HTML string
 * ready for `HtmlCanvasPreview`'s strict `sandbox="allow-scripts"` iframe.
 */
export function buildReactCanvasHtml(source: string, title = 'React Preview'): string {
  const safeTitle = String(title || 'React Preview')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const transpiled = transpileJsxToJs(source);
  // Detect fallback top-level component name if the user omitted `export default`
  const fallbackMatch = /\b(?:function|const|let)\s+([A-Z][A-Za-z0-9_]*)\b/.exec(transpiled);
  const fallbackIdent = fallbackMatch ? fallbackMatch[1] : '';

  const runner = `
try {
${escapeScriptClose(transpiled)}
  var __target = typeof __DigbyDefaultExport !== 'undefined'
    ? __DigbyDefaultExport
    : (typeof App !== 'undefined' ? App : ${fallbackIdent ? `(typeof ${fallbackIdent} !== 'undefined' ? ${fallbackIdent} : null)` : 'null'});
  window.__DigbyMount(__target);
} catch (err) {
  window.__DigbyShowError(err);
}
`;

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title><style>${SELF_HOSTED_UTILITY_CSS}</style></head>
<body><div id="root"></div><script>${MINI_REACT_RUNTIME}</script><script>${runner}</script></body></html>`;
}
