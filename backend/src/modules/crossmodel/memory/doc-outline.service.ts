/**
 * Hierarchical Document Tree & Section-Aware RAG Contextualization
 * (Memory & Context Upgrade — Phase 3).
 *
 * Fixes the flat-chunking blind spot where every chunk of a 60-page PDF was
 * contextualized against only `documentText.substring(0, 3000)` (the cover page).
 *
 * Parses structural headings (Markdown `#` headings, numbered legal/technical
 * headings like `2.3 Pricing Model`, `Section 4: Terms`, and ALL-CAPS structural
 * titles) into a hierarchical tree with breadcrumb paths (`2. Commercial > 2.3 Pricing`)
 * and extractive per-section summaries (zero extra LLM calls!).
 *
 * Persisted in `context-store` under namespace `['doc-outline', documentId]`, key `'v1'`
 * so zero Postgres schema migrations are needed. Exposed to agents via the
 * `get_document_outline` READ tool so models can inspect a long document's TOC
 * before pulling specific chunks.
 */

import { storeGet, storePut } from './context-store';
import { stripPgUnsafe, pgSafeDeep } from './text-utils';

export interface DocumentSection {
  index: number;
  level: number; // 1..6
  title: string;
  path: string; // e.g. "2. Commercial Terms > 2.3 Pricing"
  startChar: number;
  endChar: number;
  summary: string;
}

export interface DocumentOutline {
  documentId: string;
  fileName: string;
  charCount: number;
  sectionCount: number;
  sections: DocumentSection[];
  createdAt: string;
}

const MAX_SECTIONS = 120;
const SECTION_SUMMARY_MAX_CHARS = 240;

interface RawHeading {
  level: number;
  title: string;
  startChar: number;
  lineEnd: number;
}

/**
 * Detect structural headings line-by-line while tracking exact character offsets.
 * Supports:
 *  - Markdown headings (`# Title`, `## Subtitle`, ..., `###### Detail`)
 *  - Numbered section headings (`1. Overview`, `2.3.1 Data Residency`, `Section 4: Liability`)
 *  - Standalone ALL-CAPS section headers (`EXECUTIVE SUMMARY`, `APPENDIX A`)
 */
function detectHeadings(text: string): RawHeading[] {
  const headings: RawHeading[] = [];
  const lines = text.split('\n');
  let offset = 0;
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineLen = line.length;
    const trimmed = line.trim();

    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      offset += lineLen + 1;
      continue;
    }
    if (inFence || !trimmed || trimmed.length > 140) {
      offset += lineLen + 1;
      continue;
    }

    // 1. Markdown headings: `# Heading`
    const md = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (md) {
      const title = md[2].trim();
      if (title.length >= 2) {
        headings.push({ level: md[1].length, title, startChar: offset, lineEnd: offset + lineLen });
      }
      offset += lineLen + 1;
      continue;
    }

    // 2. Numbered / "Section X" / "Chapter X" / "Article X" headings (preceded by blank line or start)
    const prevBlank = i === 0 || !lines[i - 1].trim();
    const secKeyword = trimmed.match(/^(?:Section|Chapter|Article|Part|Appendix)\s+([A-Z0-9]+(?:\.[0-9]+)*)\s*[:.–—-]\s*(.+)$/i);
    if (secKeyword && prevBlank && !/[.!?]$/.test(trimmed)) {
      const depth = Math.min(4, secKeyword[1].split('.').length);
      headings.push({ level: depth, title: trimmed, startChar: offset, lineEnd: offset + lineLen });
      offset += lineLen + 1;
      continue;
    }

    const numbered = trimmed.match(/^(\d+(?:\.\d+){0,3})[.)]?\s+([A-Z][^\n]{2,100})$/);
    if (numbered && prevBlank && !/[.!?]$/.test(trimmed) && numbered[2].split(/\s+/).length <= 14) {
      const depth = Math.min(4, numbered[1].split('.').length);
      headings.push({ level: depth, title: trimmed, startChar: offset, lineEnd: offset + lineLen });
      offset += lineLen + 1;
      continue;
    }

    // 3. Standalone ALL-CAPS heading surrounded by blank lines
    const nextBlank = i === lines.length - 1 || !lines[i + 1].trim();
    if (
      prevBlank &&
      nextBlank &&
      trimmed.length >= 4 &&
      trimmed.length <= 72 &&
      /^[A-Z0-9][A-Z0-9\s:&/–—-]+[A-Z0-9]$/.test(trimmed) &&
      /[A-Z]{3}/.test(trimmed)
    ) {
      headings.push({ level: 1, title: trimmed, startChar: offset, lineEnd: offset + lineLen });
    }

    offset += lineLen + 1;
  }

  return headings.slice(0, MAX_SECTIONS);
}

