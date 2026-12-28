/**
 * Obsidian-native Markdown parser, renderer, and `[[wikilink]]` / `#tag` extractor.
 *
 * Pure leaf (zero DB/FS imports) so both backend sync and tests exercise the
 * exact same YAML frontmatter + wikilink + deterministic content-hash logic.
 *
 * Guarantees:
 *   - Round-trips user-authored custom YAML frontmatter properties untouched;
 *   - Embeds deterministic Digby sync metadata (`digby_id`, `digby_kind`,
 *     `digby_updated_at`, `digby_hash`) cleanly in YAML frontmatter;
 *   - Strips NUL bytes (`\u0000`) cleanly for Postgres safety;
 *   - Extracts `[[Target]]`, `[[Target|Alias]]`, `[[Target#Heading]]` wikilinks
 *     and inline `#tags` outside fenced code blocks.
 */

import { createHash } from 'crypto';

export interface ParsedObsidianDoc {
  title: string;
  body: string;
  frontmatter: Record<string, unknown>;
  tags: string[];
  wikilinks: string[];
  digbyId: string | null;
  digbyKind: 'note' | 'memory' | null;
  digbyHash: string | null;
  pinned: boolean;
  folder: string | null;
}

export interface RenderObsidianNoteInput {
  id: string;
  title: string;
  body: string;
  folder?: string | null;
  tags?: readonly string[];
  pinned?: boolean;
  updatedAt?: string | Date;
  kind?: 'note' | 'memory';
  extraFrontmatter?: Record<string, unknown>;
}

const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\r\n]+`/g;
const WIKILINK_RE = /\[\[([^\[\]\r\n]+)\]\]/g;
const INLINE_TAG_RE = /(?:^|[\s(])#([a-zA-Z][a-zA-Z0-9_/-]{0,47})\b/g;

/** Strip NUL bytes cleanly. Pure. */
export function stripNul(s: unknown): string {
  return String(s ?? '').replace(/\u0000/g, '');
}

/** Deterministic SHA-256 content hash over canonical (title, folder, tags, body) for 3-way sync. Pure. */
export function computeObsidianContentHash(input: {
  title: string;
  body: string;
  folder?: string | null;
  tags?: readonly string[];
  pinned?: boolean;
}): string {
  const canonical = JSON.stringify({
    title: stripNul(input.title).trim(),
    body: stripNul(input.body).replace(/\r\n/g, '\n').trimEnd(),
    folder: input.folder ? stripNul(input.folder).trim() : null,
    tags: [...new Set((input.tags ?? []).map((t) => stripNul(t).trim().toLowerCase()).filter(Boolean))].sort(),
    pinned: input.pinned === true,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

/** Safe filesystem filename slug from a note title. Pure. */
export function slugifyObsidianFilename(title: string): string {
  const cleaned = stripNul(title)
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'Untitled';
  return cleaned;
}

/** Extract deduplicated `[[Target]]` wikilink targets outside code spans/fences. Pure. */
export function extractWikilinks(markdown: string): string[] {
  const stripped = stripNul(markdown).replace(FENCED_CODE_RE, ' ');
  const out: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  WIKILINK_RE.lastIndex = 0;
  while ((m = WIKILINK_RE.exec(stripped)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    // Strip alias `[[Target|Alias]]` and heading/block `[[Target#Heading]]`
    const target = raw.split('|')[0].split('#')[0].trim();
    if (!target || seen.has(target.toLowerCase())) continue;
    seen.add(target.toLowerCase());
    out.push(target.slice(0, 160));
    if (out.length >= 200) break;
  }
  return out;
}

/** Extract deduplicated inline `#tags` outside code spans/fences. Pure. */
export function extractInlineTags(markdown: string): string[] {
  const stripped = stripNul(markdown).replace(FENCED_CODE_RE, ' ');
  const out: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  INLINE_TAG_RE.lastIndex = 0;
  while ((m = INLINE_TAG_RE.exec(stripped)) !== null) {
    const tag = m[1].trim().toLowerCase();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag.slice(0, 48));
    if (out.length >= 50) break;
  }
  return out;
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return s;
}

