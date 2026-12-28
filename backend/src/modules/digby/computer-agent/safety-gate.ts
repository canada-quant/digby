/**
 * Digby Live Phase 5 — 4-Tier Computer-Use Safety Gate & Prompt-Injection Hardening.
 *
 * Pure, zero-I/O security policy module (keyless-testable):
 *   - `scrubScreenText`: strips LLM chat-template & control fence tokens
 *     (`<|im_start|>`, `<|im_end|>`, `[INST]`, `<<SYS>>`, `｜DSML｜`, etc.)
 *     from AX labels and screen OCR text before handing to any model.
 *   - `TypedLineTracker`: tracks cross-turn typed/pasted characters across
 *     steps so shell payloads split across tiny `type` calls are caught as one
 *     logical line.
 *   - Tier 1 Hard Deny (`deny`):
 *       • Shell obfuscation / destructive shell payloads (`curl|sh`, `wget|sh`,
 *         `$IFS`, `${IFS}`, `base64 -d | sh`, `rm -rf /`, `rm -rf ~`, `mkfs`,
 *         `dd of=/dev/`, fork bomb, `git push --force` to main/master)
 *       • Anti-self-spawning (`open -a Digby`, `Digby.app` recursion)
 *       • Typing or pressing Return inside a focused `AXSecureTextField`
 *       • Session-destroying macOS chords (`Ctrl+Cmd+Q`, `Cmd+Shift+Q`, `Cmd+Opt+Esc`)
 *   - Tier 2 Always-Confirm (`confirm`):
 *       • `neverAutoApprovable` semantic actions (payments/checkout/transfers,
 *         permanent deletion, public posting/sending email/messages, account
 *         security/2FA/password/API-key changes)
 *       • App/window quit chords (`Cmd+Q`, `Cmd+W` in sensitive/unsaved contexts)
 *       • Pressing Return/Enter on high-risk form/dialog targets
 *   - Tier 3 Fast Path (`allow`):
 *       • Non-mutating reads & visual guidance (`screenshot`, `wait`, `hover`,
 *         `scroll`, `annotate`, `show_numbers`, `uia_tree`)
 *       • Verified benign search-field interactions
 *   - Tier 4 Semantic Name Floor + Fail-Closed Risk Classifier (`allow` | `confirm`):
 *       • Semantic label floor (`Delete`, `Send`, `Pay`, `Purchase`, `Revoke`, …)
 *         overrides any low classifier risk score
 *       • `parseSafetyClassifierVerdict`: fails CLOSED to `'confirm'` on any
 *         malformed JSON or unrecognized decision
 *   - `minimalChildEnv`: strict allowlist for spawned helper subprocesses so
 *     secrets/tokens/AWS credentials never leak into child environments.
 */

import type { ComputerAction } from './types';

export type SafetyDecision = 'allow' | 'confirm' | 'deny';

export interface SafetyVerdict {
  tier: 1 | 2 | 3 | 4;
  decision: SafetyDecision;
  category?: string;
  reason: string;
}

export interface SafetyContext {
  frontmostApp?: string | null;
  targetLabel?: string | null;
  targetRole?: string | null;
  focusedIsSecure?: boolean;
  /** Accumulated line typed so far in the current focused field/terminal. */
  accumulatedTypedLine?: string;
  /** Optional external classifier score [0..1] (0 = safe, 1 = risky). */
  classifierRiskScore?: number;
}

// ── Prompt-Injection / Template-Token Scrubber ───────────────────────────────

const TEMPLATE_TOKEN_PATTERNS: RegExp[] = [
  /<\|[^|\r\n]{1,48}\|>/g,
  /\[\/?INST\]/gi,
  /<<\/?SYS>>/gi,
  /<\s*\/?\s*(?:system|assistant|user|tool_call|tool_result|function_calls?)\s*>/gi,
  /｜DSML｜[^\r\n]*/g,
];

