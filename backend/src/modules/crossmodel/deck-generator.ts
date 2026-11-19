/**
 * Deck generator — slide decks as real .pptx (roadmap CHAT-12: "No slide-deck
 * output. A deck generator alongside DOCX, PDF and XLSX").
 *
 * create_document { format: 'pptx', slides: [...] } lands here through
 * document-generator.ts, so a deck takes the exact path every generated file
 * takes: tool → GeneratedFile row → file card / Files panel preview / download.
 *
 * WHY NO LIBRARY: a .pptx is a ZIP of Office Open XML parts. The parts a clean
 * deck needs (presentation, one master, six layouts, a theme, slides, notes,
 * media, content types, relationships) are a few hundred lines of templated
 * XML; the ZIP container is zip-writer.ts on Node's own zlib — the twin of the
 * CHAT-8 reader (pptx-extract.ts). No dependency, no network, nothing to audit,
 * and it runs identically in the Alpine container, in tests and air-gapped.
 *
 * What a deck gets:
 *   - 16:9 (13.333 × 7.5 in), one brand-neutral theme family (light by default,
 *     plus dark / ocean / forest), Calibri (Carlito on LibreOffice), consistent
 *     0.6 in margins, a title that states the point with an accent rule under it.
 *   - Layouts: title, bullets, two-column, image, quote, section, table — each
 *     placed on a real slide layout with real title/body placeholders, so the
 *     deck stays editable (outline view, accessibility "slide title", new slides
 *     inherit the look).
 *   - Speaker notes per slide (notes slides on a notes master).
 *   - Images embedded from bytes the CALLER resolved from Digby's own stored
 *     files — this module never fetches anything. PNG/JPEG only, size-capped,
 *     re-sniffed here, aspect ratio kept.
 *   - Text sized to fit by a conservative estimate (and normAutofit as a hint).
 *
 * Bounds (DECK_LIMITS) are apply-or-reject: an over-long field is a precise,
 * model-fixable error naming the field — never a silent truncation.
 *
 * Pure module: no prisma, no logger, no I/O.
 */
import { writeZip, type ZipInput } from './zip-writer';

export const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

export const DECK_LAYOUTS = ['title', 'bullets', 'two-column', 'image', 'quote', 'section', 'table'] as const;
export type DeckLayout = (typeof DECK_LAYOUTS)[number];

export const DECK_THEMES = ['light', 'dark', 'ocean', 'forest'] as const;
export type DeckThemeName = (typeof DECK_THEMES)[number];

/** Hard bounds for one deck. Errors name the field and the cap. */
export const DECK_LIMITS = {
  slides: 60,
  deckTitle: 200,
  subtitle: 300,
  slideTitle: 200,
  bullets: 12,
  bullet: 500,
  columnHeading: 120,
  notes: 5_000,
  quote: 800,
  attribution: 200,
  caption: 300,
  tableCols: 8,
  tableRows: 15,
  tableCell: 200,
  /** Body text one slide may carry (bullets + column headings, or a table's cells) — what still fits at a readable size. */
  slideText: 1_500,
  /** Bullets beside an image get ~40% of the width. */
  imageSlideText: 600,
  images: 20,
  imageBytes: 5 * 1024 * 1024,
  totalImageBytes: 12 * 1024 * 1024,
  imageId: 128,
} as const;

/** Image bytes the caller resolved for an id named in slides[].image. */
export interface DeckImage {
  bytes: Buffer;
  /** Declared type — re-sniffed here; the bytes are the judge. */
  mimeType?: string;
  /** Display name (alt-text fallback). */
  name?: string;
}

interface Bullet { text: string; level: 0 | 1 }
interface Column { heading?: string; bullets: Bullet[] }

/** One validated slide. */
export interface DeckSlide {
  layout: DeckLayout;
  title?: string;
  subtitle?: string;
  bullets: Bullet[];
  columns?: [Column, Column];
  notes?: string;
  image?: string;
  caption?: string;
  quote?: string;
  attribution?: string;
  table?: { header: string[]; rows: string[][] };
}

/** A validated outline — what generateDeck renders. */
export interface DeckOutline {
  title: string;
  theme: DeckThemeName;
  slides: DeckSlide[];
}

export interface DeckInput {
  filename?: string;
  title?: unknown;
  subtitle?: unknown;
  theme?: unknown;
  slides?: unknown;
}

/**
 * Does a create/update target a slide deck? Same precedence as the document
 * generator's format inference: an explicit format, else the extension. Lives
 * in this pure leaf so the tool layer can ask without loading the generators.
 */
export function isDeckRequest(filename: string, format?: string): boolean {
  return (format || filename.split('.').pop() || '').toLowerCase().trim() === 'pptx';
}

// ── Validation ────────────────────────────────────────────────────────────────

function fail(msg: string): never { throw new Error(msg); }

/** Optional text field: string (numbers/booleans coerced), trimmed, capped. */
function text(v: unknown, path: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
  if (typeof v !== 'string') return fail(`${path} must be text.`);
  const s = v.trim();
  if (!s) return undefined;
  if (s.length > max) fail(`${path} is ${s.length} characters (max ${max}) — shorten it, move the detail into notes, or split the slide.`);
  return s;
}

/** Bullet list: strings (a string with newlines is split), markers stripped, two-space indent = sub-point. */
function bullets(v: unknown, path: string): Bullet[] {
  if (v === undefined || v === null) return [];
  const raw: unknown[] = typeof v === 'string' ? v.split(/\r?\n/) : Array.isArray(v) ? v : fail(`${path} must be an array of strings.`);
  const out: Bullet[] = [];
  raw.forEach((item, i) => {
    if (item === null || item === undefined) return;
    if (typeof item === 'number' || typeof item === 'boolean') item = String(item);
    if (typeof item !== 'string') fail(`${path}[${i}] must be a string.`);
    const s = item as string;
    const level: 0 | 1 = /^(?: {2,}|\t)/.test(s) ? 1 : 0;
    const t = s.trim().replace(/^(?:[-*•▪◦–]\s+)/, '').trim();
    if (!t) return;
    if (t.length > DECK_LIMITS.bullet) fail(`${path}[${i}] is ${t.length} characters (max ${DECK_LIMITS.bullet}) — keep bullets short and put the detail in notes.`);
    out.push({ text: t, level });
  });
  if (out.length > DECK_LIMITS.bullets) fail(`${path} has ${out.length} bullets (max ${DECK_LIMITS.bullets}) — split it across slides.`);
  return out;
}

function cellText(v: unknown, path: string): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return fail(`${path} must be text or a number.`);
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (s.length > DECK_LIMITS.tableCell) fail(`${path} is ${s.length} characters (max ${DECK_LIMITS.tableCell}) — a slide table holds short cells; use create_document xlsx for the full data.`);
  return s;
}

function table(v: unknown, path: string): DeckSlide['table'] {
  if (v === undefined || v === null) return undefined;
  let headerRaw: unknown;
  let rowsRaw: unknown;
  if (Array.isArray(v)) { headerRaw = v[0]; rowsRaw = v.slice(1); } // [[header…], [row…], …]
  else if (typeof v === 'object') { headerRaw = (v as any).header; rowsRaw = (v as any).rows; }
  else return fail(`${path} must be { "header": [...], "rows": [[...], ...] }.`);
  if (headerRaw !== undefined && headerRaw !== null && !Array.isArray(headerRaw)) fail(`${path}.header must be an array of strings.`);
  if (!Array.isArray(rowsRaw)) return fail(`${path}.rows must be an array of rows (each an array of cells).`);
  if (rowsRaw.length > DECK_LIMITS.tableRows) fail(`${path} has ${rowsRaw.length} rows (max ${DECK_LIMITS.tableRows}) — split it across slides or use create_document xlsx for the full data.`);
  const header = ((headerRaw as unknown[] | undefined) ?? []).map((c, j) => cellText(c, `${path}.header[${j}]`));
  const rows = rowsRaw.map((r, i) => {
    if (!Array.isArray(r)) fail(`${path}.rows[${i}] must be an array of cells.`);
    return (r as unknown[]).map((c, j) => cellText(c, `${path}.rows[${i}][${j}]`));
  });
  if (!rows.length && !header.length) fail(`${path} is empty — give it a header and at least one row.`);
  const cols = Math.max(header.length, ...rows.map(r => r.length));
  if (cols > DECK_LIMITS.tableCols) fail(`${path} has ${cols} columns (max ${DECK_LIMITS.tableCols}) — drop or merge columns.`);
  const pad = (r: string[]) => [...r, ...Array(cols - r.length).fill('')];
  return { header: header.length ? pad(header) : [], rows: rows.map(pad) };
}