function formatYamlScalar(value: unknown): string {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const s = stripNul(value).replace(/\r?\n/g, ' ').trim();
  if (
    s.length > 0 &&
    /^[a-zA-Z0-9._/ -]+$/.test(s) &&
    !/^(true|false|null|yes|no)$/i.test(s) &&
    !/^[-?:,\[\]{}#&*!|>'"%@` ]/.test(s)
  ) {
    return s;
  }
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const FORBIDDEN_YAML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Parse simple YAML frontmatter (scalars + flat string lists) without external deps. Pure. */
export function splitFrontmatter(markdown: string): { frontmatter: Record<string, unknown>; body: string } {
  const normalized = stripNul(markdown).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: Object.create(null), body: normalized };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { frontmatter: Object.create(null), body: normalized };
  }
  const afterClose = normalized.slice(endIdx + 4);
  if (afterClose.length > 0 && !afterClose.startsWith('\n')) {
    return { frontmatter: Object.create(null), body: normalized };
  }

  const yamlBlock = normalized.slice(4, endIdx);
  const body = afterClose.startsWith('\n') ? afterClose.slice(1).replace(/^\n+/, '') : '';
  const fm: Record<string, unknown> = Object.create(null);
  const lines = yamlBlock.split('\n');
  let activeListKey: string | null = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const listItem = /^\s+-\s+(.*)$/.exec(line);
    if (listItem && activeListKey) {
      const arr = Array.isArray(fm[activeListKey]) ? (fm[activeListKey] as string[]) : [];
      arr.push(unquoteYamlScalar(listItem[1]));
      fm[activeListKey] = arr;
      continue;
    }
    activeListKey = null;
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    if (FORBIDDEN_YAML_KEYS.has(key.toLowerCase())) continue;
    const val = kv[2].trim();
    if (!val) {
      fm[key] = [];
      activeListKey = key;
      continue;
    }
    if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      fm[key] = inner ? inner.split(',').map((item) => unquoteYamlScalar(item)).filter(Boolean) : [];
    } else if (val === 'true') {
      fm[key] = true;
    } else if (val === 'false') {
      fm[key] = false;
    } else if (val === 'null' || val === '~') {
      fm[key] = null;
    } else {
      fm[key] = unquoteYamlScalar(val);
    }
  }
  return { frontmatter: fm, body };
}

