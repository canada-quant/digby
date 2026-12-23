/**
 * Progressive edit-in-place streaming consumer for messaging channels
 * (Telegram `editMessageText`, Slack `chat.update`, Discord webhook PATCH).
 *
 * Bridges incremental token deltas from an agent turn to a messaging platform
 * with:
 *   - adaptive edit interval throttling (default 900 ms minimum)
 *   - `_MAX_FLOOD_STRIKES = 3` consecutive rate-limit exponential backoff
 *   - `ensureClosedCodeFences()` so truncated partial markdown never breaks UI
 *   - incremental `<think>...</think>` stripping across arbitrary delta chunks
 *   - streaming `redactOutboundSecrets` (reusing `platform/secret-scan.ts`)
 *     with settled-boundary withholding so partial tokens never flash unmasked
 *   - `freshFinalAfterMs` stale-preview fresh-final delivery on long turns
 *   - `deliveredFinalMatches()` duplicate-final reconciliation
 */

import { redactOutboundSecrets } from '../platform/secret-scan';

export const _MAX_FLOOD_STRIKES = 3;
export const DEFAULT_MIN_EDIT_INTERVAL_MS = 900;
export const DEFAULT_MAX_EDIT_INTERVAL_MS = 15_000;
export const DEFAULT_BUFFER_THRESHOLD = 24;

// ── Markdown code-fence safety ───────────────────────────────────────────────