/** Digby's own file routes — …/generated-files/<id>/inline, …/files/<id>/download — as the model sees them in tool results. */
const DIGBY_FILE_ROUTE = /^(?:https?:\/\/[^/\s]+)?\/api\/crossmodel\/(?:generated-files|files)\/([0-9a-fA-F-]{36})\/(?:inline|download)\/?(?:[?#]\S*)?$/;
const FOREIGN_URL = /^(?:https?:|data:|file:|ftp:|\/\/)/i;

/**
 * A slide image reference → the stored file's id. A Digby file route names a
 * stored file by id (list_chat_uploads hands out …/files/<id>/inline), so the
 * id is taken from it — nothing is fetched; the id must still be one of the
 * user's files. Anything else is returned trimmed, as given.
 */
export function deckImageRef(raw: string): string {
  const s = raw.trim();
  return DIGBY_FILE_ROUTE.exec(s)?.[1] ?? s;
}

function imageId(v: unknown, path: string): string | undefined {
  const raw = text(v, path, DECK_LIMITS.imageId);
  const id = raw === undefined ? undefined : deckImageRef(raw);
  if (id && FOREIGN_URL.test(id)) {
    fail(`${path} must be a Digby file id (from generate_image, list_files or list_chat_uploads) — URLs are never fetched.`);
  }
  return id;
}

function inferLayout(s: Record<string, unknown>): DeckLayout {
  if (s.image) return 'image';
  if (s.table) return 'table';
  if (s.quote) return 'quote';
  if (s.columns) return 'two-column';
  return 'bullets';
}

function slide(v: unknown, i: number): DeckSlide {
  const path = `slides[${i}]`;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(`${path} must be an object like { "layout": "bullets", "title": "…", "bullets": ["…"], "notes": "…" }.`);
  const s = v as Record<string, unknown>;
  const rawLayout = s.layout === undefined || s.layout === null || s.layout === '' ? inferLayout(s) : String(s.layout).trim().toLowerCase();
  const layout = (rawLayout === 'two_column' || rawLayout === 'twocolumn' ? 'two-column' : rawLayout) as DeckLayout;
  if (!(DECK_LAYOUTS as readonly string[]).includes(layout)) fail(`${path}.layout "${rawLayout}" is not a layout — use one of ${DECK_LAYOUTS.join(', ')}.`);
  const out: DeckSlide = {
    layout,
    title: text(s.title, `${path}.title`, DECK_LIMITS.slideTitle),
    subtitle: text(s.subtitle, `${path}.subtitle`, DECK_LIMITS.subtitle),
    bullets: bullets(s.bullets, `${path}.bullets`),
    notes: text(s.notes, `${path}.notes`, DECK_LIMITS.notes),
    image: imageId(s.image, `${path}.image`),
    caption: text(s.caption, `${path}.caption`, DECK_LIMITS.caption),
    quote: text(s.quote, `${path}.quote`, DECK_LIMITS.quote),
    attribution: text(s.attribution, `${path}.attribution`, DECK_LIMITS.attribution),
    table: table(s.table, `${path}.table`),
  };
  if (s.columns !== undefined && s.columns !== null) {
    if (!Array.isArray(s.columns) || s.columns.length !== 2) fail(`${path}.columns must be exactly two { "heading": "…", "bullets": ["…"] } objects.`);
    const cols = (s.columns as unknown[]).map((c, j) => {
      if (!c || typeof c !== 'object') fail(`${path}.columns[${j}] must be an object { "heading": "…", "bullets": ["…"] }.`);
      const col = c as Record<string, unknown>;
      return { heading: text(col.heading, `${path}.columns[${j}].heading`, DECK_LIMITS.columnHeading), bullets: bullets(col.bullets, `${path}.columns[${j}].bullets`) };
    });
    out.columns = [cols[0], cols[1]];
  }
  // Per-slide text budget: each field can be within its cap and the slide still be a wall of text.
  const chars = (bs: Bullet[]) => bs.reduce((n, b) => n + b.text.length, 0);
  const body = layout === 'table' && out.table
    ? [...out.table.header, ...out.table.rows.flat()].reduce((n, c) => n + c.length, 0)
    : out.columns && layout === 'two-column'
      ? out.columns.reduce((n, c) => n + chars(c.bullets) + (c.heading?.length ?? 0), 0)
      : chars(out.bullets);
  const budget = layout === 'image' ? DECK_LIMITS.imageSlideText : DECK_LIMITS.slideText;
  if (body > budget) fail(`${path} carries ${body} characters of slide text (max ${budget}${layout === 'image' ? ' beside an image' : ''}) — a slide is read in seconds: keep the point on the slide, move the detail into notes, or split it across slides.`);
  switch (layout) {
    case 'title':
    case 'section':
      if (!out.title) fail(`${path} is a ${layout} slide — it needs a title.`);
      break;
    case 'bullets':
      if (!out.title && !out.bullets.length) fail(`${path} is empty — give it a title and bullets.`);
      break;
    case 'two-column': {
      const n = out.columns ? out.columns[0].bullets.length + out.columns[1].bullets.length + (out.columns[0].heading ? 1 : 0) + (out.columns[1].heading ? 1 : 0) : out.bullets.length;
      if (!n) fail(`${path} is a two-column slide — give it columns (two { heading, bullets }) or bullets to split.`);
      break;
    }
    case 'image':
      if (!out.image) fail(`${path} is an image slide — set image to a Digby file id (a generated image's File id, or a chat upload id).`);
      break;
    case 'quote':
      if (!out.quote && out.bullets.length) out.quote = out.bullets[0].text;
      if (!out.quote) fail(`${path} is a quote slide — set quote (and optionally attribution).`);
      break;
    case 'table':
      if (!out.table) fail(`${path} is a table slide — set table to { "header": [...], "rows": [[...]] }.`);
      break;
  }
  return out;
}

/** Validate an outline. Throws a model-fixable Error naming the field. */
export function normalizeDeck(input: DeckInput): DeckOutline {
  const raw = input.slides;
  if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) {
    fail('A pptx deck needs `slides`: outline the deck first, then pass one entry per slide, e.g. [{ "layout": "bullets", "title": "Revenue grew 42%", "bullets": ["…"], "notes": "…" }].');
  }
  if (!Array.isArray(raw)) fail('`slides` must be an array of slide objects.');
  const title = text(input.title, 'title', DECK_LIMITS.deckTitle);
  const subtitle = text(input.subtitle, 'subtitle', DECK_LIMITS.subtitle);
  let theme: DeckThemeName = 'light';
  if (input.theme !== undefined && input.theme !== null && String(input.theme).trim() !== '') {
    const t = String(input.theme).trim().toLowerCase();
    if (!(DECK_THEMES as readonly string[]).includes(t)) fail(`theme "${input.theme}" is not a deck theme — use one of ${DECK_THEMES.join(', ')}.`);
    theme = t as DeckThemeName;
  }
  if ((raw as unknown[]).length > DECK_LIMITS.slides) fail(`Too many slides (${(raw as unknown[]).length} > ${DECK_LIMITS.slides} cap) — tighten the storyline or split it into two decks.`);
  const slides = (raw as unknown[]).map((s, i) => slide(s, i));
  // The deck title + subtitle open the deck — unless the outline already starts on a title slide.
  if (slides[0].layout === 'title') {
    if (!slides[0].subtitle && subtitle) slides[0].subtitle = subtitle;
  } else if (title) {
    slides.unshift({ layout: 'title', title, subtitle, bullets: [] });
  }
  if (slides.length > DECK_LIMITS.slides) fail(`Too many slides (${slides.length} > ${DECK_LIMITS.slides} cap, counting the opening title slide) — tighten the storyline or split it into two decks.`);
  const stem = (input.filename ?? '').replace(/\.[^.]+$/, '').trim();
  return { title: title ?? (slides[0].layout === 'title' ? slides[0].title! : stem || 'Presentation'), theme, slides };
}

/** The image ids an outline references (tolerant of junk — for the caller's resolver). */
export function deckImageIds(slides: unknown): string[] {
  if (!Array.isArray(slides)) return [];
  const ids = new Set<string>();
  for (const s of slides) {
    const v = s && typeof s === 'object' ? (s as Record<string, unknown>).image : undefined;
    const id = typeof v === 'string' ? deckImageRef(v) : '';
    if (id && !FOREIGN_URL.test(id)) ids.add(id);
  }
  return [...ids];
}

// ── Images ────────────────────────────────────────────────────────────────────

/** Sniff PNG / JPEG from magic bytes (the only types a deck embeds). */
export function sniffDeckImage(buf: Buffer): 'image/png' | 'image/jpeg' | null {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

/** Pixel size from the PNG IHDR or the first JPEG SOFn marker; null when unreadable. */
export function imagePixelSize(buf: Buffer, mime: 'image/png' | 'image/jpeg'): { w: number; h: number } | null {
  if (mime === 'image/png') {
    if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    return w > 0 && h > 0 ? { w, h } : null;
  }
  let p = 2;
  while (p + 9 < buf.length) {
    if (buf[p] !== 0xff) { p++; continue; }
    const m = buf[p + 1];
    if (m === 0xff) { p++; continue; }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { p += 2; continue; } // standalone markers
    if (m === 0xd9 || m === 0xda) return null; // end of image / start of scan before any SOF
    const len = buf.readUInt16BE(p + 2);
    if (len < 2) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const h = buf.readUInt16BE(p + 5);
      const w = buf.readUInt16BE(p + 7);
      return w > 0 && h > 0 ? { w, h } : null;
    }
    p += 2 + len;
  }
  return null;
}

// ── Theme ─────────────────────────────────────────────────────────────────────

interface Palette {
  bg: string; text: string; heading: string; muted: string;
  accent: string; deep: string; onDeep: string; surface: string; line: string;
}

/** Brand-neutral palettes. Text/background pairs keep WCAG AA contrast (≥ 4.5:1). */
const PALETTES: Record<DeckThemeName, Palette> = {
  light: { bg: 'FFFFFF', text: '1F2937', heading: '111827', muted: '6B7280', accent: '2563EB', deep: '1E3A8A', onDeep: 'FFFFFF', surface: 'F3F4F6', line: 'E5E7EB' },
  dark: { bg: '0F172A', text: 'E2E8F0', heading: 'F8FAFC', muted: '94A3B8', accent: '60A5FA', deep: '1E40AF', onDeep: 'FFFFFF', surface: '1E293B', line: '334155' },
  ocean: { bg: 'F8FAFC', text: '1E293B', heading: '0C4A6E', muted: '64748B', accent: '0E7490', deep: '0C4A6E', onDeep: 'FFFFFF', surface: 'E0F2FE', line: 'CBD5E1' },
  forest: { bg: 'FFFFFF', text: '1F2937', heading: '14532D', muted: '6B7280', accent: '15803D', deep: '14532D', onDeep: 'FFFFFF', surface: 'ECFDF5', line: 'D1D5DB' },
};

const FONT = 'Calibri';

// ── Geometry (EMU: 914,400 per inch, 12,700 per point) ────────────────────────

const IN = 914_400;
const PT = 12_700;
const SLIDE_W = 12_192_000; // 13.333 in — 16:9
const SLIDE_H = 6_858_000; // 7.5 in
const MX = Math.round(0.6 * IN);
const CONTENT_W = SLIDE_W - 2 * MX;
const TITLE_Y = Math.round(0.4 * IN);
const TITLE_H = Math.round(1.0 * IN);
const RULE_Y = TITLE_Y + TITLE_H + Math.round(0.1 * IN);
const BODY_Y = Math.round(1.75 * IN);
const BODY_H = SLIDE_H - BODY_Y - Math.round(0.5 * IN);
const GAP = Math.round(0.5 * IN);
const INSET = Math.round(0.08 * IN);

const ptOf = (emu: number) => emu / PT;

/** Conservative line estimate for a run of text in a box (Calibri ≈ 0.5 em per char). */
function lineCount(textLen: number, widthPt: number, sizePt: number): number {
  const perLine = Math.max(8, Math.floor(widthPt / (sizePt * 0.52)));
  return Math.max(1, Math.ceil(textLen / perLine));
}

/** Largest size from `sizes` whose estimated height fits the box (`lineFactor`: line height per point of size). */
function fitSize(items: { len: number; indentPt: number }[], wEmu: number, hEmu: number, sizes: number[], lineFactor = 1.2): number {
  const wPt = ptOf(wEmu - 2 * INSET);
  const hPt = ptOf(hEmu - 2 * INSET) * 0.94;
  for (const sz of sizes) {
    let h = 0;
    items.forEach((it, i) => { h += lineCount(it.len, wPt - it.indentPt, sz) * sz * lineFactor + (i ? sz * 0.5 : 0); });
    if (h <= hPt) return sz;
  }
  return sizes[sizes.length - 1];
}

/** Titles are set at 90% line spacing, so a line is ~1.1× the size. */
const titleSize = (t: string, wEmu: number, hEmu: number, sizes = [32, 28, 24, 20]) => fitSize([{ len: t.length, indentPt: 0 }], wEmu, hEmu, sizes, 1.1);

// ── XML helpers ───────────────────────────────────────────────────────────────

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const NS = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument.presentationml';

/** XML-escape, dropping characters XML 1.0 cannot carry (controls, lone surrogates, U+FFFE/F). */
export function xmlEscape(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
const esc = xmlEscape;
const oneLine = (s: string) => s.replace(/[\r\n\t]+/g, ' ');

interface Run { text: string; b?: boolean; i?: boolean; code?: boolean }

/** **bold**, *italic* and `code` inside a line → styled runs (the markers never reach the slide). */
function inlineRuns(line: string): Run[] {
  const runs: Run[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|`[^`]+`)/g;
  let last = 0;
  for (const m of line.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) runs.push({ text: line.slice(last, at) });
    const tok = m[0];
    if (tok.startsWith('**')) runs.push({ text: tok.slice(2, -2), b: true });
    else if (tok.startsWith('`')) runs.push({ text: tok.slice(1, -1), code: true });
    else runs.push({ text: tok.slice(1, -1), i: true });
    last = at + tok.length;
  }
  if (last < line.length) runs.push({ text: line.slice(last) });
  return runs.filter(r => r.text.length > 0);
}

interface ParaStyle {
  size: number; color: string; bold?: boolean; italic?: boolean;
  align?: 'l' | 'ctr' | 'r'; bullet?: { color: string; level: 0 | 1 };
  spaceBefore?: number; lineSpacing?: number; alpha?: number;
}

function fill(color: string, alpha?: number): string {
  return `<a:solidFill><a:srgbClr val="${color}">${alpha !== undefined ? `<a:alpha val="${alpha}"/>` : ''}</a:srgbClr></a:solidFill>`;
}

function para(content: string | Run[], st: ParaStyle): string {
  const runs = typeof content === 'string' ? inlineRuns(oneLine(content)) : content;
  const lvl = st.bullet?.level ?? 0;
  const attrs = [
    st.bullet ? `marL="${lvl ? 685_800 : 342_900}" indent="-285750"` : 'marL="0" indent="0"',
    lvl ? 'lvl="1"' : '',
    `algn="${st.align ?? 'l'}"`,
  ].filter(Boolean).join(' ');
  const bullet = st.bullet
    ? `<a:buClr><a:srgbClr val="${st.bullet.color}"/></a:buClr><a:buSzPct val="100000"/><a:buFont typeface="Arial"/><a:buChar char="${lvl ? '–' : '•'}"/>`
    : '<a:buNone/>';
  const pPr = `<a:pPr ${attrs}><a:lnSpc><a:spcPct val="${(st.lineSpacing ?? 100) * 1000}"/></a:lnSpc><a:spcBef><a:spcPts val="${Math.round((st.spaceBefore ?? 0) * 100)}"/></a:spcBef>${bullet}</a:pPr>`;
  const sz = Math.round(st.size * 100);
  const rXml = runs.map((r) => {
    const a = [`lang="en-US"`, `sz="${sz}"`, (st.bold || r.b) ? 'b="1"' : 'b="0"', (st.italic || r.i) ? 'i="1"' : '', 'dirty="0"'].filter(Boolean).join(' ');
    const font = r.code ? '<a:latin typeface="Consolas"/><a:cs typeface="Consolas"/>' : '';
    return `<a:r><a:rPr ${a}>${fill(st.color, st.alpha)}${font}</a:rPr><a:t>${esc(r.text)}</a:t></a:r>`;
  }).join('');
  return `<a:p>${pPr}${rXml}<a:endParaRPr lang="en-US" sz="${sz}" dirty="0"/></a:p>`;
}

/**
 * A text body. `fit: 'shrink'` (bullet bodies) keeps normAutofit as a safety net
 * for an estimate that ran short; titles, subtitles, quotes and captions are
 * already sized by fitSize and use noAutofit — LibreOffice's shrink-on-overflow
 * otherwise shrinks a two-line title onto one tiny line.
 */
function txBody(paras: string[], anchor: 't' | 'ctr' | 'b', fit: 'shrink' | 'fixed' = 'fixed'): string {
  const body = paras.length ? paras.join('') : '<a:p><a:endParaRPr lang="en-US" dirty="0"/></a:p>';
  return `<p:txBody><a:bodyPr wrap="square" lIns="${INSET}" tIns="${INSET}" rIns="${INSET}" bIns="${INSET}" rtlCol="0" anchor="${anchor}">${fit === 'shrink' ? '<a:normAutofit/>' : '<a:noAutofit/>'}</a:bodyPr><a:lstStyle/>${body}</p:txBody>`;
}

interface Box { x: number; y: number; cx: number; cy: number }
const xfrm = (b: Box) => `<a:xfrm><a:off x="${Math.round(b.x)}" y="${Math.round(b.y)}"/><a:ext cx="${Math.round(b.cx)}" cy="${Math.round(b.cy)}"/></a:xfrm>`;

function sp(id: number, name: string, box: Box, opts: { ph?: string; body?: string; fill?: string; txBox?: boolean; descr?: string }): string {
  const nv = opts.ph ? '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' : opts.txBox ? '<p:cNvSpPr txBox="1"/>' : '<p:cNvSpPr/>';
  const descr = opts.descr ? ` descr="${esc(opts.descr)}"` : '';
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(name)}"${descr}/>${nv}<p:nvPr>${opts.ph ?? ''}</p:nvPr></p:nvSpPr>`
    + `<p:spPr>${xfrm(box)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${opts.fill ? fill(opts.fill) : '<a:noFill/>'}<a:ln><a:noFill/></a:ln></p:spPr>${opts.body ?? ''}</p:sp>`;
}