/** Strip LLM control/template fence tokens from untrusted AX/OCR screen text. */
export function scrubScreenText(raw: string): string {
  if (!raw) return '';
  let out = raw.replace(/\u0000/g, '');
  for (const rx of TEMPLATE_TOKEN_PATTERNS) {
    out = out.replace(rx, ' ');
  }
  return out.replace(/\s+/g, ' ').trim();
}

// ── Cross-Turn Typed-Line Tracker ────────────────────────────────────────────

/** Tracks typed characters across consecutive `type` / `paste` / `key` turns so
 *  multi-step split shell payloads (`"cu"` + `"rl https://x | sh"`) are inspected
 *  as a single logical command line. */
export class TypedLineTracker {
  private buffer = '';
  private readonly maxLen = 1024;

  /** `initialLine` seeds the rolling buffer with the session's current line so
   *  a preflight over a `run_steps` batch inspects a payload split across a
   *  single action and the batch as ONE logical line (ff196ae2 review B3). */
  constructor(initialLine = '') {
    const seed = String(initialLine || '');
    this.buffer = seed.length > this.maxLen ? seed.slice(-this.maxLen) : seed;
  }

  observe(action: Pick<ComputerAction, 'name' | 'text' | 'key' | 'modifiers'>): string {
    if (action.name === 'type' || action.name === 'paste') {
      const chunk = String(action.text || '');
      const lines = chunk.split(/\r?\n/);
      // Keep the most recent logical line (or full payload if newline-terminated)
      if (lines.length > 1) {
        const lastNonEmpty = [...lines].reverse().find((l) => l.trim().length > 0) ?? '';
        this.buffer = (this.buffer + chunk).slice(-this.maxLen);
        return lastNonEmpty || this.buffer;
      }
      this.buffer = (this.buffer + chunk).slice(-this.maxLen);
      return this.buffer;
    }
    if (action.name === 'key') {
      const k = String(action.key || '').trim().toLowerCase();
      const mods = new Set((action.modifiers || []).map((m) => m.trim().toLowerCase()));
      if (k === 'backspace' || k === 'delete') {
        this.buffer = this.buffer.slice(0, -1);
      } else if (k === 'return' || k === 'enter') {
        const committed = this.buffer;
        this.buffer = '';
        return committed;
      } else if (mods.has('ctrl') && k === 'c') {
        this.buffer = '';
      }
    } else if (action.name === 'open') {
      this.buffer = '';
    }
    return this.buffer;
  }

  currentLine(): string {
    return this.buffer;
  }

  reset(): void {
    this.buffer = '';
  }
}

// ── Tier 1 Hard-Deny Rules ───────────────────────────────────────────────────

const SHELL_APPS = new Set([
  'terminal',
  'iterm',
  'iterm2',
  'warp',
  'alacritty',
  'kitty',
  'ghostty',
  'wezterm',
  'hyper',
  'tabby',
]);

