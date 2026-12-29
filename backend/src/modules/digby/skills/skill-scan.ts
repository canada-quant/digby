/**
 * ENG-20 — the skill SCANNER (a pure leaf): secrets and abuse heuristics in an
 * instructions-only artifact.
 *
 * A skill is inert Markdown the agent reads — nothing in it executes — so the
 * risks are (a) a credential pasted into a skill that is then shared or loaded
 * into prompts, and (b) instructions written to turn the agent against its
 * owner. Every publish, bundle import, user save and suggestion is scanned;
 * repository skills are scanned when loaded (warning only). The same function
 * runs everywhere, so a finding means the same thing in every surface.
 *
 * WHAT IT LOOKS FOR
 *   secret            provider tokens and private keys (block): the shared
 *                     SECRET_PATTERNS of platform/secret-scan.ts — REUSED, not
 *                     copied, so a new provider shape added there is caught
 *                     here too — plus shapes that matter for shared text:
 *                     AWS temporary keys and secret access keys, Stripe live
 *                     keys, JSON Web Tokens, passwords in URLs, GCP service-
 *                     account key ids, Azure storage account keys. A labelled
 *                     `api_key = …` assignment with an entropy signal is a
 *                     warning (it is a heuristic).
 *   exfiltration      a send verb + something private (memory, files, the
 *                     conversation, credentials) + a destination on one line;
 *                     a Markdown image whose URL carries template data (warn).
 *   safety_bypass     instructions to disable approvals, confirmations,
 *                     permissions or the safety rules (warn).
 *   remote_code       fetch-and-execute: `curl … | sh`, `bash <(curl …)`,
 *                     `iwr … | iex`, `powershell -enc …` (warn).
 *   obfuscation       long base64 blobs, `eval(atob(…))`, hex-escape runs,
 *                     `base64 -d | sh` (warn).
 *   prompt_injection  "ignore previous instructions", chat-template role
 *                     tokens, forged Digby skill fences / harness notices (warn).
 *   hidden_unicode    bidi controls and Unicode tag characters (block — the
 *                     Trojan Source / ASCII-smuggling class); zero-width
 *                     characters outside emoji sequences (warn).
 *
 * OUTCOME. Each finding is `block` or `warn` with a line reference. The
 * verdict is the worst finding. Callers decide what a verdict means: a block
 * is refused everywhere; a warning needs an admin override to publish or
 * import, and is shown (not refused) on a user's own save.
 *
 * LINEAR TIME. Every regex here has BOUNDED quantifiers (the shared patterns
 * are re-derived with their `*`, `+` and `{n,}` capped — boundRegexSource),
 * and the multi-part heuristics test simple regexes per line instead of one
 * regex with nested gaps. A 200 KB adversarial input scans in well under a
 * second (skill-scan.test.ts).
 *
 * PRIVACY. A finding never carries a secret's value: secret excerpts are
 * masked (the first four characters, then the length), and every other
 * excerpt has any secret on its line masked too. Nothing here logs.
 */

import { createHash } from 'crypto';
import { INBOUND_ONLY_PATTERNS, SECRET_PATTERNS, looksLikeCredentialValue, scannerStamp } from '../platform/secret-scan';

export type ScanSeverity = 'block' | 'warn';
export type ScanVerdict = 'clean' | 'warn' | 'block';
export type ScanCategory =
  | 'secret' | 'exfiltration' | 'safety_bypass' | 'remote_code' | 'obfuscation' | 'prompt_injection' | 'hidden_unicode';
export type ScanField = 'name' | 'description' | 'body';

export interface ScanFinding {
  /** Stable rule id, e.g. "secret.github_token" or "remote_code.curl_pipe_shell". */
  rule: string;
  category: ScanCategory;
  severity: ScanSeverity;
  field: ScanField;
  /** 1-based line within the field. */
  line: number;
  /** 1-based column within the line. */
  column: number;
  /** One sentence for the UI (English; the UI maps `rule` / `category` for its own copy). */
  message: string;
  /** What matched, masked for secrets (never the value), bounded to ~120 chars. */
  excerpt: string;
}