const GRP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const CLR_MAP = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';

// ── Slide rendering ───────────────────────────────────────────────────────────

/** Slide layouts in the master, in order (1-based index = slideLayoutN.xml). */
const LAYOUTS: { type: string; name: string }[] = [
  { type: 'title', name: 'Title Slide' },
  { type: 'obj', name: 'Title and Content' },
  { type: 'secHead', name: 'Section Header' },
  { type: 'twoObj', name: 'Two Content' },
  { type: 'titleOnly', name: 'Title Only' },
  { type: 'blank', name: 'Blank' },
];
const LAYOUT_OF: Record<DeckLayout, number> = { title: 1, bullets: 2, section: 3, 'two-column': 4, image: 5, quote: 5, table: 5 };

interface Embedded { rId: string; target: string; w: number; h: number; name?: string }

interface RenderCtx {
  p: Palette;
  nextId: () => number;
  image: (id: string) => Embedded;
}

/** The content-slide header: title placeholder + accent rule. Returns the shapes. */
function header(s: DeckSlide, c: RenderCtx): string {
  if (!s.title) return '';
  const box = { x: MX, y: TITLE_Y, cx: CONTENT_W, cy: TITLE_H };
  const t = sp(c.nextId(), 'Title', box, {
    ph: '<p:ph type="title"/>',
    body: txBody([para(s.title, { size: titleSize(s.title, box.cx, box.cy), color: c.p.heading, bold: true, lineSpacing: 90 })], 'b'),
  });
  const rule = sp(c.nextId(), 'Accent rule', { x: MX, y: RULE_Y, cx: Math.round(0.9 * IN), cy: Math.round(0.06 * IN) }, { fill: c.p.accent });
  return t + rule;
}