/** Escape triple backticks so text can be safely embedded inside an outer fence. */
export function escapeCodeFencesForDisplay(text: string): string {
  return typeof text === 'string' ? text.replace(/```/g, '\\`\\`\\`') : text;
}

/**
 * Return `[start, end]` of the opening ```` ``` ```` header line left open by
 * `text.slice(0, upto)`, or `null` when fences are balanced.
 */
export function openCodeFenceSpan(text: string, upto: number): [number, number] | null {
  const head = text.slice(0, upto);
  const count = (head.match(/```/g) ?? []).length;
  if (count % 2 === 0) return null;
  const start = head.lastIndexOf('```');
  const nl = text.indexOf('\n', start);
  return [start, nl < 0 ? text.length : nl];
}

/**
 * Close any unclosed triple-backtick code fence and/or orphaned inline backtick
 * so partial/truncated markdown renders cleanly on messaging platforms.
 */
export function ensureClosedCodeFences(text: string): string {
  if (typeof text !== 'string' || !text) return text;

  let out = text;
  const fenceCount = (out.match(/```/g) ?? []).length;
  if (fenceCount % 2 === 1) {
    out = out.replace(/\n+$/, '') + '\n```';
  }

  // Strip complete fenced blocks (and any trailing unclosed fence) before counting inline backticks.
  let withoutFences = out.replace(/```[\s\S]*?```/g, '');
  withoutFences = withoutFences.replace(/```[^`]*$/, '');

  const inlineCount = (withoutFences.match(/`/g) ?? []).length;
  if (inlineCount % 2 === 1) {
    out += '`';
  }
  return out;
}

// ── Incremental <think>...</think> filter ────────────────────────────────────

const OPEN_THINK_TAGS = ['<think>', '<thinking>', '<thought>', '<reasoning>'] as const;
const CLOSE_THINK_TAGS = ['</think>', '</thinking>', '</thought>', '</reasoning>'] as const;
const MAX_CLOSE_TAG_LEN = Math.max(...CLOSE_THINK_TAGS.map((t) => t.length));
const ORPHAN_CLOSE_RE = /<\/(?:think|thinking|thought|reasoning)>[ \t]*\r?\n?/gi;

function findFirstTag(buf: string, tags: readonly string[]): { idx: number; len: number } {
  const lower = buf.toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const tag of tags) {
    const idx = lower.indexOf(tag);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = tag.length;
    }
  }
  return { idx: bestIdx, len: bestLen };
}

function maxPartialSuffix(buf: string, tags: readonly string[]): number {
  const lower = buf.toLowerCase();
  let maxHeld = 0;
  for (const tag of tags) {
    const upper = Math.min(buf.length, tag.length - 1);
    for (let k = upper; k >= 1; k--) {
      if (lower.endsWith(tag.slice(0, k))) {
        if (k > maxHeld) maxHeld = k;
        break;
      }
    }
  }
  return maxHeld;
}

/**
 * Stateful progressive filter that removes `<think>...</think>` reasoning blocks
 * even when tags are split across streaming token boundaries.
 */
export class StreamingThinkFilter {
  private accumulated = '';
  private pending = '';
  private inThinkBlock = false;
  private trimLeadingWhitespace = false;

  private appendVisible(chunk: string): void {
    if (!chunk) return;
    let out = chunk;
    if (this.trimLeadingWhitespace && !this.accumulated) {
      out = out.replace(/^\s+/, '');
      if (out.length > 0) this.trimLeadingWhitespace = false;
    }
    this.accumulated += out;
  }

  private atBlockBoundary(buf: string, idx: number): boolean {
    const accBoundary = !this.accumulated || this.accumulated.endsWith('\n');
    if (idx === 0) return accBoundary;
    const preceding = buf.slice(0, idx);
    const lastNl = preceding.lastIndexOf('\n');
    if (lastNl === -1) return accBoundary && preceding.trim() === '';
    return preceding.slice(lastNl + 1).trim() === '';
  }

  private earliestOpenTag(buf: string): { idx: number; len: number } {
    const lower = buf.toLowerCase();
    let bestIdx = -1;
    let bestLen = 0;
    for (const tag of OPEN_THINK_TAGS) {
      let searchStart = 0;
      let idx: number;
      while ((idx = lower.indexOf(tag, searchStart)) !== -1) {
        if (this.atBlockBoundary(buf, idx)) {
          if (bestIdx === -1 || idx < bestIdx) {
            bestIdx = idx;
            bestLen = tag.length;
          }
          break;
        }
        searchStart = idx + 1;
      }
    }
    return { idx: bestIdx, len: bestLen };
  }

  push(delta: string): string {
    if (!delta) return '';
    let buf = this.pending + delta;
    this.pending = '';
    const startLen = this.accumulated.length;

    while (buf.length > 0) {
      if (this.inThinkBlock) {
        const close = findFirstTag(buf, CLOSE_THINK_TAGS);
        if (close.len > 0) {
          this.inThinkBlock = false;
          buf = buf.slice(close.idx + close.len);
          if (!this.accumulated) {
            this.trimLeadingWhitespace = true;
            buf = buf.replace(/^\s+/, '');
            if (buf.length > 0) this.trimLeadingWhitespace = false;
          }
        } else {
          this.pending = buf.length > MAX_CLOSE_TAG_LEN ? buf.slice(-MAX_CLOSE_TAG_LEN) : buf;
          break;
        }
      } else {
        const open = this.earliestOpenTag(buf);
        if (open.len > 0) {
          const prefix = buf.slice(0, open.idx).replace(ORPHAN_CLOSE_RE, '');
          this.appendVisible(prefix);
          this.inThinkBlock = true;
          buf = buf.slice(open.idx + open.len);
        } else {
          const held = maxPartialSuffix(buf, OPEN_THINK_TAGS);
          if (held > 0) {
            this.appendVisible(buf.slice(0, buf.length - held).replace(ORPHAN_CLOSE_RE, ''));
            this.pending = buf.slice(buf.length - held);
          } else {
            this.appendVisible(buf.replace(ORPHAN_CLOSE_RE, ''));
          }
          break;
        }
      }
    }
    return this.accumulated.slice(startLen);
  }

  /** Flush any non-think partial tag buffer at stream completion. */
  flush(): string {
    if (this.pending && !this.inThinkBlock) {
      const cleaned = this.pending.replace(ORPHAN_CLOSE_RE, '');
      const before = this.accumulated.length;
      this.appendVisible(cleaned);
      this.pending = '';
      return this.accumulated.slice(before);
    }
    this.pending = '';
    return '';
  }

  get text(): string {
    return this.accumulated;
  }

  get insideThink(): boolean {
    return this.inThinkBlock;
  }
}

/** One-shot helper matching `StreamingThinkFilter` semantics. */
export function stripThinkBlocks(text: string): string {
  const f = new StreamingThinkFilter();
  f.push(String(text ?? ''));
  f.flush();
  return f.text;
}

// ── Streaming secret redaction (settled-boundary withholding) ────────────────

const SECRET_PREFIX_LITERALS = [
  'sk-', 'pk_', 'rk_', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_',
  'AKIA', 'ASIA', 'xoxb-', 'xoxp-', 'xoxa-', 'xoxs-', 'xapp-',
  'eyJ', 'AIza', 'hf_', 'glpat-', 'npm_', 'pypi-', 'SG.', 'AC', 'mfa.',
  'AGE-SECRET-KEY-1', 'LS0tLS1CRUdJTi',
] as const;

const OPEN_SECRET_LABEL_RE =
  /(?:(?:proxy-)?authorization\s*(?::\s*(?:\S+[ \t]+)?\S*)?|\bbearer\s+\S*|(?:api[_-]?key|token|secret|password|passwd|pwd|private[_-]?key|access[_-]?key|client[_-]?secret|webhook[_-]?secret)\s*[:=]\s*(?:"[^"\n]*|'[^'\n]*|\S*))$/i;