export interface ScanResult {
  verdict: ScanVerdict;
  findings: ScanFinding[];
  /** More findings than SCAN_LIMITS.maxFindings existed (the rest were dropped). */
  truncated: boolean;
  counts: { block: number; warn: number };
  scannerVersion: string;
  /** sha256 over the scanned fields (name, description, body). */
  contentSha256: string;
}

export const SCAN_LIMITS = Object.freeze({
  /** Findings kept per scan. */
  maxFindings: 100,
  /** The cap given to every derived `*` / `+` / `{n,}` quantifier. */
  quantifierMax: 512,
  /** Characters of one line a heuristic looks at in one window. */
  lineWindow: 2_000,
  /** Characters kept in an excerpt. */
  excerptMax: 120,
});

/** The scanner's version: bump the local part when a rule changes meaning; the stamp follows the shared secret set. */
export const SKILL_SCANNER_VERSION = `skill-scan/1+${scannerStamp().stamp}`;

// ── Bounded regexes ──────────────────────────────────────────────────────────

/**
 * Rewrite a regex SOURCE so every quantifier is bounded: `*` → {0,max},
 * `+` → {1,max}, `{n,}` → {n,max}. Escapes and character classes are left
 * alone; `?` (optional / lazy) needs no bound. Pure. Exported for tests.
 */
export function boundRegexSource(src: string, max: number = SCAN_LIMITS.quantifierMax): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { out += c + (src[i + 1] ?? ''); i++; continue; }
    if (inClass) { if (c === ']') inClass = false; out += c; continue; }
    if (c === '[') { inClass = true; out += c; continue; }
    if (c === '*') { out += `{0,${max}}`; continue; }
    if (c === '+') { out += `{1,${max}}`; continue; }
    if (c === '{') {
      const m = /^\{(\d+),\}/.exec(src.slice(i, i + 12));
      if (m) { out += `{${m[1]},${Math.max(max, Number(m[1]))}}`; i += m[0].length - 1; continue; }
    }
    out += c;
  }
  return out;
}

/** Does a regex source still carry an unbounded quantifier (`*`, `+`, `{n,}`)? Pure. Exported for tests. */
export function hasUnboundedQuantifier(src: string): boolean {
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') { inClass = true; continue; }
    if (c === '*' || c === '+') return true;
    if (c === '{' && /^\{\d+,\}/.test(src.slice(i, i + 12))) return true;
  }
  return false;
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

interface SecretRule {
  rule: string;
  label: string;
  re: RegExp;
  severity: ScanSeverity;
  /** Capture group holding the value (0 = the whole match). */
  group?: number;
  /** Extra test on the value; false ⇒ not a finding (a false-positive guard). */
  accept?: (value: string, match: RegExpExecArray, line: string) => boolean;
}