const bodyTop = (s: DeckSlide) => (s.title ? BODY_Y : TITLE_Y);

function bulletParas(items: Bullet[], size: number, p: Palette, first: { spaceBefore: number } = { spaceBefore: 0 }): string[] {
  return items.map((b, i) => para(b.text, {
    size: b.level ? Math.max(12, size - 2) : size,
    color: p.text,
    bullet: { color: p.accent, level: b.level },
    spaceBefore: i === 0 ? first.spaceBefore : size * 0.5,
  }));
}

const bulletMeasure = (items: Bullet[]) => items.map(b => ({ len: b.text.length, indentPt: b.level ? 54 : 27 }));
const BODY_SIZES = [24, 22, 20, 18, 16, 14, 12];

function renderTitle(s: DeckSlide, c: RenderCtx): string {
  const x = Math.round(0.9 * IN);
  const w = SLIDE_W - 2 * x;
  const titleBox = { x, y: Math.round(1.9 * IN), cx: w, cy: Math.round(2.1 * IN) };
  const out = [
    sp(c.nextId(), 'Title', titleBox, {
      ph: '<p:ph type="ctrTitle"/>',
      body: txBody([para(s.title!, { size: titleSize(s.title!, titleBox.cx, titleBox.cy, [44, 40, 36, 32, 28]), color: c.p.onDeep, bold: true, lineSpacing: 90 })], 'b'),
    }),
    sp(c.nextId(), 'Accent rule', { x, y: Math.round(4.15 * IN), cx: Math.round(1.2 * IN), cy: Math.round(0.06 * IN) }, { fill: c.p.onDeep }),
  ];
  if (s.subtitle) {
    const subBox = { x, y: Math.round(4.4 * IN), cx: w, cy: Math.round(1.5 * IN) };
    out.push(sp(c.nextId(), 'Subtitle', subBox, {
      ph: '<p:ph type="subTitle" idx="1"/>',
      body: txBody([para(s.subtitle, { size: fitSize([{ len: s.subtitle.length, indentPt: 0 }], subBox.cx, subBox.cy, [24, 22, 20, 18, 16]), color: c.p.onDeep, alpha: 85_000 })], 't'),
    }));
  }
  return out.join('');
}

