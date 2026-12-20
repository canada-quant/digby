/**
 * Tolerant JSON parsing of model answers (moved out of memory-audit.ts 2026-10-20 so pure leaves —
 * memory/state-ops.ts — can use it without pulling in the telemetry sink; memory-audit re-exports
 * both, so every existing import keeps working). No imports.
 */
/**
 * Parse a model's JSON answer tolerantly: strips ```json fences and takes the
 * outermost {...} (a reasoning preamble or a labelled fence used to fail the
 * whole extraction). Returns null when nothing parses — callers record a
 * `parse_error` outcome instead of silently keeping the fallback. The 2026-09-22
 * coding-project dream had failed every night for two nights this way: a 600-token
 * budget truncated the pretty-printed JSON, JSON.parse threw, `{}` came back and
 * the "returned empty — keeping existing memory" warning was the only trace.
 */
/**
 * Extract the first balanced `{...}` slice starting at the first `{` while
 * respecting JSON string literals and escapes. Prevents an extra trailing `}`
 * (or trailing prose containing `}`) from poisoning `lastIndexOf('}')`.
 */
function extractBalancedObject(raw: string): string | null {
  const start = raw.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < raw.length; i++) {
    const c = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Deterministic, bounded JSON syntax repair for well-known LLM output quirks
 * (observed on DeepSeek V4.1 Flash `finish=stop` extraction calls in prod):
 *  1. Extra trailing `}` (balanced outer object extraction).
 *  2. Raw unescaped control chars (`\n`, `\r`, `\t`) inside quoted strings.
 *  3. Trailing commas before `}` or `]`.
 *  4. Set-style bare string elements inside object maps (e.g.
 *     `{"confirmedFacts": {"F24: user question: ..."}}` emitted without a
 *     `":"` separator → converted to `{"F24": "user question: ..."}`).
 *  5. Unescaped interior double quotes inside string values.
 *
 * Strictly a fallback: `parseModelJson` always tries strict `JSON.parse` first.
 */
export function repairModelJson(raw: string): string {
  const base = extractBalancedObject(raw) ?? (() => {
    const a = raw.indexOf('{');
    const b = raw.lastIndexOf('}');
    return a >= 0 && b > a ? raw.slice(a, b + 1) : raw;
  })();

  // Pass 1: escape raw control chars & obvious unescaped interior `"` inside strings.
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < base.length; i++) {
    const c = base[i];
    if (inStr) {
      if (esc) {
        out += c;
        esc = false;
        continue;
      }
      if (c === '\\') {
        out += c;
        esc = true;
        continue;
      }
      if (c === '\n') { out += '\\n'; continue; }
      if (c === '\r') { out += '\\r'; continue; }
      if (c === '\t') { out += '\\t'; continue; }
      if (c.charCodeAt(0) < 0x20) { out += ' '; continue; }
      if (c === '"') {
        // Peek ahead past whitespace: a valid closing quote in JSON is followed
        // by `,`, `:`, `}`, `]`, or end-of-input. Anything else is an unescaped
        // interior quote inside a string literal.
        let j = i + 1;
        while (j < base.length && /\s/.test(base[j])) j++;
        const next = j < base.length ? base[j] : '';
        if (!next || next === ',' || next === ':' || next === '}' || next === ']') {
          inStr = false;
          out += '"';
        } else {
          out += '\\"';
        }
        continue;
      }
      out += c;
      continue;
    }
    if (c === '"') inStr = true;
    out += c;
  }

  // Pass 2: remove trailing commas before `}` or `]` outside strings.
  let noTrailing = '';
  inStr = false;
  esc = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (inStr) {
      noTrailing += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; noTrailing += c; continue; }
    if (c === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    noTrailing += c;
  }

  // Pass 3: fix object map entries missing a `:` value (e.g. `{"F24: text"}` → `{"F24": "text"}`).
  // Tracks container stack (`{` vs `[`) so array elements are never touched.
  const stack: Array<'{' | '['> = [];
  let expectKeyOrClose = false;
  let fixed = '';
  for (let i = 0; i < noTrailing.length; i++) {
    const c = noTrailing[i];
    if (/\s/.test(c)) { fixed += c; continue; }
    if (c === '{') {
      stack.push('{');
      expectKeyOrClose = true;
      fixed += c;
      continue;
    }
    if (c === '[') {
      stack.push('[');
      expectKeyOrClose = false;
      fixed += c;
      continue;
    }
    if (c === '}' || c === ']') {
      stack.pop();
      expectKeyOrClose = false;
      fixed += c;
      continue;
    }
    if (c === ',') {
      expectKeyOrClose = stack[stack.length - 1] === '{';
      fixed += c;
      continue;
    }
    if (c === ':') {
      expectKeyOrClose = false;
      fixed += c;
      continue;
    }
    if (c === '"') {
      // Read full string token
      let end = i + 1;
      let sEsc = false;
      while (end < noTrailing.length) {
        const ch = noTrailing[end];
        if (sEsc) sEsc = false;
        else if (ch === '\\') sEsc = true;
        else if (ch === '"') break;
        end++;
      }
      const token = noTrailing.slice(i, end + 1);
      if (stack[stack.length - 1] === '{' && expectKeyOrClose) {
        let j = end + 1;
        while (j < noTrailing.length && /\s/.test(noTrailing[j])) j++;
        const next = noTrailing[j];
        if (next === ',' || next === '}') {
          // Bare string inside an object map (no `:` after it): split on first `:` inside the string
          const inner = token.slice(1, -1);
          const colonIdx = inner.indexOf(':');
          if (colonIdx > 0 && colonIdx < inner.length - 1) {
            const k = inner.slice(0, colonIdx).trim();
            const v = inner.slice(colonIdx + 1).trim();
            // Avoid generating invalid escaped-quote JSON when `k` ends with an odd count of backslashes.
            const trailingSlashes = (k.match(/\\+$/)?.[0].length ?? 0);
            if (trailingSlashes % 2 === 1) {
              fixed += `${token}: ""`;
            } else {
              fixed += `"${k}": "${v}"`;
            }
          } else {
            fixed += `${token}: ""`;
          }
          expectKeyOrClose = false;
          i = end;
          continue;
        }
      }
      fixed += token;
      i = end;
      continue;
    }
    fixed += c;
  }

  return fixed;
}