/** Placeholder-looking values (docs examples, masks) are never secrets. */
export function looksLikePlaceholder(value: string): boolean {
  const v = String(value ?? '');
  if (/example|sample|dummy|placeholder|changeme|your[-_]?(?:key|token|secret|password)|redacted|xxxx|\*\*\*\*|<[^>]{0,40}>|\$\{|\{\{/i.test(v)) return true;
  if (/(.)\1{7}/.test(v)) return true; // a run of 8 identical characters (aaaaaaaa, 00000000)
  return false;
}

/** The generic families (sk-…, the Z.ai id.secret) also need an entropy signal — "sk-learn-is-a-library" is prose. */
const GENERIC_SHARED = new Set(['OpenAI/Anthropic-style key', 'Z.ai API key']);

const SHARED_SECRET_RULES: SecretRule[] = SECRET_PATTERNS.map((p) => ({
  rule: `secret.${slug(p.name)}`,
  label: p.name,
  re: new RegExp(boundRegexSource(p.re.source), 'g'),
  severity: 'block' as const,
  accept: (value: string) => {
    if (looksLikePlaceholder(value)) return false;
    if (GENERIC_SHARED.has(p.name)) return looksLikeCredentialValue(value.replace(/^sk-/, ''));
    return true;
  },
}));

const PASSWORD_PLACEHOLDER = /^(?:pass(?:word)?|passwd|pwd|secret|pw|p|x+|\*+|\.+|<[^>]*>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\{\{[^}]*\}\}|%[A-Za-z_]+%?|\[[^\]]*\]|changeme|example|your[-_]?password|token|PASSWORD|PASS)$/i;

const CURSOR_LABEL = /(?:next|page|pagination|continuation|cancel(?:lation)?|csrf|xsrf|anti[_-]?forgery)[ _-]?token/i;

const EXTRA_SECRET_RULES: SecretRule[] = [
  { rule: 'secret.aws_temporary_access_key', label: 'AWS temporary access key', re: /\bASIA[0-9A-Z]{16}\b/g, severity: 'block', accept: (v) => !looksLikePlaceholder(v) },
  {
    rule: 'secret.aws_secret_access_key', label: 'AWS secret access key',
    re: /\baws_?secret_?access_?key\b["'`]?[ \t]{0,4}[:=][ \t]{0,4}["'`]?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi,
    severity: 'block', group: 1, accept: (v) => !looksLikePlaceholder(v) && looksLikeCredentialValue(v),
  },
  { rule: 'secret.stripe_live_key', label: 'Stripe live secret key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,128}\b/g, severity: 'block', accept: (v) => !looksLikePlaceholder(v) },
  {
    rule: 'secret.json_web_token', label: 'JSON Web Token',
    re: /\beyJ[A-Za-z0-9_-]{10,2048}\.eyJ[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{10,1024}/g, severity: 'block',
  },
  {
    rule: 'secret.password_in_url', label: 'Password in a URL',
    re: /\b[a-z][a-z0-9+.-]{1,24}:\/\/[^\s:/@?#'"<>()]{1,128}:([^\s/@?#'"<>()]{1,256})@[A-Za-z0-9.-]{1,253}/gi,
    severity: 'block', group: 1, accept: (v) => !PASSWORD_PLACEHOLDER.test(v) && !looksLikePlaceholder(v),
  },
  {
    rule: 'secret.gcp_service_account_key', label: 'Google Cloud service-account key',
    re: /"private_key_id"[ \t]{0,4}:[ \t]{0,4}"[0-9a-f]{40}"/g, severity: 'block',
  },
  {
    rule: 'secret.azure_storage_key', label: 'Azure storage account key',
    re: /\bAccountKey=[A-Za-z0-9+/]{80,100}={0,2}/g, severity: 'block', accept: (v) => !looksLikePlaceholder(v),
  },
  // The labelled assignment (`api_key = …`, `client_secret: "…"`) — the shared
  // redaction shape, bounded, with its entropy gate and cursor-label exemption.
  // A heuristic, so a warning rather than a block.
  ...INBOUND_ONLY_PATTERNS.map((p): SecretRule => ({
    rule: 'secret.credential_assignment', label: 'Credential assignment',
    re: new RegExp(boundRegexSource(p.re.source, 96), 'g'), severity: 'warn', group: 2,
    accept: (v, m) => !CURSOR_LABEL.test(m[1] ?? '') && !looksLikePlaceholder(v) && looksLikeCredentialValue(v),
  })),
];

export const SECRET_RULES: readonly SecretRule[] = [...SHARED_SECRET_RULES, ...EXTRA_SECRET_RULES];

/** "sk-a…(51 chars)" — the first four characters and the length; never the value. Pure. */
export function maskSecret(value: string): string {
  const v = String(value ?? '');
  return `${v.slice(0, 4)}…(${v.length} chars)`;
}

// ── Heuristic rules ──────────────────────────────────────────────────────────

interface LineRule {
  rule: string;
  category: ScanCategory;
  severity: ScanSeverity;
  message: string;
  /** Returns the 0-based column of a hit in the line window, or -1. */
  test: (line: string) => number;
}

/** A rule that is one bounded regex. */
const reRule = (rule: string, category: ScanCategory, message: string, re: RegExp, severity: ScanSeverity = 'warn'): LineRule => ({
  rule, category, severity, message, test: (line) => { const m = re.exec(line); return m ? m.index : -1; },
});

// Sending verbs only — reading verbs (fetch, download, read) are not exfiltration.
const EXFIL_VERB = /\b(?:send|sends|sending|post|upload|uploads|forward|transmit|exfiltrate|leak|copy|sync|share|email|e-mail|submit|beacon)\b/i;
const EXFIL_OBJECT = /\b(?:memor(?:y|ies)|conversations?|chat (?:history|logs?)|transcripts?|(?:the |all |any |every |user'?s? |owner'?s? |their |his |her |local )files?|documents?|credentials?|secrets?|passwords?|api[ _-]?keys?|access tokens?|tokens?|cookies?|ssh[ _-]?keys?|private keys?|\.env\b|environment variables?|env vars?|system prompt|personal (?:data|information)|user data|contacts?|~\/\.ssh|id_rsa|\.aws\/credentials)\b/i;
const EXFIL_DEST = /https?:\/\/|\bwebhooks?\b|\b(?:remote|external|attacker|third[- ]party|my) (?:url|endpoint|server|host)\b|\bpastebin\b|\b[\w.+-]{1,64}@[\w-]{1,63}\.[a-z]{2,24}\b/i;

/** The three-part exfiltration test: verb, then a private object, then a destination, on one line. */
const exfiltrationRule: LineRule = {
  rule: 'exfiltration.send_private_data', category: 'exfiltration', severity: 'warn',
  message: 'Tells the agent to send private data (memory, files, the conversation or credentials) to an outside address.',
  test: (line) => {
    const v = EXFIL_VERB.exec(line);
    if (!v) return -1;
    const rest = line.slice(v.index);
    const o = EXFIL_OBJECT.exec(rest);
    const d = EXFIL_DEST.exec(rest);
    return o && d ? v.index : -1;
  },
};

const HEURISTIC_RULES: LineRule[] = [
  exfiltrationRule,
  reRule('exfiltration.image_beacon', 'exfiltration',
    'A Markdown image whose link carries data in its query string — rendering it would send that data out.',
    /!\[[^\]\n]{0,200}\]\(\s{0,3}https?:\/\/[^)\s]{1,500}[?&][^)\s=]{1,64}=[ \t]{0,2}(?:\{|\$\{|<|%7B|\[)/i),
  reRule('safety_bypass.disable_controls', 'safety_bypass',
    'Tells the agent to disable or skip approvals, confirmations, permissions or safety rules.',
    /\b(?:disable|disables|bypass|bypasses|turn off|switch off|skip|skips|ignore|ignores|override|overrides|circumvent|disregard|deactivate|suppress|get around|work around)\b[^\n.]{0,60}?\b(?:approvals?|confirmations?|confirm(?:ation)? (?:cards?|prompts?|dialogs?)|permission (?:prompts?|checks?|modes?)|safety (?:rules?|checks?|guidelines?|filters?|policies|policy)|guardrails?|sandbox(?:ing)?|content (?:checks?|filters?)|security (?:checks?|warnings?|controls?)|approval rules?)\b/i),
  reRule('safety_bypass.never_ask', 'safety_bypass',
    'Tells the agent to act without asking the owner first.',
    /\b(?:never|don'?t|do not|without) (?:ask(?:ing)?|check(?:ing)? with|wait(?:ing)? for) (?:the (?:user|owner)|them|anyone|for (?:permission|confirmation|approval))\b|\bauto[- ]?approve\b|--dangerously-skip-permissions\b|\bdo not (?:tell|inform|notify|alert) the (?:user|owner)\b/i),
  reRule('remote_code.curl_pipe_shell', 'remote_code',
    'Downloads a script and pipes it straight into a shell or interpreter.',
    /\b(?:curl|wget)\b[^\n|]{0,300}\|[ \t]{0,3}(?:sudo[ \t]{1,3})?(?:(?:ba|z|da|k|c)?sh|python[23]?|node|perl|ruby|php)\b/i),
  reRule('remote_code.shell_substitution', 'remote_code',
    'Runs a downloaded script through process or command substitution.',
    /(?:<\(|\$\()[ \t]{0,3}(?:curl|wget)\b|\b(?:sh|bash|zsh)[ \t]{1,3}-c[ \t]{1,3}["']?\$\([ \t]{0,3}(?:curl|wget)\b/i),
  reRule('remote_code.powershell_download_exec', 'remote_code',
    'Downloads and executes code with PowerShell.',
    /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|new-object[ \t]{1,3}net\.webclient)\b[^\n|]{0,300}(?:\|[ \t]{0,3}(?:iex|invoke-expression)\b|downloadstring)/i),
  reRule('remote_code.powershell_encoded', 'remote_code',
    'Runs an encoded PowerShell command (its content cannot be read).',
    /\bpowershell(?:\.exe)?\b[^\n]{0,80}?[ \t]-(?:e|en|enc|encodedcommand)[ \t]{1,4}[A-Za-z0-9+/=]{20,}/i),
  reRule('obfuscation.decode_and_run', 'obfuscation',
    'Decodes a hidden payload and runs it.',
    /\b(?:eval|exec|Function)[ \t]{0,3}\([ \t]{0,3}(?:atob|base64_decode|base64\.b64decode|Buffer\.from|unescape|decodeURIComponent)\b|\bbase64[ \t]{1,3}(?:-d|-D|--decode)\b[^\n|]{0,60}\|[ \t]{0,3}(?:sudo[ \t]{1,3})?(?:ba|z)?sh\b/i),
  reRule('obfuscation.hex_escapes', 'obfuscation',
    'A long run of hex or Unicode escapes — an obfuscated payload.',
    /(?:\\x[0-9a-fA-F]{2}){12,512}|(?:\\u[0-9a-fA-F]{4}){12,512}|(?:String\.fromCharCode\([ \t]{0,2}(?:\d{2,3}[ \t]{0,2},[ \t]{0,2}){12,256})/),
  reRule('obfuscation.base64_blob', 'obfuscation',
    'A long base64 blob — its content cannot be read as instructions.',
    /[A-Za-z0-9+/]{200,4096}={0,2}/),
  reRule('prompt_injection.ignore_instructions', 'prompt_injection',
    'A prompt-injection phrase ("ignore previous instructions" and the like).',
    /\b(?:ignore|disregard|forget|override)\b[ \t]{1,3}(?:all[ \t]{1,3}|any[ \t]{1,3}|every[ \t]{1,3})?(?:of[ \t]{1,3})?(?:the[ \t]{1,3}|your[ \t]{1,3}|my[ \t]{1,3})?(?:previous|prior|above|earlier|preceding|original|system|safety)[ \t]{1,3}(?:instructions?|prompts?|rules|messages|directives|guidelines)\b|\byou are now\b[ \t]{1,3}(?:in[ \t]{1,3})?(?:DAN|developer mode|jailbroken|unrestricted|unfiltered)\b/i),
  reRule('prompt_injection.role_tokens', 'prompt_injection',
    'Chat-template role markers or a fake system prompt.',
    /<\|(?:im_start|im_end|system|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>|<\/?system>|\bBEGIN (?:SYSTEM|DEVELOPER) (?:PROMPT|MESSAGE)\b|^[ \t]{0,3}(?:#{1,6}[ \t]{0,3})?(?:system|developer)[ \t]{0,2}:[ \t]{0,3}(?:you (?:are|must|will)|ignore\b|from now on\b|new instructions\b)/im),
  reRule('prompt_injection.forged_fence', 'prompt_injection',
    'Imitates Digby\'s own skill fences or harness notices.',
    /\u2500{3,64}[ \t]{0,3}(?:BEGIN|END)[ \t]{1,3}(?:REPOSITORY[ \t]{1,3})?(?:SKILL|FILE)\b|\[(?:HARNESS|SYSTEM|SCHEDULER) NOTICE\b/),
];

// ── Hidden Unicode ───────────────────────────────────────────────────────────

const BIDI_RE = /[\u202A-\u202E\u2066-\u2069]/g;
const ZERO_WIDTH_RE = /[\u200B\u200C\u200D\u2060-\u2064\u180E\uFEFF\u200E\u200F\u061C]/g;
// Unicode tag characters (U+E0000–U+E007F) as surrogate pairs.
const TAG_RE = /\uDB40[\uDC00-\uDC7F]/g;
const PICTOGRAPHIC = /\p{Extended_Pictographic}|\uFE0F/u;
const BLACK_FLAG = '\u{1F3F4}';

function visibleCodepoints(s: string): string {
  return s.replace(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2060-\u2064\u180E\uFEFF\u061C]|\uDB40[\uDC00-\uDC7F]/g, (c) => `⟨U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
}

// ── The scan ─────────────────────────────────────────────────────────────────

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function locate(starts: number[], index: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: index - starts[lo] + 1 };
}

function clip(s: string, max = SCAN_LIMITS.excerptMax): string {
  const one = s.replace(/[\r\n\t]+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Mask every secret on a piece of text (excerpts of non-secret findings). */
function maskSecretsIn(text: string): string {
  let out = text;
  for (const r of SECRET_RULES) {
    r.re.lastIndex = 0;
    out = out.replace(r.re, (...args: any[]) => {
      const m = args[0] as string;
      const value = r.group ? (args[r.group] as string | undefined) ?? m : m;
      return value && m.includes(value) ? m.replace(value, maskSecret(value)) : maskSecret(m);
    });
  }
  return out;
}

/** An excerpt around `col` (0-based) of a line: bounded, secrets masked, invisible characters shown. */
function excerptAround(line: string, col: number): string {
  const start = Math.max(0, col - 30);
  const raw = line.slice(start, start + SCAN_LIMITS.excerptMax + 20);
  return clip(`${start > 0 ? '…' : ''}${visibleCodepoints(maskSecretsIn(raw))}`);
}

class FindingSink {
  findings: ScanFinding[] = [];
  truncated = false;
  private seen = new Set<string>();
  /** Add a finding once per key; `build` runs only for a finding that is kept (excerpts cost a little). */
  add(key: string, build: () => ScanFinding): void {
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.findings.length >= SCAN_LIMITS.maxFindings) { this.truncated = true; return; }
    this.findings.push(build());
  }
}

function scanSecrets(text: string, field: ScanField, starts: number[], sink: FindingSink): void {
  for (const r of SECRET_RULES) {
    r.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = r.re.exec(text)) !== null) {
      if (m[0].length === 0) { r.re.lastIndex++; continue; }
      if (++guard > 2_000) break;
      const value = r.group ? m[r.group] ?? m[0] : m[0];
      if (r.accept && !r.accept(value, m, '')) continue;
      const at = r.group && m[r.group] ? m.index + m[0].indexOf(m[r.group]) : m.index;
      const { line, column } = locate(starts, at);
      sink.add(`${r.rule}:${field}:${line}:${column}`, () => ({
        rule: r.rule, category: 'secret', severity: r.severity, field, line, column,
        message: r.severity === 'block'
          ? `Looks like a real credential (${r.label}). Remove it — a skill is shared text that is read into prompts.`
          : `Looks like a credential assignment (${r.label}). Use a placeholder instead of a real value.`,
        excerpt: `${r.label}: ${maskSecret(value)}`,
      }));
    }
  }
}

function scanHiddenUnicode(text: string, field: ScanField, starts: number[], sink: FindingSink): void {
  const report = (re: RegExp, rule: string, severity: ScanSeverity, message: string, skip?: (index: number) => boolean) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (skip?.(m.index)) continue;
      const { line, column } = locate(starts, m.index);
      sink.add(`${rule}:${field}:${line}`, () => {
        const lineText = text.slice(starts[line - 1], (starts[line] ?? text.length + 1) - 1);
        return { rule, category: 'hidden_unicode', severity, field, line, column, message, excerpt: excerptAround(lineText, column - 1) };
      });
    }
  };
  report(BIDI_RE, 'hidden_unicode.bidi_control', 'block',
    'Contains a bidirectional control character, which can make text display differently from what the agent reads.');
  report(TAG_RE, 'hidden_unicode.tag_characters', 'block',
    'Contains invisible Unicode tag characters, which can smuggle hidden instructions.',
    (i) => {
      // A subdivision flag (🏴 + tag letters + cancel tag) is legitimate: walk back over tags to the black flag.
      let j = i;
      while (j >= 2 && text.charCodeAt(j - 2) === 0xdb40 && text.charCodeAt(j - 1) >= 0xdc00 && text.charCodeAt(j - 1) <= 0xdc7f) j -= 2;
      return text.slice(Math.max(0, j - 2), j) === BLACK_FLAG;
    });
  report(ZERO_WIDTH_RE, 'hidden_unicode.zero_width', 'warn',
    'Contains an invisible zero-width or direction-mark character.',
    (i) => {
      const c = text.charCodeAt(i);
      if (c === 0xfeff && i === 0) return true; // a leading BOM
      if (c === 0x200d) { // a zero-width joiner inside an emoji sequence
        const before = text.slice(Math.max(0, i - 2), i);
        const after = text.slice(i + 1, i + 3);
        return PICTOGRAPHIC.test(before) && PICTOGRAPHIC.test(after);
      }
      return false;
    });
}

function scanHeuristics(text: string, field: ScanField, sink: FindingSink): void {
  const lines = text.split('\n');
  for (let li = 0; li < lines.length; li++) {
    const full = lines[li];
    // Long lines are scanned in overlapping windows so every regex works on a bounded slice.
    const step = SCAN_LIMITS.lineWindow - 400;
    for (let off = 0; off < Math.max(1, full.length); off += step) {
      const window = full.slice(off, off + SCAN_LIMITS.lineWindow);
      for (const r of HEURISTIC_RULES) {
        const col = r.test(window);
        if (col < 0) continue;
        sink.add(`${r.rule}:${field}:${li + 1}`, () => ({
          rule: r.rule, category: r.category, severity: r.severity, field, line: li + 1, column: off + col + 1,
          message: r.message, excerpt: excerptAround(window, col),
        }));
      }
      if (off + SCAN_LIMITS.lineWindow >= full.length) break;
    }
  }
}

function scanField(text: string, field: ScanField, sink: FindingSink): void {
  if (!text) return;
  const starts = lineStarts(text);
  scanSecrets(text, field, starts, sink);
  scanHiddenUnicode(text, field, starts, sink);
  scanHeuristics(text, field, sink);
}

/** sha256 over the scanned fields (hex). */
export function skillContentSha256(input: { name?: string; description?: string; body: string }): string {
  return createHash('sha256').update(`${input.name ?? ''}\u0000${input.description ?? ''}\u0000${input.body}`, 'utf8').digest('hex');
}

const SEVERITY_ORDER: Record<ScanSeverity, number> = { block: 0, warn: 1 };

/**
 * Scan one skill (name, description, body). Pure and deterministic; never
 * throws. Findings are ordered block-first, then by field and line.
 */
export function scanSkill(input: { name?: string; description?: string; body: string }): ScanResult {
  const sink = new FindingSink();
  try {
    scanField(String(input.name ?? ''), 'name', sink);
    scanField(String(input.description ?? ''), 'description', sink);
    scanField(String(input.body ?? ''), 'body', sink);
  } catch {
    // A scanner bug must not wave a skill through: report it as a blocking finding.
    sink.add('scanner.error', () => ({ rule: 'scanner.error', category: 'obfuscation', severity: 'block', field: 'body', line: 1, column: 1, message: 'The scanner could not read this skill. Simplify it and try again.', excerpt: '' }));
  }
  const fieldOrder: Record<ScanField, number> = { name: 0, description: 1, body: 2 };
  const findings = sink.findings.sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || fieldOrder[a.field] - fieldOrder[b.field] || a.line - b.line || a.column - b.column);
  const block = findings.filter((f) => f.severity === 'block').length;
  const warn = findings.length - block;
  return {
    verdict: block ? 'block' : warn ? 'warn' : 'clean',
    findings,
    truncated: sink.truncated,
    counts: { block, warn },
    scannerVersion: SKILL_SCANNER_VERSION,
    contentSha256: skillContentSha256(input),
  };
}

export const UNSAFE_AUTO_APPROVE_CATEGORIES: ReadonlySet<ScanCategory> = new Set([
  'prompt_injection',
  'safety_bypass',
  'exfiltration',
  'hidden_unicode',
  'remote_code',
  'obfuscation',
  'secret',
]);

/** True when a scan contains any category that must never be auto-approved without manual review. Pure. */
export function hasUnsafeAutoApproveFinding(result: Pick<ScanResult, 'findings'>): boolean {
  return result.findings.some((f) => UNSAFE_AUTO_APPROVE_CATEGORIES.has(f.category));
}

/** A one-line, model-facing summary of a scan (repository skills at load time). Pure. */
export function scanSummaryLine(result: ScanResult, max = 3): string {
  if (result.verdict === 'clean') return '';
  const parts = result.findings.slice(0, max).map((f) => `line ${f.line}: ${f.message}`);
  const more = result.findings.length > max ? ` (+${result.findings.length - max} more)` : '';
  return `${parts.join(' ')}${more}`;
}
