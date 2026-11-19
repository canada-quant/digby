/**
 * ENG-5 — a minimal TOML reader for Harbor `task.toml` files (a pure leaf).
 *
 * WHY A MINIMAL PARSER. The backend has no TOML dependency and a task.toml is
 * small and regular (Terminal-Bench 2.x / Harbor schema 1.x). This reads the
 * subset those files use — `[table]` and `[[array.of.tables]]` headers (dotted,
 * bare or quoted keys), `key = value` and dotted keys, basic / literal /
 * multi-line strings, integers and floats (with `_` separators, `inf` / `nan`),
 * booleans, arrays (multi-line, trailing comma, comments inside) and inline
 * tables — and REFUSES what it does not understand (dates and times, a
 * duplicate key, re-opening a table) with the line number instead of guessing.
 * Nothing it reads is ever executed.
 */

export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export interface TomlTable { [key: string]: TomlValue }

export class TomlError extends Error {
  constructor(message: string, readonly line: number) {
    super(`TOML line ${line}: ${message}`);
    this.name = 'TomlError';
  }
}

const BARE_KEY = /[A-Za-z0-9_-]/;

function isTable(v: unknown): v is TomlTable {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

class Parser {
  private i = 0;
  private line = 1;
  private readonly root: TomlTable = {};
  private current: TomlTable = this.root;
  /** Tables opened by a [header] (re-opening one is an error) or closed for extension (inline tables). */
  private readonly sealed = new WeakSet<object>();
  private readonly headered = new WeakSet<object>();

  constructor(private readonly src: string) {}

  parse(): TomlTable {
    for (;;) {
      this.skipBlank(true);
      if (this.eof()) break;
      if (this.peek() === '[') this.header();
      else this.keyValue(this.current);
      this.endOfLine();
    }
    return this.root;
  }

  private fail(msg: string): never { throw new TomlError(msg, this.line); }
  private eof(): boolean { return this.i >= this.src.length; }
  private peek(off = 0): string { return this.src[this.i + off] ?? ''; }
  private next(): string {
    const c = this.src[this.i++] ?? '';
    if (c === '\n') this.line += 1;
    return c;
  }
  private startsWith(s: string): boolean { return this.src.startsWith(s, this.i); }

  /** Spaces/tabs, comments and (when allowed) newlines. */
  private skipBlank(newlines: boolean): void {
    while (!this.eof()) {
      const c = this.peek();
      if (c === ' ' || c === '\t' || c === '\r') { this.i += 1; continue; }
      if (c === '#') { while (!this.eof() && this.peek() !== '\n') this.i += 1; continue; }
      if (c === '\n' && newlines) { this.next(); continue; }
      break;
    }
  }

  private endOfLine(): void {
    this.skipBlank(false);
    if (this.eof()) return;
    if (this.peek() !== '\n') this.fail(`unexpected ${JSON.stringify(this.peek())} after a value (one key = value per line)`);
    this.next();
  }

  private key(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.skipBlank(false);
      const c = this.peek();
      if (c === '"') parts.push(this.basicString());
      else if (c === "'") parts.push(this.literalString());
      else if (BARE_KEY.test(c)) {
        let k = '';
        while (!this.eof() && BARE_KEY.test(this.peek())) k += this.next();
        parts.push(k);
      } else this.fail(`expected a key, found ${JSON.stringify(c || 'end of file')}`);
      this.skipBlank(false);
      if (this.peek() === '.') { this.i += 1; continue; }
      return parts;
    }
  }

  /** Walk / create the intermediate tables of a dotted path (an array of tables resolves to its last element). */
  private descend(from: TomlTable, parts: string[], forHeader: boolean): TomlTable {
    let t = from;
    for (const p of parts) {
      const v = t[p];
      if (v === undefined) {
        const n: TomlTable = {};
        t[p] = n;
        t = n;
      } else if (Array.isArray(v)) {
        const last = v[v.length - 1];
        if (!forHeader || !isTable(last)) this.fail(`key "${p}" is an array, not a table`);
        t = last as TomlTable;
      } else if (isTable(v)) {
        if (this.sealed.has(v)) this.fail(`table "${p}" was defined inline and cannot be extended`);
        t = v;
      } else {
        this.fail(`key "${p}" is a value, not a table`);
      }
    }
    return t;
  }

  private header(): void {
    this.next(); // [
    const array = this.peek() === '[';
    if (array) this.next();
    const parts = this.key();
    if (this.next() !== ']' || (array && this.next() !== ']')) this.fail(`unterminated ${array ? '[[array]]' : '[table]'} header`);
    const parent = this.descend(this.root, parts.slice(0, -1), true);
    const last = parts[parts.length - 1];
    const existing = parent[last];
    if (array) {
      if (existing === undefined) parent[last] = [];
      else if (!Array.isArray(existing)) this.fail(`[[${parts.join('.')}]] redefines a non-array key`);
      const t: TomlTable = {};
      (parent[last] as TomlValue[]).push(t);
      this.headered.add(t);
      this.current = t;
      return;
    }
    if (existing === undefined) {
      const t: TomlTable = {};
      parent[last] = t;
      this.headered.add(t);
      this.current = t;
      return;
    }
    if (!isTable(existing) || this.headered.has(existing) || this.sealed.has(existing)) this.fail(`table [${parts.join('.')}] is defined twice`);
    this.headered.add(existing);
    this.current = existing;
  }

  private keyValue(into: TomlTable): void {
    const parts = this.key();
    this.skipBlank(false);
    if (this.next() !== '=') this.fail(`expected "=" after key "${parts.join('.')}"`);
    this.skipBlank(false);
    const value = this.value();
    const t = this.descend(into, parts.slice(0, -1), false);
    const last = parts[parts.length - 1];
    if (t[last] !== undefined) this.fail(`duplicate key "${parts.join('.')}"`);
    t[last] = value;
  }

  private value(): TomlValue {
    const c = this.peek();
    if (c === '"') return this.startsWith('"""') ? this.multiBasic() : this.basicString();
    if (c === "'") return this.startsWith("'''") ? this.multiLiteral() : this.literalString();
    if (c === '[') return this.array();
    if (c === '{') return this.inlineTable();
    if (this.startsWith('true') && !BARE_KEY.test(this.peek(4))) { this.i += 4; return true; }
    if (this.startsWith('false') && !BARE_KEY.test(this.peek(5))) { this.i += 5; return false; }
    return this.number();
  }

  private number(): number {
    let tok = '';
    while (!this.eof() && /[0-9A-Za-z_+.:-]/.test(this.peek())) tok += this.next();
    if (!tok) this.fail(`expected a value, found ${JSON.stringify(this.peek() || 'end of file')}`);
    if (/^\d{4}-\d{2}-\d{2}|^\d{2}:\d{2}/.test(tok)) this.fail(`dates and times are not supported (${tok})`);
    if (/^[+-]?inf$/.test(tok)) return tok.startsWith('-') ? -Infinity : Infinity;
    if (/^[+-]?nan$/.test(tok)) return NaN;
    const clean = tok.replace(/_/g, '');
    if (/^[+-]?\d+$/.test(clean)) return Number(clean);
    if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(clean)) return Number(clean);
    if (/^0x[0-9a-fA-F]+$/.test(clean)) return parseInt(clean.slice(2), 16);
    if (/^0o[0-7]+$/.test(clean)) return parseInt(clean.slice(2), 8);
    if (/^0b[01]+$/.test(clean)) return parseInt(clean.slice(2), 2);
    return this.fail(`unsupported value ${JSON.stringify(tok)}`);
  }

  private escape(): string {
    const c = this.next();
    switch (c) {
      case '"': return '"';
      case '\\': return '\\';
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case 'e': return '\x1b';
      case 'u': case 'U': {
        const n = c === 'u' ? 4 : 8;
        const hex = this.src.slice(this.i, this.i + n);
        if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(hex)) this.fail('bad unicode escape');
        this.i += n;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      default: return this.fail(`bad escape \\${c}`);
    }
  }

  private basicString(): string {
    this.next(); // "
    let out = '';
    for (;;) {
      if (this.eof() || this.peek() === '\n') this.fail('unterminated string');
      const c = this.next();
      if (c === '"') return out;
      out += c === '\\' ? this.escape() : c;
    }
  }

  private literalString(): string {
    this.next(); // '
    let out = '';
    for (;;) {
      if (this.eof() || this.peek() === '\n') this.fail('unterminated string');
      const c = this.next();
      if (c === "'") return out;
      out += c;
    }
  }

  private multiBasic(): string {
    this.i += 3;
    if (this.peek() === '\r') this.i += 1;
    if (this.peek() === '\n') this.next();
    let out = '';
    for (;;) {
      if (this.eof()) this.fail('unterminated multi-line string');
      if (this.startsWith('"""')) {
        this.i += 3;
        // Up to two quotes right before the closing delimiter belong to the string.
        for (let q = 0; q < 2 && this.peek() === '"'; q += 1) { out += '"'; this.i += 1; }
        return out;
      }
      const c = this.next();
      if (c === '\\') {
        // Line-ending backslash: trim the newline and the following whitespace.
        if (/[ \t\r\n]/.test(this.peek())) {
          let j = this.i;
          while (/[ \t\r]/.test(this.src[j] ?? '')) j += 1;
          if (this.src[j] === '\n') {
            while (/[ \t\r\n]/.test(this.peek())) this.next();
            continue;
          }
        }
        out += this.escape();
      } else out += c;
    }
  }

  private multiLiteral(): string {
    this.i += 3;
    if (this.peek() === '\r') this.i += 1;
    if (this.peek() === '\n') this.next();
    let out = '';
    for (;;) {
      if (this.eof()) this.fail('unterminated multi-line string');
      if (this.startsWith("'''")) {
        this.i += 3;
        for (let q = 0; q < 2 && this.peek() === "'"; q += 1) { out += "'"; this.i += 1; }
        return out;
      }
      out += this.next();
    }
  }

  private array(): TomlValue[] {
    this.next(); // [
    const out: TomlValue[] = [];
    for (;;) {
      this.skipBlank(true);
      if (this.peek() === ']') { this.next(); return out; }
      out.push(this.value());
      this.skipBlank(true);
      const c = this.next();
      if (c === ']') return out;
      if (c !== ',') this.fail(`expected "," or "]" in an array, found ${JSON.stringify(c || 'end of file')}`);
    }
  }

  private inlineTable(): TomlTable {
    this.next(); // {
    const t: TomlTable = {};
    this.skipBlank(false);
    if (this.peek() === '}') { this.next(); this.sealed.add(t); return t; }
    for (;;) {
      this.skipBlank(false);
      this.keyValue(t);
      this.skipBlank(false);
      const c = this.next();
      if (c === '}') { this.sealed.add(t); return t; }
      if (c !== ',') this.fail(`expected "," or "}" in an inline table, found ${JSON.stringify(c || 'end of file')}`);
    }
  }
}

/** Parse a TOML document (the subset above). Throws TomlError with a line number. */
export function parseToml(src: string): TomlTable {
  return new Parser(String(src ?? '').replace(/^﻿/, '')).parse();
}

/** Read `a.b.c` from a parsed table (undefined when any part is missing). */
export function tomlGet(t: TomlTable, path: string): TomlValue | undefined {
  let v: TomlValue | undefined = t;
  for (const p of path.split('.')) {
    if (!isTable(v)) return undefined;
    v = (v as TomlTable)[p];
  }
  return v;
}