function makeSectionSummary(body: string): string {
  const cleaned = stripPgUnsafe(body)
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= SECTION_SUMMARY_MAX_CHARS) return cleaned;
  const cut = stripPgUnsafe(cleaned.slice(0, SECTION_SUMMARY_MAX_CHARS - 1));
  const lastSpace = cut.lastIndexOf(' ');
  return `${lastSpace > 80 ? cut.slice(0, lastSpace) : cut}…`;
}

/**
 * Extract a hierarchical section tree with breadcrumb paths and extractive summaries.
 * Pure & deterministic — runs in <5ms even on 500KB documents.
 */
export function extractDocumentSections(text: string, fileName: string): DocumentSection[] {
  const src = stripPgUnsafe(String(text || ''));
  if (!src.trim()) return [];

  const rawHeadings = detectHeadings(src);
  if (!rawHeadings.length) {
    return [
      {
        index: 0,
        level: 1,
        title: fileName || 'Document',
        path: fileName || 'Document',
        startChar: 0,
        endChar: src.length,
        summary: makeSectionSummary(src.slice(0, 800)),
      },
    ];
  }

  const sections: DocumentSection[] = [];
  const stack: Array<{ level: number; title: string }> = [];

  // Optional preamble before the first heading if substantial
  if (rawHeadings[0].startChar > 160) {
    const preamble = src.slice(0, rawHeadings[0].startChar).trim();
    if (preamble.length > 80) {
      sections.push({
        index: 0,
        level: 1,
        title: 'Introduction / Preamble',
        path: 'Introduction / Preamble',
        startChar: 0,
        endChar: rawHeadings[0].startChar,
        summary: makeSectionSummary(preamble),
      });
    }
  }

  for (let i = 0; i < rawHeadings.length; i++) {
    const h = rawHeadings[i];
    const endChar = i + 1 < rawHeadings.length ? rawHeadings[i + 1].startChar : src.length;
    while (stack.length > 0 && stack[stack.length - 1].level >= h.level) {
      stack.pop();
    }
    stack.push({ level: h.level, title: h.title });
    const path = stack.map((s) => s.title).join(' > ');
    const body = src.slice(h.lineEnd, Math.min(endChar, h.lineEnd + 1600));
    sections.push({
      index: sections.length,
      level: h.level,
      title: h.title,
      path,
      startChar: h.startChar,
      endChar,
      summary: makeSectionSummary(body),
    });
  }

  return sections;
}

/**
 * Find the section containing a character offset in the document.
 */
export function resolveSectionForOffset(sections: DocumentSection[], charOffset: number): DocumentSection | null {
  if (!sections.length) return null;
  for (let i = sections.length - 1; i >= 0; i--) {
    if (charOffset >= sections[i].startChar) {
      return sections[i];
    }
  }
  return sections[0];
}

/**
 * Render a compact Table of Contents string (capped for prompt/context injection).
 */