const PEM_BEGIN_RE = /-----BEGIN(?:[A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|[A-Z0-9 ]*-{0,4}$)/g;
const PEM_END_RE = /-----END[A-Z0-9 ]*-----/g;
const PEM_BEGIN_LITERAL = '-----BEGIN';

/**
 * Find the safe settled prefix index for streaming secret redaction so a
 * mid-arrival credential (e.g. `sk-proj-ab...`, `Authorization: Bearer ...`,
 * or an unclosed PEM private key block) is withheld until complete rather than
 * flashed in plaintext in an intermediate preview edit.
 */
export function streamingSettledBoundary(text: string): number {
  if (!text) return 0;
  let end = text.length;

  // 1. Unclosed PEM private key block or trailing partial "-----BEGIN".
  const pemScanStart = Math.max(0, text.length - 16_384);
  PEM_BEGIN_RE.lastIndex = pemScanStart;
  let m: RegExpExecArray | null;
  while ((m = PEM_BEGIN_RE.exec(text)) !== null) {
    PEM_END_RE.lastIndex = m.index + m[0].length;
    const close = PEM_END_RE.exec(text);
    if (!close) {
      end = Math.min(end, m.index);
      break;
    }
  }
  const pemTail = text.slice(Math.max(0, end - PEM_BEGIN_LITERAL.length), end);
  for (let k = pemTail.length; k >= 3; k--) {
    if (PEM_BEGIN_LITERAL.startsWith(pemTail.slice(-k))) {
      end = Math.min(end, end - k);
      break;
    }
  }

  // 2. Trailing open credential label (`Authorization: Bearer ...`, `api_key=...`).
  const tailWindowStart = Math.max(0, end - 512);
  const tailSlice = text.slice(tailWindowStart, end);
  const labelMatch = OPEN_SECRET_LABEL_RE.exec(tailSlice);
  if (labelMatch) {
    end = Math.min(end, tailWindowStart + labelMatch.index);
  }

  // 3. Trailing in-progress non-whitespace token that starts like a known secret prefix
  //    or would be redacted if completed.
  const wsIdx = Math.max(
    text.lastIndexOf(' ', end - 1),
    text.lastIndexOf('\n', end - 1),
    text.lastIndexOf('\t', end - 1),
    text.lastIndexOf('\r', end - 1),
  );
  const tokenStart = wsIdx + 1;
  if (tokenStart < end) {
    const token = text.slice(tokenStart, end);
    const cleanedToken = token.replace(/^["'`([{:]+/, '');
    const mayBeSecretPrefix = SECRET_PREFIX_LITERALS.some(
      (lit) => cleanedToken.startsWith(lit) || (cleanedToken.length >= 2 && lit.startsWith(cleanedToken)),
    );
    if (mayBeSecretPrefix) {
      end = Math.min(end, tokenStart);
    } else if (cleanedToken.length >= 6 && cleanedToken.length <= 256) {
      const probe = `${text.slice(Math.max(0, tokenStart - 64), end)}Q7mZ2xW9rT4kL8vB3nH6pD1sF5gJ0cYa`;
      const probed = redactOutboundSecrets(probe);
      if (probed.applied && probed.hits.length > 0) {
        end = Math.min(end, tokenStart);
      }
    }
  }

  return Math.max(0, end);
}

/**
 * Redact outbound secrets in streaming text. When `final` is false, holds back
 * any unsettled tail that might still be completing a secret token.
 */
export function redactStreamingText(raw: string, opts: { final?: boolean } = {}): string {
  const input = String(raw ?? '');
  if (!input) return '';
  if (opts.final) {
    return redactOutboundSecrets(input).text;
  }
  const boundary = streamingSettledBoundary(input);
  if (boundary <= 0) return '';
  return redactOutboundSecrets(input.slice(0, boundary)).text;
}

// ── ChannelStreamConsumer ────────────────────────────────────────────────────

export interface ChannelStreamSendResult {
  ok: boolean;
  messageId?: string;
  status?: number;
  retryAfterMs?: number;
  error?: string;
  /** True when the target is permanently unreachable (403 blocked / chat gone). */
  permanent?: boolean;
}

export interface ChannelStreamTransport {
  /** Send the initial preview message and return its platform message id/ts. */
  sendInitial(text: string): Promise<ChannelStreamSendResult>;
  /** Edit the existing preview message in place. */
  editMessage(messageId: string, text: string): Promise<ChannelStreamSendResult>;
  /** Optional: delete stale preview after sending a fresh final message. */
  deleteMessage?(messageId: string): Promise<boolean>;
  /** Optional: send a fresh final message (defaults to `sendInitial`). */
  sendFreshFinal?(text: string): Promise<ChannelStreamSendResult>;
  /** Max characters per single platform message. */
  maxLength?: number;
}

export interface ChannelStreamConsumerOptions {
  /** Minimum ms between intermediate preview edits (default 900). */
  minEditIntervalMs?: number;
  /** Upper ceiling for exponential flood backoff (default 15_000). */
  maxEditIntervalMs?: number;
  /** Minimum visible character delta before firing an intermediate edit (default 24). */
  bufferThreshold?: number;
  /** Optional streaming cursor appended to intermediate previews (stripped on final). */
  cursor?: string;
  /**
   * If > 0 and the preview has been visible for at least this many ms by finalize,
   * send a fresh final message so the platform timestamp reflects completion time.
   */
  freshFinalAfterMs?: number;
  /** Max single-message length (defaults to `transport.maxLength ?? 4000`). */
  maxLength?: number;
  /** Strip `<think>...</think>` blocks progressively (default true). */
  stripThink?: boolean;
  /** Apply streaming outbound secret redaction (default true). */
  redactSecrets?: boolean;
  /** Close unclosed code fences on preview/truncated payloads (default true). */
  closeFences?: boolean;
  /** Injectable clock for deterministic tests (default Date.now). */
  now?: () => number;
}

export interface ChannelStreamFinalizeResult {
  delivered: boolean;
  mode: 'edited' | 'fresh_final' | 'initial' | 'unchanged' | 'none';
  messageId?: string;
  deliveredText: string;
  floodStrikes: number;
  editsCount: number;
  editsDisabled: boolean;
}

function isRateLimitFailure(res: ChannelStreamSendResult): boolean {
  if (res.ok) return false;
  if (res.status === 429) return true;
  if (typeof res.retryAfterMs === 'number' && res.retryAfterMs > 0) return true;
  return /\b429\b|rate.?limit|too many requests|flood|retry.?after/i.test(String(res.error ?? ''));
}

function clipPreview(text: string, maxLength: number, cursor: string, closeFences: boolean): string {
  const budget = Math.max(16, maxLength - cursor.length - (closeFences ? 8 : 0));
  let body = text.length > budget ? `${text.slice(0, Math.max(1, budget - 1))}…` : text;
  if (closeFences) body = ensureClosedCodeFences(body);
  return cursor ? `${body}${cursor}` : body;
}

export class ChannelStreamConsumer {
  static readonly _MAX_FLOOD_STRIKES = _MAX_FLOOD_STRIKES;

  private readonly transport: ChannelStreamTransport;
  private readonly minEditIntervalMs: number;
  private readonly maxEditIntervalMs: number;
  private readonly bufferThreshold: number;
  private readonly cursor: string;
  private readonly freshFinalAfterMs: number;
  private readonly maxLength: number;
  private readonly stripThink: boolean;
  private readonly redactSecrets: boolean;
  private readonly closeFences: boolean;
  private readonly now: () => number;

  private readonly thinkFilter = new StreamingThinkFilter();
  private rawText = '';
  private messageId: string | undefined;
  private firstSentAt: number | null = null;
  private lastEditAt = 0;
  private currentEditIntervalMs: number;
  private floodStrikes = 0;
  private editsDisabled = false;
  private editsCount = 0;
  private lastSentText = '';
  private deliveredFinalText: string | null = null;
  private finalized = false;
  private pendingChain: Promise<void> = Promise.resolve();
  private deferredTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(transport: ChannelStreamTransport, opts: ChannelStreamConsumerOptions = {}) {
    this.transport = transport;
    this.minEditIntervalMs = Math.max(50, opts.minEditIntervalMs ?? DEFAULT_MIN_EDIT_INTERVAL_MS);
    this.maxEditIntervalMs = Math.max(this.minEditIntervalMs, opts.maxEditIntervalMs ?? DEFAULT_MAX_EDIT_INTERVAL_MS);
    this.bufferThreshold = Math.max(1, opts.bufferThreshold ?? DEFAULT_BUFFER_THRESHOLD);
    this.cursor = opts.cursor ?? '';
    this.freshFinalAfterMs = Math.max(0, opts.freshFinalAfterMs ?? 0);
    this.maxLength = Math.max(64, opts.maxLength ?? transport.maxLength ?? 4000);
    this.stripThink = opts.stripThink ?? true;
    this.redactSecrets = opts.redactSecrets ?? true;
    this.closeFences = opts.closeFences ?? true;
    this.now = opts.now ?? Date.now;
    this.currentEditIntervalMs = this.minEditIntervalMs;
  }

  get currentIntervalMs(): number {
    return this.currentEditIntervalMs;
  }

  get currentFloodStrikes(): number {
    return this.floodStrikes;
  }

  get isEditsDisabled(): boolean {
    return this.editsDisabled;
  }

  get previewMessageId(): string | undefined {
    return this.messageId;
  }

  get totalEdits(): number {
    return this.editsCount;
  }

  /** Feed one incremental token delta from the model stream. */
  onDelta(delta: string): void {
    if (this.finalized || !delta) return;
    if (this.stripThink) {
      this.thinkFilter.push(delta);
    } else {
      this.rawText += delta;
    }
    if (this.editsDisabled) return;

    const visible = this.currentVisibleText(false);
    if (!visible.trim()) return;

    const growth = visible.length - this.lastSentText.length;
    if (this.messageId && growth < this.bufferThreshold) return;
    if (!this.messageId && visible.trim().length < this.bufferThreshold) return;

    const elapsed = this.now() - this.lastEditAt;
    if (this.lastEditAt === 0 || elapsed >= this.currentEditIntervalMs) {
      this.enqueuePreviewPush();
    } else if (!this.deferredTimer) {
      const waitMs = Math.max(1, this.currentEditIntervalMs - elapsed);
      this.deferredTimer = setTimeout(() => {
        this.deferredTimer = null;
        if (!this.finalized && !this.editsDisabled) {
          this.enqueuePreviewPush();
        }
      }, waitMs);
      (this.deferredTimer as any)?.unref?.();
    }
  }

  /** Wait for any currently scheduled preview push to settle. */
  async flushPending(): Promise<void> {
    await this.pendingChain;
  }

  private currentVisibleText(final: boolean, override?: string): string {
    let base: string;
    if (override !== undefined) {
      base = this.stripThink ? stripThinkBlocks(override) : override;
    } else {
      base = this.stripThink ? this.thinkFilter.text : this.rawText;
    }
    const clean = this.redactSecrets ? redactStreamingText(base, { final }) : base;
    return clean;
  }

  private enqueuePreviewPush(): void {
    this.pendingChain = this.pendingChain
      .then(() => this.pushPreviewOnce())
      .catch(() => { /* preview errors never crash the turn */ });
  }

  private async pushPreviewOnce(): Promise<void> {
    if (this.finalized || this.editsDisabled) return;
    const now = this.now();
    if (this.lastEditAt > 0 && now - this.lastEditAt < this.currentEditIntervalMs) return;

    const visible = this.currentVisibleText(false).trim();
    if (!visible) return;
    const payload = clipPreview(visible, this.maxLength, this.cursor, this.closeFences);
    if (payload === this.lastSentText) return;

    this.lastEditAt = now;
    let res: ChannelStreamSendResult;
    if (!this.messageId) {
      res = await this.transport.sendInitial(payload);
      if (res.ok) {
        this.messageId = res.messageId;
        this.firstSentAt = now;
        this.lastSentText = payload;
        this.recordSuccess();
      } else {
        this.recordFailure(res);
      }
      return;
    }

    res = await this.transport.editMessage(this.messageId, payload);
    if (res.ok) {
      this.editsCount += 1;
      this.lastSentText = payload;
      this.recordSuccess();
    } else {
      this.recordFailure(res);
    }
  }

  private recordSuccess(): void {
    this.floodStrikes = 0;
    if (this.currentEditIntervalMs > this.minEditIntervalMs) {
      this.currentEditIntervalMs = Math.max(
        this.minEditIntervalMs,
        Math.floor(this.currentEditIntervalMs * 0.75),
      );
    }
  }

  private recordFailure(res: ChannelStreamSendResult): void {
    if (res.permanent) {
      this.editsDisabled = true;
      return;
    }
    if (isRateLimitFailure(res)) {
      this.floodStrikes += 1;
      const retryFloor = typeof res.retryAfterMs === 'number' && res.retryAfterMs > 0 ? res.retryAfterMs : 0;
      this.currentEditIntervalMs = Math.min(
        this.maxEditIntervalMs,
        Math.max(this.currentEditIntervalMs * 2, retryFloor),
      );
      if (this.floodStrikes >= _MAX_FLOOD_STRIKES) {
        this.editsDisabled = true;
      }
    }
  }

  private shouldSendFreshFinal(): boolean {
    if (this.freshFinalAfterMs <= 0 || !this.messageId || this.firstSentAt === null) {
      return false;
    }
    return this.now() - this.firstSentAt >= this.freshFinalAfterMs;
  }

  /**
   * Finalize the stream and reconcile the final visible message.
   * Safe to call once at turn end; subsequent calls return the recorded result.
   */
  async finalize(finalTextOverride?: string): Promise<ChannelStreamFinalizeResult> {
    if (this.deferredTimer) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = null;
    }
    this.finalized = true;
    await this.pendingChain;

    if (this.stripThink) {
      this.thinkFilter.flush();
    }

    const clean = this.currentVisibleText(true, finalTextOverride).trim();
    if (!clean) {
      return {
        delivered: false,
        mode: 'none',
        messageId: this.messageId,
        deliveredText: '',
        floodStrikes: this.floodStrikes,
        editsCount: this.editsCount,
        editsDisabled: this.editsDisabled,
      };
    }

    const finalPayload = this.closeFences ? ensureClosedCodeFences(clean) : clean;
    const fitsSingleMessage = finalPayload.length <= this.maxLength;

    // 1. Stale preview on a long turn → send a fresh final message so completion timestamp is accurate.
    if (this.messageId && (this.shouldSendFreshFinal() || !fitsSingleMessage)) {
      const freshSender = this.transport.sendFreshFinal ?? this.transport.sendInitial;
      const freshRes = await freshSender(finalPayload);
      if (freshRes.ok) {
        const oldPreviewId = this.messageId;
        if (freshRes.messageId) this.messageId = freshRes.messageId;
        if (this.transport.deleteMessage && oldPreviewId && oldPreviewId !== this.messageId) {
          await this.transport.deleteMessage(oldPreviewId).catch(() => false);
        }
        this.lastSentText = finalPayload;
        this.deliveredFinalText = finalPayload;
        return {
          delivered: true,
          mode: 'fresh_final',
          messageId: this.messageId,
          deliveredText: finalPayload,
          floodStrikes: this.floodStrikes,
          editsCount: this.editsCount,
          editsDisabled: this.editsDisabled,
        };
      }
      // If fresh final failed and it still fits in one message, fall through to edit-in-place.
    }

    // 2. Edit existing preview in place (skip redundant edit if byte-identical).
    if (this.messageId && fitsSingleMessage) {
      if (finalPayload === this.lastSentText) {
        this.deliveredFinalText = finalPayload;
        return {
          delivered: true,
          mode: 'unchanged',
          messageId: this.messageId,
          deliveredText: finalPayload,
          floodStrikes: this.floodStrikes,
          editsCount: this.editsCount,
          editsDisabled: this.editsDisabled,
        };
      }
      const editRes = await this.transport.editMessage(this.messageId, finalPayload);
      if (editRes.ok) {
        this.editsCount += 1;
        this.lastSentText = finalPayload;
        this.deliveredFinalText = finalPayload;
        return {
          delivered: true,
          mode: 'edited',
          messageId: this.messageId,
          deliveredText: finalPayload,
          floodStrikes: this.floodStrikes,
          editsCount: this.editsCount,
          editsDisabled: this.editsDisabled,
        };
      }
      this.recordFailure(editRes);
    }

    // 3. No preview yet (or edit failed) → send final as a fresh message.
    const sender = this.transport.sendFreshFinal ?? this.transport.sendInitial;
    const sendRes = await sender(finalPayload);
    if (sendRes.ok) {
      if (sendRes.messageId) this.messageId = sendRes.messageId;
      this.lastSentText = finalPayload;
      this.deliveredFinalText = finalPayload;
      return {
        delivered: true,
        mode: this.firstSentAt !== null ? 'fresh_final' : 'initial',
        messageId: this.messageId,
        deliveredText: finalPayload,
        floodStrikes: this.floodStrikes,
        editsCount: this.editsCount,
        editsDisabled: this.editsDisabled,
      };
    }

    this.recordFailure(sendRes);
    return {
      delivered: false,
      mode: 'none',
      messageId: this.messageId,
      deliveredText: '',
      floodStrikes: this.floodStrikes,
      editsCount: this.editsCount,
      editsDisabled: this.editsDisabled,
    };
  }

  /**
   * Duplicate-final reconciliation: returns true when the consumer has already
   * delivered a final message equivalent to `finalText`, so the caller must NOT
   * send a duplicate final reply.
   */
  deliveredFinalMatches(finalText: string): boolean {
    if (this.deliveredFinalText === null) return false;
    const normalizedDelivered = this.deliveredFinalText.trim();
    if (!normalizedDelivered) return false;
    const cleaned = this.currentVisibleText(true, finalText).trim();
    const expected = this.closeFences ? ensureClosedCodeFences(cleaned) : cleaned;
    return normalizedDelivered === expected.trim() || normalizedDelivered === cleaned;
  }
}

// ── Built-in platform transport factories ────────────────────────────────────

export function createTelegramStreamTransport(args: {
  chatId: string | number;
  messageThreadId?: number;
  sendInitial: (chatId: string | number, text: string, opts?: { messageThreadId?: number }) => Promise<ChannelStreamSendResult>;
  editMessage: (chatId: string | number, messageId: string | number, text: string, opts?: { messageThreadId?: number }) => Promise<ChannelStreamSendResult>;
  deleteMessage?: (chatId: string | number, messageId: string | number) => Promise<boolean>;
}): ChannelStreamTransport {
  const opts = args.messageThreadId ? { messageThreadId: args.messageThreadId } : undefined;
  return {
    maxLength: 4000,
    sendInitial: (text) => args.sendInitial(args.chatId, text, opts),
    editMessage: (messageId, text) => args.editMessage(args.chatId, messageId, text, opts),
    ...(args.deleteMessage ? { deleteMessage: (messageId) => args.deleteMessage!(args.chatId, messageId) } : {}),
  };
}

export function createSlackStreamTransport(args: {
  channelId: string;
  threadTs?: string;
  postMessage: (target: { channelId: string; threadTs?: string }, text: string) => Promise<ChannelStreamSendResult>;
  updateMessage: (target: { channelId: string; ts: string }, text: string) => Promise<ChannelStreamSendResult>;
}): ChannelStreamTransport {
  return {
    maxLength: 3500,
    sendInitial: (text) => args.postMessage({ channelId: args.channelId, threadTs: args.threadTs }, text),
    editMessage: (ts, text) => args.updateMessage({ channelId: args.channelId, ts }, text),
  };
}

export function createDiscordStreamTransport(args: {
  applicationId: string;
  interactionToken: string;
  tokenExpiresAt?: number;
  editMessage: (
    target: { applicationId: string; interactionToken: string; messageId?: string; tokenExpiresAt?: number },
    text: string,
  ) => Promise<ChannelStreamSendResult>;
  sendFreshFinal?: (text: string) => Promise<ChannelStreamSendResult>;
}): ChannelStreamTransport {
  return {
    maxLength: 1900,
    // Discord deferred interactions already have an `@original` placeholder to edit.
    sendInitial: async (text) => {
      const r = await args.editMessage(
        { applicationId: args.applicationId, interactionToken: args.interactionToken, messageId: '@original', tokenExpiresAt: args.tokenExpiresAt },
        text,
      );
      return r.ok ? { ...r, messageId: r.messageId ?? '@original' } : r;
    },
    editMessage: (messageId, text) =>
      args.editMessage(
        { applicationId: args.applicationId, interactionToken: args.interactionToken, messageId, tokenExpiresAt: args.tokenExpiresAt },
        text,
      ),
    ...(args.sendFreshFinal ? { sendFreshFinal: args.sendFreshFinal } : {}),
  };
}