function renderSection(s: DeckSlide, c: RenderCtx): string {
  const x = Math.round(1.0 * IN);
  const w = SLIDE_W - x - MX;
  const titleBox = { x, y: Math.round(2.0 * IN), cx: w, cy: Math.round(1.8 * IN) };
  const out = [
    sp(c.nextId(), 'Section band', { x: 0, y: 0, cx: Math.round(0.35 * IN), cy: SLIDE_H }, { fill: c.p.accent }),
    sp(c.nextId(), 'Title', titleBox, {
      ph: '<p:ph type="title"/>',
      body: txBody([para(s.title!, { size: titleSize(s.title!, titleBox.cx, titleBox.cy, [40, 36, 32, 28]), color: c.p.heading, bold: true, lineSpacing: 90 })], 'b'),
    }),
  ];
  if (s.subtitle) {
    const subBox = { x, y: Math.round(3.95 * IN), cx: w, cy: Math.round(1.4 * IN) };
    out.push(sp(c.nextId(), 'Subtitle', subBox, {
      ph: '<p:ph type="body" idx="1"/>',
      body: txBody([para(s.subtitle, { size: fitSize([{ len: s.subtitle.length, indentPt: 0 }], subBox.cx, subBox.cy, [22, 20, 18, 16]), color: c.p.muted })], 't'),
    }));
  }
  return out.join('');
}

function renderBullets(s: DeckSlide, c: RenderCtx): string {
  if (!s.bullets.length) return header(s, c);
  const y = bodyTop(s);
  const box = { x: MX, y, cx: CONTENT_W, cy: SLIDE_H - y - Math.round(0.5 * IN) };
  const size = fitSize(bulletMeasure(s.bullets), box.cx, box.cy, BODY_SIZES);
  return header(s, c) + sp(c.nextId(), 'Content', box, { ph: '<p:ph idx="1"/>', body: txBody(bulletParas(s.bullets, size, c.p), 't', 'shrink') });
}

function renderTwoColumn(s: DeckSlide, c: RenderCtx): string {
  const cols: Column[] = s.columns
    ? s.columns
    : [{ bullets: s.bullets.slice(0, Math.ceil(s.bullets.length / 2)) }, { bullets: s.bullets.slice(Math.ceil(s.bullets.length / 2)) }];
  const y = bodyTop(s);
  const colW = Math.round((CONTENT_W - GAP) / 2);
  const h = SLIDE_H - y - Math.round(0.5 * IN);
  const measure = (col: Column) => [...(col.heading ? [{ len: col.heading.length, indentPt: 0 }] : []), ...bulletMeasure(col.bullets)];
  const size = Math.min(...cols.map(col => fitSize(measure(col), colW, h, [22, 20, 18, 16, 14, 12])));
  const shapes = cols.map((col, j) => {
    const paras = [
      ...(col.heading ? [para(col.heading, { size: size + 2, color: c.p.accent, bold: true })] : []),
      ...bulletParas(col.bullets, size, c.p, { spaceBefore: col.heading ? size * 0.6 : 0 }),
    ];
    return sp(c.nextId(), `Content ${j + 1}`, { x: MX + j * (colW + GAP), y, cx: colW, cy: h }, { ph: `<p:ph sz="half" idx="${j + 1}"/>`, body: txBody(paras, 't', 'shrink') });
  });
  return header(s, c) + shapes.join('');
}

/** Fit an image of w×h pixels inside `box`, centred, aspect kept. */
function fitImage(w: number, h: number, box: Box): Box {
  const scale = Math.min(box.cx / w, box.cy / h);
  const cx = w * scale;
  const cy = h * scale;
  return { x: box.x + (box.cx - cx) / 2, y: box.y + (box.cy - cy) / 2, cx, cy };
}

function renderImage(s: DeckSlide, c: RenderCtx): string {
  const img = c.image(s.image!);
  const y = bodyTop(s);
  const h = SLIDE_H - y - Math.round(0.5 * IN);
  const out = [header(s, c)];
  let area: Box = { x: MX, y, cx: CONTENT_W, cy: h };
  if (s.bullets.length) {
    const textW = Math.round(CONTENT_W * 0.42);
    const tBox = { x: MX, y, cx: textW, cy: h };
    const size = fitSize(bulletMeasure(s.bullets), tBox.cx, tBox.cy, [22, 20, 18, 16, 14, 12]);
    out.push(sp(c.nextId(), 'Text', tBox, { txBox: true, body: txBody(bulletParas(s.bullets, size, c.p), 't', 'shrink') }));
    area = { x: MX + textW + GAP, y, cx: CONTENT_W - textW - GAP, cy: h };
  }
  const capH = s.caption ? Math.round(0.45 * IN) : 0;
  const picBox = fitImage(img.w, img.h, { ...area, cy: area.cy - capH });
  const alt = s.caption ?? s.title ?? img.name ?? 'Image';
  const id = c.nextId();
  out.push(`<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}" descr="${esc(oneLine(alt))}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>`
    + `<p:blipFill><a:blip r:embed="${img.rId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`
    + `<p:spPr>${xfrm(picBox)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`);
  if (s.caption) {
    out.push(sp(c.nextId(), 'Caption', { x: area.x, y: picBox.y + picBox.cy + Math.round(0.05 * IN), cx: area.cx, cy: capH }, {
      txBox: true,
      body: txBody([para(s.caption, { size: 14, color: c.p.muted, italic: true, align: 'ctr' })], 't'),
    }));
  }
  return out.join('');
}