/** Parse an Obsidian Markdown note into structured Digby note fields. Pure. */
export function parseObsidianMarkdown(markdown: string, fallbackTitle: string): ParsedObsidianDoc {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const fmTitle = typeof frontmatter.title === 'string' && frontmatter.title.trim() ? frontmatter.title.trim() : null;
  const h1Match = /^#\s+(.+)$/m.exec(body);
  const title = (fmTitle || (h1Match ? h1Match[1].trim() : '') || fallbackTitle || 'Untitled').slice(0, 200);

  const fmTags = Array.isArray(frontmatter.tags)
    ? frontmatter.tags.map((t) => stripNul(t).replace(/^#/, '').trim().toLowerCase()).filter(Boolean)
    : typeof frontmatter.tags === 'string'
      ? frontmatter.tags.split(/[,\s]+/).map((t) => t.replace(/^#/, '').trim().toLowerCase()).filter(Boolean)
      : [];
  const inlineTags = extractInlineTags(body);
  const tags = [...new Set([...fmTags, ...inlineTags])].slice(0, 20);
  const wikilinks = extractWikilinks(body);

  const digbyId = typeof frontmatter.digby_id === 'string' && frontmatter.digby_id.trim()
    ? frontmatter.digby_id.trim()
    : null;
  const digbyKind = frontmatter.digby_kind === 'memory'
    ? 'memory'
    : frontmatter.digby_kind === 'note'
      ? 'note'
      : null;
  const digbyHash = typeof frontmatter.digby_hash === 'string' && frontmatter.digby_hash.trim()
    ? frontmatter.digby_hash.trim()
    : null;
  const folder = typeof frontmatter.folder === 'string' && frontmatter.folder.trim()
    ? frontmatter.folder.trim().slice(0, 120)
    : null;

  return {
    title,
    body: body.trimEnd(),
    frontmatter,
    tags,
    wikilinks,
    digbyId,
    digbyKind,
    digbyHash,
    pinned: frontmatter.pinned === true,
    folder,
  };
}

/** Render a Digby Note or Memory summary into Obsidian-native Markdown with YAML frontmatter. Pure. */
export function renderObsidianNote(input: RenderObsidianNoteInput): { markdown: string; hash: string } {
  const tags = [...new Set((input.tags ?? []).map((t) => stripNul(t).replace(/^#/, '').trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  const cleanTitle = stripNul(input.title).trim() || 'Untitled';
  const cleanBody = stripNul(input.body).replace(/\r\n/g, '\n').trimEnd();
  const cleanFolder = input.folder ? stripNul(input.folder).trim().slice(0, 120) : null;
  const hash = computeObsidianContentHash({
    title: cleanTitle,
    body: cleanBody,
    folder: cleanFolder,
    tags,
    pinned: input.pinned === true,
  });
  const updatedIso = input.updatedAt instanceof Date
    ? input.updatedAt.toISOString()
    : typeof input.updatedAt === 'string' && input.updatedAt
      ? input.updatedAt
      : new Date().toISOString();

  const reserved = new Set(['title', 'folder', 'tags', 'pinned', 'digby_id', 'digby_kind', 'digby_updated_at', 'digby_hash']);
  const lines: string[] = ['---'];
  lines.push(`title: ${formatYamlScalar(cleanTitle)}`);
  if (cleanFolder) lines.push(`folder: ${formatYamlScalar(cleanFolder)}`);
  if (tags.length > 0) {
    lines.push('tags:');
    for (const tag of tags) lines.push(`  - ${formatYamlScalar(tag)}`);
  }
  if (input.pinned) lines.push('pinned: true');
  lines.push(`digby_id: ${formatYamlScalar(input.id)}`);
  lines.push(`digby_kind: ${input.kind ?? 'note'}`);
  lines.push(`digby_updated_at: ${formatYamlScalar(updatedIso)}`);
  lines.push(`digby_hash: ${hash}`);

  if (input.extraFrontmatter) {
    for (const [k, v] of Object.entries(input.extraFrontmatter)) {
      if (reserved.has(k) || !/^[a-zA-Z0-9_-]+$/.test(k)) continue;
      if (Array.isArray(v)) {
        lines.push(`${k}:`);
        for (const item of v) lines.push(`  - ${formatYamlScalar(item)}`);
      } else if (v !== undefined) {
        lines.push(`${k}: ${v === null ? 'null' : formatYamlScalar(v)}`);
      }
    }
  }
  lines.push('---', '');
  lines.push(cleanBody, '');

  return { markdown: lines.join('\n'), hash };
}

const DIGBY_STAMP_KEY_RE = /^(?:digby_id|digby_kind|digby_updated_at|digby_hash):/;

/**
 * Splice Digby sync stamp fields (`digby_id`, `digby_kind`, `digby_updated_at`,
 * `digby_hash`) into an existing Markdown file's raw YAML frontmatter WITHOUT
 * re-rendering or destroying block scalars, nested maps, comments, custom key
 * syntax, or body formatting. Pure.
 */
export function stampDigbyFrontmatter(
  rawMarkdown: string,
  fields: {
    id: string;
    kind?: 'note' | 'memory';
    updatedAt?: Date | string;
    hash: string;
  },
): string {
  const eol = rawMarkdown.includes('\r\n') ? '\r\n' : '\n';
  const updatedIso = fields.updatedAt instanceof Date
    ? fields.updatedAt.toISOString()
    : typeof fields.updatedAt === 'string' && fields.updatedAt
      ? fields.updatedAt
      : new Date().toISOString();
  const stampLines = [
    `digby_id: ${formatYamlScalar(fields.id)}`,
    `digby_kind: ${fields.kind ?? 'note'}`,
    `digby_updated_at: ${formatYamlScalar(updatedIso)}`,
    `digby_hash: ${fields.hash}`,
  ];

  const normalized = stripNul(rawMarkdown).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4);
    if (endIdx >= 0) {
      const afterClose = normalized.slice(endIdx + 4);
      if (afterClose.length === 0 || afterClose.startsWith('\n')) {
        const yamlBlock = normalized.slice(4, endIdx);
        const preservedLines = yamlBlock
          .split('\n')
          .filter((line) => !DIGBY_STAMP_KEY_RE.test(line));
        const nextYaml = [...preservedLines, ...stampLines].join('\n');
        const rebuilt = `---\n${nextYaml}\n---${afterClose}`;
        return eol === '\r\n' ? rebuilt.replace(/\n/g, '\r\n') : rebuilt;
      }
    }
  }

  const prefix = `---\n${stampLines.join('\n')}\n---\n\n`;
  const rebuilt = `${prefix}${normalized}`;
  return eol === '\r\n' ? rebuilt.replace(/\n/g, '\r\n') : rebuilt;
}

const DIGBY_EXPORT_OWNED_KEY_RE = /^(title|folder|tags|pinned|digby_id|digby_kind|digby_updated_at|digby_hash):(.*)$/;

/**
 * Update an existing Obsidian Markdown file during Digby → Obsidian export by
 * splicing ONLY Digby-owned frontmatter keys (`title`, `folder`, `tags`,
 * `pinned`, `digby_*`) into the ORIGINAL raw YAML block and replacing the body
 * after the closing `---`. Preserves block scalars (`summary: |`), nested maps,
 * YAML comments, and quoted/custom keys byte-for-byte. Pure.
 */
export function updateObsidianNotePreservingFrontmatter(
  existingRawMarkdown: string,
  input: RenderObsidianNoteInput,
): { markdown: string; hash: string } {
  const normalized = stripNul(existingRawMarkdown).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return renderObsidianNote(input);
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return renderObsidianNote(input);
  }
  const afterClose = normalized.slice(endIdx + 4);
  if (afterClose.length > 0 && !afterClose.startsWith('\n')) {
    return renderObsidianNote(input);
  }

  const eol = existingRawMarkdown.includes('\r\n') ? '\r\n' : '\n';
  const tags = [...new Set((input.tags ?? []).map((t) => stripNul(t).replace(/^#/, '').trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  const cleanTitle = stripNul(input.title).trim() || 'Untitled';
  const cleanBody = stripNul(input.body).replace(/\r\n/g, '\n').trimEnd();
  const cleanFolder = input.folder ? stripNul(input.folder).trim().slice(0, 120) : null;
  const hash = computeObsidianContentHash({
    title: cleanTitle,
    body: cleanBody,
    folder: cleanFolder,
    tags,
    pinned: input.pinned === true,
  });
  const updatedIso = input.updatedAt instanceof Date
    ? input.updatedAt.toISOString()
    : typeof input.updatedAt === 'string' && input.updatedAt
      ? input.updatedAt
      : new Date().toISOString();

  const yamlBlock = normalized.slice(4, endIdx);
  const preservedLines: string[] = [];
  let skipTagsBlockItems = false;
  for (const line of yamlBlock.split('\n')) {
    if (skipTagsBlockItems) {
      if (/^[ \t]+/.test(line)) continue;
      skipTagsBlockItems = false;
    }
    const owned = DIGBY_EXPORT_OWNED_KEY_RE.exec(line);
    if (owned) {
      // Only skip indented `- tag` lines immediately following a block-list `tags:` key
      if (owned[1] === 'tags' && !owned[2].trim()) {
        skipTagsBlockItems = true;
      }
      continue;
    }
    preservedLines.push(line);
  }

  const ownedLines: string[] = [];
  ownedLines.push(`title: ${formatYamlScalar(cleanTitle)}`);
  if (cleanFolder) ownedLines.push(`folder: ${formatYamlScalar(cleanFolder)}`);
  if (tags.length > 0) {
    ownedLines.push('tags:');
    for (const tag of tags) ownedLines.push(`  - ${formatYamlScalar(tag)}`);
  }
  if (input.pinned) ownedLines.push('pinned: true');
  ownedLines.push(`digby_id: ${formatYamlScalar(input.id)}`);
  ownedLines.push(`digby_kind: ${input.kind ?? 'note'}`);
  ownedLines.push(`digby_updated_at: ${formatYamlScalar(updatedIso)}`);
  ownedLines.push(`digby_hash: ${hash}`);

  const nextYaml = [...preservedLines, ...ownedLines].join('\n');
  const rebuilt = `---\n${nextYaml}\n---\n\n${cleanBody}\n`;
  return {
    markdown: eol === '\r\n' ? rebuilt.replace(/\n/g, '\r\n') : rebuilt,
    hash,
  };
}