export function formatCompactDocumentToc(sections: DocumentSection[], maxChars = 900): string {
  if (!sections.length) return '';
  const lines: string[] = [];
  let len = 0;
  for (const s of sections) {
    const indent = '  '.repeat(Math.max(0, Math.min(3, s.level - 1)));
    const line = `${indent}- ${s.title}`;
    if (len + line.length + 1 > maxChars) {
      lines.push(`... (+${sections.length - lines.length} more sections)`);
      break;
    }
    lines.push(line);
    len += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * Build section-aware context string for contextual retrieval of a specific chunk.
 * Replaces the blind `documentText.substring(0, 3000)` window with:
 *   1. Document opening overview (first 1000 chars)
 *   2. Document Table of Contents (up to 700 chars)
 *   3. This chunk's exact parent section breadcrumb & extractive summary
 */
export function buildSectionAwareChunkContext(
  documentText: string,
  sections: DocumentSection[],
  chunkSection: DocumentSection | null,
): string {
  const parts: string[] = [];
  const opening = documentText.substring(0, 1000).trim();
  if (opening) parts.push(`Opening excerpt:\n${opening}`);

  if (sections.length > 1) {
    const toc = formatCompactDocumentToc(sections, 700);
    if (toc) parts.push(`Document outline:\n${toc}`);
  }

  if (chunkSection) {
    const secBlock = chunkSection.summary
      ? `Current section: ${chunkSection.path}\nSection summary: ${chunkSection.summary}`
      : `Current section: ${chunkSection.path}`;
    parts.push(secBlock);
  }

  return parts.join('\n\n').slice(0, 3000);
}

// ── Persistence in context-store ─────────────────────────────────────────────

const outlineNamespace = (documentId: string) => ['doc-outline', documentId];

export async function saveDocumentOutline(
  documentId: string,
  fileName: string,
  text: string,
  precomputedSections?: DocumentSection[],
): Promise<DocumentOutline> {
  const sections = precomputedSections ?? extractDocumentSections(text, fileName);
  const outline: DocumentOutline = {
    documentId,
    fileName,
    charCount: text.length,
    sectionCount: sections.length,
    sections,
    createdAt: new Date().toISOString(),
  };
  try {
    await storePut(outlineNamespace(documentId), 'v1', pgSafeDeep(outline) as unknown as Record<string, unknown>);
  } catch {
    /* best-effort: RAG chunks already stored */
  }
  return outline;
}

export async function getDocumentOutline(documentId: string): Promise<DocumentOutline | null> {
  if (!documentId) return null;
  try {
    const raw = await storeGet<DocumentOutline>(outlineNamespace(documentId), 'v1');
    if (!raw || !Array.isArray(raw.sections)) return null;
    return raw;
  } catch {
    return null;
  }
}

export interface DocumentChunkRecord {
  chunkIndex: number;
  content: string;
  metadata?: Record<string, unknown> | null;
}

/**
 * PageIndex-style vectorless section chunk selection: given a document's ordered
 * stored chunks and a target outline section, returns the verbatim chunks
 * belonging to that section without requiring embeddings.
 *
 * Resolution ladder:
 *  1. Exact `metadata.sectionIndex === section.index` tag (written by `chunkText`)
 *  2. Exact `metadata.section === section.path` breadcrumb tag
 *  3. Legacy fallback (documents ingested before section metadata): matches
 *     chunks whose cumulative character span overlaps `[section.startChar, section.endChar]`
 *     or whose content contains the section heading title.
 *
 * Pure & exported for unit tests.
 */
export function selectChunksForDocumentSection<T extends DocumentChunkRecord>(
  chunks: ReadonlyArray<T>,
  section: DocumentSection,
): T[] {
  if (!chunks.length) return [];
  const ordered = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);

  const byIndex = ordered.filter(
    (c) => typeof c.metadata?.sectionIndex === 'number' && c.metadata.sectionIndex === section.index,
  );
  if (byIndex.length > 0) return byIndex;

  if (section.path) {
    const byPath = ordered.filter(
      (c) => typeof c.metadata?.section === 'string' && c.metadata.section === section.path,
    );
    if (byPath.length > 0) return byPath;
  }

  // Legacy fallback: match cumulative chunk spans against [startChar, endChar]
  const spanMatches: T[] = [];
  let cursor = 0;
  for (const c of ordered) {
    const len = String(c.content ?? '').length;
    const start = cursor;
    const end = cursor + len;
    cursor = end + 2; // mirrors `join('\n\n')` used when synthesizing legacy outlines
    if (end > section.startChar && start < section.endChar) {
      spanMatches.push(c);
    }
  }
  if (spanMatches.length > 0) return spanMatches;

  const needle = section.title.trim().toLowerCase();
  if (needle.length >= 3) {
    return ordered.filter((c) => String(c.content ?? '').toLowerCase().includes(needle));
  }
  return [];
}