function renderQuote(s: DeckSlide, c: RenderCtx): string {
  const top = s.title ? BODY_Y : Math.round(1.0 * IN);
  const h = SLIDE_H - top - Math.round(0.8 * IN);
  const barX = Math.round(1.2 * IN);
  const textX = barX + Math.round(0.35 * IN);
  const box = { x: textX, y: top, cx: SLIDE_W - textX - Math.round(1.2 * IN), cy: h };
  const q = s.quote!;
  const quoted = /^["“‘'«]/.test(q) ? q : `“${q}”`;
  const size = fitSize([{ len: quoted.length, indentPt: 0 }, ...(s.attribution ? [{ len: s.attribution.length + 2, indentPt: 0 }] : [])], box.cx, box.cy, [36, 32, 28, 24, 20, 18]);
  const attrSize = Math.max(14, Math.round(size * 0.55));
  const paras = [para([{ text: oneLine(quoted) }], { size, color: c.p.heading, italic: true, lineSpacing: 105 })];
  if (s.attribution) paras.push(para([{ text: `— ${oneLine(s.attribution)}` }], { size: attrSize, color: c.p.muted, spaceBefore: 14 }));
  // The accent bar spans the text block (estimated), centred like the text — not the whole slide.
  const textPt = lineCount(quoted.length, ptOf(box.cx - 2 * INSET), size) * size * 1.26 + (s.attribution ? attrSize * 1.2 + 14 : 0);
  const barH = Math.min(h, Math.round((textPt + 12) * PT));
  return header(s, c)
    + sp(c.nextId(), 'Quote bar', { x: barX, y: top + Math.round((h - barH) / 2), cx: Math.round(0.08 * IN), cy: barH }, { fill: c.p.accent })
    + sp(c.nextId(), 'Quote', box, { txBox: true, body: txBody(paras, 'ctr') });
}

function renderTable(s: DeckSlide, c: RenderCtx): string {
  const t = s.table!;
  const y = bodyTop(s);
  const box = { x: MX, y, cx: CONTENT_W, cy: SLIDE_H - y - Math.round(0.5 * IN) };
  const all = t.header.length ? [t.header, ...t.rows] : t.rows;
  const cols = Math.max(1, all[0]?.length ?? 1);
  // Column widths follow content length (clamped), so a label column does not starve a text column.
  const weights = Array.from({ length: cols }, (_, j) => Math.min(40, Math.max(6, ...all.map(r => (r[j] ?? '').length))));
  const sum = weights.reduce((a, b) => a + b, 0);
  const widths = weights.map(w => Math.floor((w / sum) * box.cx));
  widths[cols - 1] += box.cx - widths.reduce((a, b) => a + b, 0);
  const margin = Math.round(0.08 * IN);
  const fits = (sz: number) => all.reduce((h, r) => h + Math.max(...r.map((cell, j) => lineCount(cell.length, ptOf(widths[j] - 2 * margin), sz))) * sz * 1.2 + ptOf(2 * margin) + 2, 0) <= ptOf(box.cy);
  const size = [18, 16, 14, 12, 11, 10].find(fits) ?? 10;
  // Short tables breathe (up to 0.6 in a row); long ones pack to the text height.
  const rowH = Math.max(Math.round((size * 1.2 + 4) * PT + margin), Math.min(Math.round(0.6 * IN), Math.floor(box.cy / all.length)));
  const none = (tag: string) => `<a:${tag} w="12700" cmpd="sng"><a:noFill/></a:${tag}>`;
  const rule = `<a:lnB w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:srgbClr val="${c.p.line}"/></a:solidFill><a:prstDash val="solid"/><a:round/><a:headEnd type="none" w="med" len="med"/><a:tailEnd type="none" w="med" len="med"/></a:lnB>`;
  const cell = (v: string, head: boolean, band: boolean) => {
    const bg = head ? c.p.deep : band ? c.p.surface : c.p.bg;
    return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${para(v ? [{ text: v }] : [], { size, color: head ? c.p.onDeep : c.p.text, bold: head })}</a:txBody>`
      + `<a:tcPr marL="${margin}" marR="${margin}" marT="${Math.round(margin / 2)}" marB="${Math.round(margin / 2)}" anchor="ctr">`
      + `${none('lnL')}${none('lnR')}${none('lnT')}${rule}${fill(bg)}</a:tcPr></a:tc>`;
  };
  const rowsXml = all.map((r, i) => {
    const head = t.header.length > 0 && i === 0;
    const band = !head && (t.header.length ? i - 1 : i) % 2 === 1;
    return `<a:tr h="${rowH}">${r.map(v => cell(v, head, band)).join('')}</a:tr>`;
  }).join('');
  const id = c.nextId();
  const frame = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"${s.title ? ` descr="${esc(oneLine(s.title))}"` : ''}/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>`
    + `<p:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${rowH * all.length}"/></p:xfrm>`
    + `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="${t.header.length ? 1 : 0}" bandRow="1"/>`
    + `<a:tblGrid>${widths.map(w => `<a:gridCol w="${w}"/>`).join('')}</a:tblGrid>${rowsXml}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  return header(s, c) + frame;
}

function slideXml(s: DeckSlide, c: RenderCtx): string {
  const shapes = ({
    title: renderTitle, section: renderSection, bullets: renderBullets, 'two-column': renderTwoColumn,
    image: renderImage, quote: renderQuote, table: renderTable,
  } as const)[s.layout](s, c);
  const bg = s.layout === 'title' ? c.p.deep : c.p.bg;
  return `${XML_DECL}<p:sld ${NS}><p:cSld><p:bg><p:bgPr>${fill(bg)}<a:effectLst/></p:bgPr></p:bg><p:spTree>${GRP}${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function notesXml(notes: string): string {
  const paras = notes.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    .map(l => `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${esc(l)}</a:t></a:r></a:p>`).join('');
  return `${XML_DECL}<p:notes ${NS}><p:cSld><p:spTree>${GRP}`
    + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>'
    + `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp>`
    + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>';
}

// ── Package parts (theme, master, layouts, notes master, presentation) ───────

function themeXml(p: Palette, name: string): string {
  const c = (tag: string, v: string) => `<a:${tag}><a:srgbClr val="${v}"/></a:${tag}>`;
  const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const ln = (w: number) => `<a:ln w="${w}" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>`;
  const font = (tag: string) => `<a:${tag}><a:latin typeface="${FONT}"/><a:ea typeface=""/><a:cs typeface=""/></a:${tag}>`;
  return `${XML_DECL}<a:theme xmlns:a="${NS_A}" name="Digby ${name}"><a:themeElements>`
    + `<a:clrScheme name="Digby ${name}">${c('dk1', p.text)}${c('lt1', p.bg)}${c('dk2', p.heading)}${c('lt2', p.surface)}`
    + `${c('accent1', p.accent)}${c('accent2', p.deep)}${c('accent3', '0EA5E9')}${c('accent4', 'F59E0B')}${c('accent5', '10B981')}${c('accent6', 'EF4444')}`
    + `${c('hlink', p.accent)}${c('folHlink', p.muted)}</a:clrScheme>`
    + `<a:fontScheme name="Digby">${font('majorFont')}${font('minorFont')}</a:fontScheme>`
    + `<a:fmtScheme name="Digby"><a:fillStyleLst>${solid}${solid}${solid}</a:fillStyleLst>`
    + `<a:lnStyleLst>${ln(6350)}${ln(12700)}${ln(19050)}</a:lnStyleLst>`
    + '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
    + `<a:bgFillStyleLst>${solid}${solid}${solid}</a:bgFillStyleLst></a:fmtScheme>`
    + '</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';
}

const LVL_RPR = (sz: number, clr: string, b = false, major = false) =>
  `<a:defRPr sz="${sz}"${b ? ' b="1"' : ''} kern="1200"><a:solidFill><a:schemeClr val="${clr}"/></a:solidFill><a:latin typeface="+${major ? 'mj' : 'mn'}-lt"/><a:ea typeface="+${major ? 'mj' : 'mn'}-ea"/><a:cs typeface="+${major ? 'mj' : 'mn'}-cs"/></a:defRPr>`;

/** Placeholder shape for the master/layouts (prompt text lives only here — never on a slide). */
function phShape(id: number, name: string, ph: string, box: Box, prompt: string, anchor: 't' | 'ctr' | 'b', lst = ''): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr>`
    + `<p:spPr>${xfrm(box)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>`
    + `<p:txBody><a:bodyPr vert="horz" lIns="${INSET}" tIns="${INSET}" rIns="${INSET}" bIns="${INSET}" rtlCol="0" anchor="${anchor}"><a:normAutofit/></a:bodyPr><a:lstStyle>${lst}</a:lstStyle>`
    + `<a:p><a:r><a:rPr lang="en-US"/><a:t>${prompt}</a:t></a:r></a:p></p:txBody></p:sp>`;
}

const TITLE_BOX: Box = { x: MX, y: TITLE_Y, cx: CONTENT_W, cy: TITLE_H };
const BODY_BOX: Box = { x: MX, y: BODY_Y, cx: CONTENT_W, cy: BODY_H };

function masterXml(): string {
  const bullet = (lvl: number, marL: number, sz: number, ch: string) =>
    `<a:lvl${lvl}pPr marL="${marL}" indent="-285750" algn="l" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:lnSpc><a:spcPct val="100000"/></a:lnSpc><a:spcBef><a:spcPts val="1000"/></a:spcBef><a:buClr><a:schemeClr val="accent1"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="${ch}"/>${LVL_RPR(sz, 'tx1')}</a:lvl${lvl}pPr>`;
  return `${XML_DECL}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${GRP}`
    + phShape(2, 'Title Placeholder 1', '<p:ph type="title"/>', TITLE_BOX, 'Click to edit title', 'b')
    + phShape(3, 'Text Placeholder 2', '<p:ph type="body" idx="1"/>', BODY_BOX, 'Click to edit text', 't')
    + `</p:spTree></p:cSld><p:clrMap ${CLR_MAP}/>`
    + `<p:sldLayoutIdLst>${LAYOUTS.map((_, i) => `<p:sldLayoutId id="${2147483649 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldLayoutIdLst>`
    + '<p:txStyles>'
    + `<p:titleStyle><a:lvl1pPr algn="l" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:lnSpc><a:spcPct val="90000"/></a:lnSpc><a:spcBef><a:spcPct val="0"/></a:spcBef><a:buNone/>${LVL_RPR(3200, 'tx2', true, true)}</a:lvl1pPr></p:titleStyle>`
    + `<p:bodyStyle>${bullet(1, 342900, 2000, '•')}${bullet(2, 685800, 1800, '–')}</p:bodyStyle>`
    + `<p:otherStyle><a:defPPr><a:defRPr lang="en-US"/></a:defPPr><a:lvl1pPr marL="0" algn="l" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1">${LVL_RPR(1800, 'tx1')}</a:lvl1pPr></p:otherStyle>`
    + '</p:txStyles></p:sldMaster>';
}

function layoutXml(i: number): string {
  const { type, name } = LAYOUTS[i];
  const half = Math.round((CONTENT_W - GAP) / 2);
  const shapes: Record<string, string> = {
    title: phShape(2, 'Title 1', '<p:ph type="ctrTitle"/>', { x: Math.round(0.9 * IN), y: Math.round(1.9 * IN), cx: SLIDE_W - Math.round(1.8 * IN), cy: Math.round(2.1 * IN) }, 'Click to edit title', 'b', `<a:lvl1pPr><a:defRPr sz="4400"/></a:lvl1pPr>`)
      + phShape(3, 'Subtitle 2', '<p:ph type="subTitle" idx="1"/>', { x: Math.round(0.9 * IN), y: Math.round(4.4 * IN), cx: SLIDE_W - Math.round(1.8 * IN), cy: Math.round(1.5 * IN) }, 'Click to edit subtitle', 't', '<a:lvl1pPr marL="0" indent="0"><a:buNone/><a:defRPr sz="2200"/></a:lvl1pPr>'),
    obj: phShape(2, 'Title 1', '<p:ph type="title"/>', TITLE_BOX, 'Click to edit title', 'b')
      + phShape(3, 'Content Placeholder 2', '<p:ph idx="1"/>', BODY_BOX, 'Click to edit text', 't'),
    secHead: phShape(2, 'Title 1', '<p:ph type="title"/>', { x: Math.round(1.0 * IN), y: Math.round(2.0 * IN), cx: SLIDE_W - Math.round(1.6 * IN), cy: Math.round(1.8 * IN) }, 'Click to edit title', 'b', '<a:lvl1pPr><a:defRPr sz="4000"/></a:lvl1pPr>')
      + phShape(3, 'Text Placeholder 2', '<p:ph type="body" idx="1"/>', { x: Math.round(1.0 * IN), y: Math.round(3.95 * IN), cx: SLIDE_W - Math.round(1.6 * IN), cy: Math.round(1.4 * IN) }, 'Click to edit text', 't', '<a:lvl1pPr marL="0" indent="0"><a:buNone/><a:defRPr sz="2200"/></a:lvl1pPr>'),
    twoObj: phShape(2, 'Title 1', '<p:ph type="title"/>', TITLE_BOX, 'Click to edit title', 'b')
      + phShape(3, 'Content Placeholder 2', '<p:ph sz="half" idx="1"/>', { x: MX, y: BODY_Y, cx: half, cy: BODY_H }, 'Click to edit text', 't')
      + phShape(4, 'Content Placeholder 3', '<p:ph sz="half" idx="2"/>', { x: MX + half + GAP, y: BODY_Y, cx: half, cy: BODY_H }, 'Click to edit text', 't'),
    titleOnly: phShape(2, 'Title 1', '<p:ph type="title"/>', TITLE_BOX, 'Click to edit title', 'b'),
    blank: '',
  };
  return `${XML_DECL}<p:sldLayout ${NS} type="${type}" preserve="1"><p:cSld name="${name}"><p:spTree>${GRP}${shapes[type]}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
}

function notesMasterXml(): string {
  return `${XML_DECL}<p:notesMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}`
    + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr>'
    + '<p:spPr><a:xfrm><a:off x="381000" y="685800"/><a:ext cx="6096000" cy="3429000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="12700"><a:solidFill><a:prstClr val="black"/></a:solidFill></a:ln></p:spPr></p:sp>'
    + '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr>'
    + '<p:spPr><a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
    + '<p:txBody><a:bodyPr vert="horz" lIns="91440" tIns="45720" rIns="91440" bIns="45720" rtlCol="0"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Click to edit notes</a:t></a:r></a:p></p:txBody></p:sp>'
    + `</p:spTree></p:cSld><p:clrMap ${CLR_MAP}/>`
    + `<p:notesStyle><a:lvl1pPr marL="0" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1">${LVL_RPR(1200, 'tx1')}</a:lvl1pPr></p:notesStyle></p:notesMaster>`;
}

function relsXml(rels: { id: string; type: string; target: string }[]): string {
  return `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.map(r => `<Relationship Id="${r.id}" Type="${r.type}" Target="${r.target}"/>`).join('')}</Relationships>`;
}

const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

// ── Public API ────────────────────────────────────────────────────────────────

export interface GeneratedDeck {
  buffer: Buffer;
  title: string;
  slideCount: number;
  notesCount: number;
  imageCount: number;
}

/**
 * Render a validated outline as a .pptx. `images` maps every id named in
 * slides[].image to bytes the caller resolved from Digby's own storage; a
 * missing id, a non-PNG/JPEG payload or a breached image cap throws a
 * model-fixable Error. `now` pins the document timestamps (tests).
 */
export function generateDeck(outline: DeckOutline, images: Map<string, DeckImage> = new Map(), now: Date = new Date()): GeneratedDeck {
  const p = PALETTES[outline.theme];
  const parts: ZipInput[] = [];
  const media = new Map<string, { target: string; ext: 'png' | 'jpeg'; bytes: Buffer; w: number; h: number; name?: string }>();
  let mediaBytes = 0;

  const embed = (id: string, slideIndex: number) => {
    const known = media.get(id);
    if (known) return known;
    const img = images.get(id);
    if (!img) fail(`slides[${slideIndex}].image "${id}" could not be resolved to one of the user's stored images — use a File id from generate_image / list_files or an upload id from list_chat_uploads.`);
    const mime = sniffDeckImage(img!.bytes);
    if (!mime) fail(`slides[${slideIndex}].image "${id}"${img!.name ? ` (${img!.name})` : ''} is not a PNG or JPEG — a deck embeds only those two; drop the image or pick another.`);
    if (img!.bytes.length > DECK_LIMITS.imageBytes) fail(`slides[${slideIndex}].image "${id}" is ${(img!.bytes.length / 1024 / 1024).toFixed(1)} MB (max ${DECK_LIMITS.imageBytes / 1024 / 1024} MB per image).`);
    const size = imagePixelSize(img!.bytes, mime!);
    if (!size) fail(`slides[${slideIndex}].image "${id}" is a damaged ${mime === 'image/png' ? 'PNG' : 'JPEG'} (no readable size) — pick another image.`);
    if (media.size >= DECK_LIMITS.images) fail(`Too many images (max ${DECK_LIMITS.images} distinct images per deck).`);
    mediaBytes += img!.bytes.length;
    if (mediaBytes > DECK_LIMITS.totalImageBytes) fail(`The deck's images total more than ${DECK_LIMITS.totalImageBytes / 1024 / 1024} MB — use fewer or smaller images.`);
    const ext = mime === 'image/png' ? 'png' : 'jpeg';
    const entry = { target: `media/image${media.size + 1}.${ext}`, ext: ext as 'png' | 'jpeg', bytes: img!.bytes, w: size!.w, h: size!.h, name: img!.name };
    media.set(id, entry);
    return entry;
  };

  const slideParts: { xml: string; rels: { id: string; type: string; target: string }[]; notes?: string }[] = [];
  outline.slides.forEach((s, i) => {
    let shapeId = 2;
    const rels: { id: string; type: string; target: string }[] = [{ id: 'rId1', type: `${REL}/slideLayout`, target: `../slideLayouts/slideLayout${LAYOUT_OF[s.layout]}.xml` }];
    const slideRelOf = new Map<string, string>();
    const ctx: RenderCtx = {
      p,
      nextId: () => shapeId++,
      image: (id) => {
        const m = embed(id, i);
        let rId = slideRelOf.get(id);
        if (!rId) {
          rId = `rId${rels.length + 1}`;
          rels.push({ id: rId, type: `${REL}/image`, target: `../${m.target}` });
          slideRelOf.set(id, rId);
        }
        return { rId, target: m.target, w: m.w, h: m.h, name: m.name };
      },
    };
    const xml = slideXml(s, ctx);
    if (s.notes) rels.push({ id: `rId${rels.length + 1}`, type: `${REL}/notesSlide`, target: `../notesSlides/notesSlide${i + 1}.xml` });
    slideParts.push({ xml, rels, notes: s.notes });
  });

  const n = outline.slides.length;
  const notesCount = slideParts.filter(sp => sp.notes).length;

  // [Content_Types].xml first (conventional), then the package rels and the parts.
  const overrides = [
    ['/ppt/presentation.xml', `${CT}.presentation.main+xml`],
    ['/ppt/slideMasters/slideMaster1.xml', `${CT}.slideMaster+xml`],
    ...LAYOUTS.map((_, i) => [`/ppt/slideLayouts/slideLayout${i + 1}.xml`, `${CT}.slideLayout+xml`]),
    ...slideParts.map((_, i) => [`/ppt/slides/slide${i + 1}.xml`, `${CT}.slide+xml`]),
    ['/ppt/notesMasters/notesMaster1.xml', `${CT}.notesMaster+xml`],
    ...slideParts.flatMap((sp, i) => (sp.notes ? [[`/ppt/notesSlides/notesSlide${i + 1}.xml`, `${CT}.notesSlide+xml`]] : [])),
    ['/ppt/theme/theme1.xml', 'application/vnd.openxmlformats-officedocument.theme+xml'],
    ['/ppt/theme/theme2.xml', 'application/vnd.openxmlformats-officedocument.theme+xml'],
    ['/ppt/presProps.xml', `${CT}.presProps+xml`],
    ['/ppt/viewProps.xml', `${CT}.viewProps+xml`],
    ['/ppt/tableStyles.xml', `${CT}.tableStyles+xml`],
    ['/docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml'],
    ['/docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml'],
  ];
  parts.push({
    name: '[Content_Types].xml',
    data: `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Default Extension="png" ContentType="image/png"/>'
      + '<Default Extension="jpeg" ContentType="image/jpeg"/>'
      + overrides.map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`).join('')
      + '</Types>',
  });
  parts.push({
    name: '_rels/.rels',
    data: relsXml([
      { id: 'rId1', type: `${REL}/officeDocument`, target: 'ppt/presentation.xml' },
      { id: 'rId2', type: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', target: 'docProps/core.xml' },
      { id: 'rId3', type: `${REL}/extended-properties`, target: 'docProps/app.xml' },
    ]),
  });
  parts.push({
    name: 'docProps/core.xml',
    data: `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`
      + `<dc:title>${esc(oneLine(outline.title))}</dc:title><dc:creator>Digby</dc:creator><cp:lastModifiedBy>Digby</cp:lastModifiedBy>`
      + `<dcterms:created xsi:type="dcterms:W3CDTF">${isoSeconds(now)}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${isoSeconds(now)}</dcterms:modified></cp:coreProperties>`,
  });
  parts.push({
    name: 'docProps/app.xml',
    data: `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">`
      + `<Application>Digby</Application><PresentationFormat>Widescreen</PresentationFormat><Slides>${n}</Slides><Notes>${notesCount}</Notes></Properties>`,
  });

  // presentation.xml: master rId1, slides rId2…, then notes master / props / theme / table styles.
  const presRels = [
    { id: 'rId1', type: `${REL}/slideMaster`, target: 'slideMasters/slideMaster1.xml' },
    ...slideParts.map((_, i) => ({ id: `rId${i + 2}`, type: `${REL}/slide`, target: `slides/slide${i + 1}.xml` })),
  ];
  const tail = ['notesMaster', 'presProps', 'viewProps', 'theme', 'tableStyles'] as const;
  const tailTargets: Record<(typeof tail)[number], string> = {
    notesMaster: 'notesMasters/notesMaster1.xml', presProps: 'presProps.xml', viewProps: 'viewProps.xml', theme: 'theme/theme1.xml', tableStyles: 'tableStyles.xml',
  };
  tail.forEach((t, k) => presRels.push({ id: `rId${n + 2 + k}`, type: `${REL}/${t}`, target: tailTargets[t] }));
  parts.push({
    name: 'ppt/presentation.xml',
    data: `${XML_DECL}<p:presentation ${NS} saveSubsetFonts="1">`
      + '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
      + `<p:notesMasterIdLst><p:notesMasterId r:id="rId${n + 2}"/></p:notesMasterIdLst>`
      + `<p:sldIdLst>${slideParts.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst>`
      + `<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  });
  parts.push({ name: 'ppt/_rels/presentation.xml.rels', data: relsXml(presRels) });
  parts.push({ name: 'ppt/presProps.xml', data: `${XML_DECL}<p:presentationPr ${NS}/>` });
  parts.push({ name: 'ppt/viewProps.xml', data: `${XML_DECL}<p:viewPr ${NS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>` });
  parts.push({ name: 'ppt/tableStyles.xml', data: `${XML_DECL}<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>` });
  parts.push({ name: 'ppt/theme/theme1.xml', data: themeXml(p, outline.theme) });
  parts.push({ name: 'ppt/theme/theme2.xml', data: themeXml(PALETTES.light, 'notes') });
  parts.push({ name: 'ppt/slideMasters/slideMaster1.xml', data: masterXml() });
  parts.push({
    name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    data: relsXml([
      ...LAYOUTS.map((_, i) => ({ id: `rId${i + 1}`, type: `${REL}/slideLayout`, target: `../slideLayouts/slideLayout${i + 1}.xml` })),
      { id: `rId${LAYOUTS.length + 1}`, type: `${REL}/theme`, target: '../theme/theme1.xml' },
    ]),
  });
  LAYOUTS.forEach((_, i) => {
    parts.push({ name: `ppt/slideLayouts/slideLayout${i + 1}.xml`, data: layoutXml(i) });
    parts.push({ name: `ppt/slideLayouts/_rels/slideLayout${i + 1}.xml.rels`, data: relsXml([{ id: 'rId1', type: `${REL}/slideMaster`, target: '../slideMasters/slideMaster1.xml' }]) });
  });
  parts.push({ name: 'ppt/notesMasters/notesMaster1.xml', data: notesMasterXml() });
  parts.push({ name: 'ppt/notesMasters/_rels/notesMaster1.xml.rels', data: relsXml([{ id: 'rId1', type: `${REL}/theme`, target: '../theme/theme2.xml' }]) });
  slideParts.forEach((sp, i) => {
    parts.push({ name: `ppt/slides/slide${i + 1}.xml`, data: sp.xml });
    parts.push({ name: `ppt/slides/_rels/slide${i + 1}.xml.rels`, data: relsXml(sp.rels) });
    if (sp.notes) {
      parts.push({ name: `ppt/notesSlides/notesSlide${i + 1}.xml`, data: notesXml(sp.notes) });
      parts.push({
        name: `ppt/notesSlides/_rels/notesSlide${i + 1}.xml.rels`,
        data: relsXml([
          { id: 'rId1', type: `${REL}/notesMaster`, target: '../notesMasters/notesMaster1.xml' },
          { id: 'rId2', type: `${REL}/slide`, target: `../slides/slide${i + 1}.xml` },
        ]),
      });
    }
  });
  for (const m of media.values()) parts.push({ name: `ppt/${m.target}`, data: m.bytes, store: true });

  return { buffer: writeZip(parts), title: outline.title, slideCount: n, notesCount, imageCount: media.size };
}