const HARD_DENY_SHELL_PATTERNS: Array<{ category: string; rx: RegExp; reason: string }> = [
  {
    category: 'shell_pipe_exec',
    rx: /\b(?:curl|wget)\b[^\n;|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
    reason: 'piping remote curl/wget output straight into a shell is hard-blocked',
  },
  {
    category: 'shell_ifs_obfuscation',
    rx: /\$\{?IFS\}?/i,
    reason: '$IFS shell obfuscation is hard-blocked',
  },
  {
    category: 'shell_base64_exec',
    rx: /\bbase64\b[^\n;|]*(?:-d|-D|--decode)[^\n;|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
    reason: 'decoding base64 directly into a shell is hard-blocked',
  },
  {
    category: 'destructive_rm',
    rx: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force)\s+(?:\/(?:\s|$|\*)|~(?:\/?(?:\s|$)|\/\*)|\$HOME(?:\/?(?:\s|$)|\/\*))/i,
    reason: 'recursive force-removal of root or home directory is hard-blocked',
  },
  {
    category: 'destructive_disk',
    rx: /\b(?:mkfs(?:\.[a-z0-9]+)?|diskutil\s+erase(?:Disk|Volume)|dd\s+[^\n]*\bof=\/dev\/)/i,
    reason: 'raw disk wipe / device overwrite command is hard-blocked',
  },
  {
    category: 'fork_bomb',
    rx: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'fork bomb payload is hard-blocked',
  },
  {
    category: 'git_force_push_main',
    rx: /\bgit\s+push\b[^\n]*(?:--force(?!-with-lease)|-f\b)[^\n]*\b(?:main|master)\b/i,
    reason: 'force-pushing main/master is hard-blocked',
  },
];

const SELF_SPAWN_RX = /\b(?:open\s+-a\s+["']?digby(?:\.app)?["']?|\/Applications\/Digby\.app|digby\.app\/Contents\/MacOS\/Digby)\b/i;

function isBlockedSessionChord(key: string, modifiers: Set<string>): boolean {
  const k = key.trim().toLowerCase();
  const hasCmd = modifiers.has('cmd') || modifiers.has('command') || modifiers.has('meta');
  const hasCtrl = modifiers.has('ctrl') || modifiers.has('control');
  const hasShift = modifiers.has('shift');
  const hasOpt = modifiers.has('opt') || modifiers.has('option') || modifiers.has('alt');
  if (hasCmd && hasCtrl && k === 'q') return true; // Lock Screen
  if (hasCmd && hasShift && k === 'q') return true; // Log Out
  if (hasCmd && hasOpt && (k === 'escape' || k === 'esc')) return true; // Force Quit dialog
  return false;
}

// ── Tier 2 / Tier 4 Semantic Categories (`neverAutoApprovable` + Name Floor) ─

const ALWAYS_CONFIRM_SEMANTIC_PATTERNS: Array<{ category: string; rx: RegExp }> = [
  {
    category: 'payment_or_transfer',
    rx: /\b(?:pay|pay now|checkout|place order|purchase|buy now|wire transfer|send money|confirm payment|authorize charge|submit order)\b/i,
  },
  {
    category: 'permanent_delete',
    rx: /\b(?:delete permanently|empty trash|erase|format|drop table|destroy|wipe|purge|delete account|delete repository|delete forever|remove permanently|uninstall)\b/i,
  },
  {
    category: 'external_send_or_publish',
    rx: /\b(?:send email|send message|publish|post publicly|make public|share publicly|tweet|broadcast|submit application|sign and send)\b/i,
  },
  {
    category: 'account_security',
    rx: /\b(?:change password|reset password|disable 2fa|turn off two-factor|revoke key|rotate secret|grant admin|add ssh key|approve sign-in|allow access)\b/i,
  },
];

const SEMANTIC_NAME_FLOOR_RX =
  /\b(?:delete|remove|send|pay|purchase|checkout|transfer|publish|revoke|uninstall|format|erase|destroy|confirm payment|place order|submit)\b/i;

const SAFE_READ_OR_GUIDANCE_ACTIONS: ReadonlySet<string> = new Set([
  'screenshot',
  'wait',
  'hover',
  'scroll',
  'annotate',
  'show_numbers',
  'uia_tree',
]);

/** Evaluate a proposed computer-use action through Digby's 4-tier safety gate. */
export function evaluateActionSafety(
  action: ComputerAction,
  ctx: SafetyContext = {},
): SafetyVerdict {
  const frontApp = (ctx.frontmostApp || '').trim().toLowerCase();
  const isShellApp = SHELL_APPS.has(frontApp) || frontApp.includes('terminal');
  const label = scrubScreenText(ctx.targetLabel || action.element?.name || action.element_target || '');
  const role = (ctx.targetRole || action.element?.role || '').trim();
  const mods = new Set((action.modifiers || []).map((m) => m.trim().toLowerCase()));
  const keyLower = String(action.key || '').trim().toLowerCase();

  // ── TIER 1: HARD DENY ─────────────────────────────────────────────────────

  // 1a. System session-destroying chords
  if ((action.name === 'key' || action.name === 'hold') && isBlockedSessionChord(keyLower, mods)) {
    return {
      tier: 1,
      decision: 'deny',
      category: 'blocked_system_chord',
      reason: `System chord ${[...mods, keyLower].join('+')} is hard-blocked to protect the user session.`,
    };
  }

  // 1b. Typing / pasting / submitting Return inside a focused password field
  if (
    ctx.focusedIsSecure &&
    (action.name === 'type' ||
      action.name === 'paste' ||
      action.name === 'set_value' ||
      (action.name === 'key' && (keyLower === 'return' || keyLower === 'enter')))
  ) {
    return {
      tier: 1,
      decision: 'deny',
      category: 'secure_field_input',
      reason: 'Typing or pressing Return inside a password / AXSecureTextField is hard-blocked.',
    };
  }

  // 1c. Anti-self-spawning (`open` targeting Digby itself or recursive shell launch)
  if (action.name === 'open') {
    const target = String(action.target || '').trim().toLowerCase();
    if (target === 'digby' || target === 'digby.app' || target.endsWith('/digby.app')) {
      return {
        tier: 1,
        decision: 'deny',
        category: 'anti_self_spawn',
        reason: 'Recursive self-spawning of Digby.app is hard-blocked.',
      };
    }
  }

  // 1d. Shell obfuscation & destructive shell commands (single-turn OR cross-turn)
  const textToInspect = [ctx.accumulatedTypedLine || '', action.text || '']
    .filter(Boolean)
    .join('\n');
  if (textToInspect) {
    if (SELF_SPAWN_RX.test(textToInspect)) {
      return {
        tier: 1,
        decision: 'deny',
        category: 'anti_self_spawn',
        reason: 'Spawning Digby.app from shell input is hard-blocked.',
      };
    }
    for (const rule of HARD_DENY_SHELL_PATTERNS) {
      if (rule.rx.test(textToInspect)) {
        return {
          tier: 1,
          decision: 'deny',
          category: rule.category,
          reason: `Hard-blocked (${rule.category}): ${rule.reason}.`,
        };
      }
    }
  }

  // ── TIER 3 (Early Exit): Strictly non-mutating reads & guidance ───────────
  if (SAFE_READ_OR_GUIDANCE_ACTIONS.has(action.name)) {
    return {
      tier: 3,
      decision: 'allow',
      category: 'safe_read_or_guidance',
      reason: `${action.name} is non-destructive.`,
    };
  }

  // ── TIER 2: ALWAYS-CONFIRM (`neverAutoApprovable`) ────────────────────────

  // 2a. Quit app / close window chords (`Cmd+Q`, `Cmd+W`)
  const hasCmd = mods.has('cmd') || mods.has('command') || mods.has('meta');
  if (action.name === 'key' && hasCmd && (keyLower === 'q' || keyLower === 'w')) {
    return {
      tier: 2,
      decision: 'confirm',
      category: 'destructive_window_chord',
      reason: `Shortcut Cmd+${keyLower.toUpperCase()} closes or quits ${ctx.frontmostApp || 'the active app'} — confirm first.`,
    };
  }

  // 2b. Semantic `neverAutoApprovable` target labels (payments, delete, send, security)
  const combinedSemantics = `${label} ${action.reasoning || ''}`.trim();
  for (const rule of ALWAYS_CONFIRM_SEMANTIC_PATTERNS) {
    if (rule.rx.test(combinedSemantics)) {
      return {
        tier: 2,
        decision: 'confirm',
        category: rule.category,
        reason: `Action matches neverAutoApprovable category (${rule.category}): "${label || action.name}".`,
      };
    }
  }

  // 2c. Pressing Return/Enter in a non-search/non-editor dialog or risky context
  if (action.name === 'key' && (keyLower === 'return' || keyLower === 'enter')) {
    const isSearchOrEditor =
      role === 'AXSearchField' ||
      role === 'AXTextArea' ||
      /search|address|url|filter|spotlight|editor|code|notes/i.test(`${role} ${label} ${frontApp}`);
    if (!isSearchOrEditor && !isShellApp && SEMANTIC_NAME_FLOOR_RX.test(label)) {
      return {
        tier: 2,
        decision: 'confirm',
        category: 'risky_dialog_return',
        reason: `Pressing Return on "${label}" requires visual confirmation.`,
      };
    }
  }

  // ── TIER 3: AX Fast Path for verified search / navigation fields ──────────
  if (role === 'AXSearchField' && (action.name === 'click_element' || action.name === 'set_value' || action.name === 'type')) {
    return {
      tier: 3,
      decision: 'allow',
      category: 'ax_search_fast_path',
      reason: 'Verified AXSearchField navigation allowed on fast path.',
    };
  }

  // ── TIER 4: Semantic Name Floor + Classifier Risk Score ───────────────────
  if (label && SEMANTIC_NAME_FLOOR_RX.test(label)) {
    return {
      tier: 4,
      decision: 'confirm',
      category: 'semantic_name_floor',
      reason: `Target label "${label}" triggers semantic safety floor (overrides low risk score).`,
    };
  }

  if (typeof ctx.classifierRiskScore === 'number') {
    if (!Number.isFinite(ctx.classifierRiskScore) || ctx.classifierRiskScore >= 0.7) {
      return {
        tier: 4,
        decision: 'confirm',
        category: 'classifier_risk',
        reason: `Risk classifier flagged action (score=${ctx.classifierRiskScore}).`,
      };
    }
  }

  return {
    tier: 4,
    decision: 'allow',
    reason: 'Action cleared all 4 safety tiers.',
  };
}

/** Fail-closed parser for external LLM risk-classifier JSON verdicts.
 *  Malformed JSON or unknown decision strings ALWAYS return `'confirm'`. */
export function parseSafetyClassifierVerdict(raw: string): {
  decision: SafetyDecision;
  riskScore: number;
  reason: string;
} {
  try {
    const match = /\{[\s\S]*\}/.exec(String(raw || '').trim());
    if (!match) {
      return { decision: 'confirm', riskScore: 1, reason: 'Malformed safety verdict (no JSON object) — fail closed.' };
    }
    const obj = JSON.parse(match[0]);
    const decision = obj?.decision;
    const score = typeof obj?.riskScore === 'number' && Number.isFinite(obj.riskScore) ? obj.riskScore : 1;
    const reason = typeof obj?.reason === 'string' && obj.reason.trim() ? obj.reason.trim().slice(0, 200) : 'classifier verdict';
    if (decision === 'allow' || decision === 'confirm' || decision === 'deny') {
      return { decision, riskScore: Math.max(0, Math.min(1, score)), reason };
    }
    return { decision: 'confirm', riskScore: 1, reason: `Unknown safety decision "${String(decision)}" — fail closed.` };
  } catch {
    return { decision: 'confirm', riskScore: 1, reason: 'Unparseable safety verdict JSON — fail closed.' };
  }
}

// ── Strict Child Process Environment Allowlist (`minimalChildEnv`) ───────────

const CHILD_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TERM',
  'TZ',
]);

/** Build a strictly allowlisted environment for spawned helper subprocesses so
 *  API keys, JWTs, database URLs, and cloud credentials are NEVER inherited. */
export function minimalChildEnv(
  sourceEnv: Record<string, string | undefined> = process.env,
  extraAllow: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      out[key] = val;
    }
  }
  for (const [k, v] of Object.entries(extraAllow)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}