export function parseModelJson<T = any>(text: unknown): T | null {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  // Try raw JSON FIRST so valid JSON containing fenced code blocks inside string values is never corrupted.
  try { return JSON.parse(trimmed) as T; } catch { /* fall through */ }
  const raw = trimmed.replace(/^```(?:[a-zA-Z0-9_-]+)?\r?\n?/, '').replace(/\r?\n?```$/, '').trim();
  if (!raw) return null;
  if (raw !== trimmed) {
    try { return JSON.parse(raw) as T; } catch { /* fall through */ }
  }
  const balanced = extractBalancedObject(raw);
  if (balanced) { try { return JSON.parse(balanced) as T; } catch { /* fall through */ } }
  const a = raw.indexOf('{'); const b = raw.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(raw.slice(a, b + 1)) as T; } catch { /* fall through */ } }
  const repaired = repairModelJson(raw);
  if (repaired && repaired !== raw) {
    try { return JSON.parse(repaired) as T; } catch { /* fall through */ }
  }
  return null;
}

/** True when a salvaged nested object contains at least one non-empty leaf value
 *  (so empty shells like `{"add":{}}` or `{"add":{"recentDecisions":[]}}` are not
 *  mistaken for recovered content). */
function hasSalvagedContent(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (typeof v === 'number' || typeof v === 'boolean') return true;
  if (Array.isArray(v)) return v.some(hasSalvagedContent);
  if (typeof v === 'object') return Object.values(v as Record<string, unknown>).some(hasSalvagedContent);
  return false;
}

/**
 * Salvage a TRUNCATED JSON object (output-budget or premature-stop cut — the
 * memory-extraction parse_error class of firing 91, f171, and Wave-6 P2A):
 *
 *   1. First tries cutting at the last depth-1 comma (outside strings) and
 *      closing `}` — keeps every COMPLETE top-level field and drops the cut
 *      field cleanly (preserving the f171 flat-object and state-ops depth-1
 *      contract verbatim).
 *   2. When there is NO depth-1 comma (the cut landed inside the FIRST
 *      top-level group, e.g. state-ops `{"add":{"recentDecisions":["a","b","trunc`
 *      or `{"put":{"confirmedFacts":{"k1":"v1","k2":"trunc`), falls back to
 *      stack-aware multi-depth salvage: cuts at the latest safe comma inside
 *      open `{`/`[` containers, closes every open container in reverse stack
 *      order, and accepts the result only if it parses as a plain object with
 *      at least one complete non-empty leaf. Never invents partial strings.
 *
 * Returns null when the text is already balanced (parseModelJson territory),
 * when zero complete entries exist before the cut, or when the cut text still
 * does not parse.
 */
export function salvageTruncatedJson<T = any>(text: unknown): T | null {
  const raw = String(text ?? '').trim().replace(/\r?\n?```\s*$/, '').trim();
  const start = raw.indexOf('{');
  if (start < 0) return null;
  const s = raw.slice(start);
  let depth = 0;
  let inStr = false;
  let esc = false;
  let lastCut = -1;
  const stack: Array<'{' | '['> = [];
  const MAX_NESTED_CUTS = 32;
  const nestedCuts: Array<{ cut: number; closers: string }> = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{' || c === '[') {
      depth++;
      stack.push(c);
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth < 0) return null;
      if (stack.length > 0) stack.pop();
    } else if (c === ',') {
      if (depth === 1) {
        lastCut = i;
      } else if (depth >= 2 && stack.length === depth) {
        let closers = '';
        for (let k = stack.length - 1; k >= 0; k--) {
          closers += stack[k] === '{' ? '}' : ']';
        }
        if (nestedCuts.length >= MAX_NESTED_CUTS) nestedCuts.shift();
        nestedCuts.push({ cut: i, closers });
      }
    }
  }
  if (!inStr && depth <= 0) return null; // balanced — parseModelJson handles (or already did)
  // Step 1: depth-1 cut (preserves f171 & state-ops multi-group behavior, requiring real content).
  if (lastCut >= 0) {
    try {
      const parsed = JSON.parse(s.slice(0, lastCut) + '}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && hasSalvagedContent(parsed)) {
        return parsed as T;
      }
    } catch { /* fall through */ }
  }
  // Step 2: Wave-6 P2A stack-aware multi-depth salvage when truncated inside the
  // first top-level group (try latest complete element/entry boundary first, bounded to 32).
  for (let idx = nestedCuts.length - 1; idx >= 0; idx--) {
    const { cut, closers } = nestedCuts[idx];
    try {
      const parsed = JSON.parse(s.slice(0, cut) + closers);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && hasSalvagedContent(parsed)) {
        return parsed as T;
      }
    } catch { /* try an earlier boundary */ }
  }
  return null;
}
