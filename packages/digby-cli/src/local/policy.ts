/**
 * The user's command POLICY for local mode: an allowlist and a denylist of
 * command patterns, checked before anything is spawned.
 *
 * Pattern syntax: a glob over the whole (trimmed) command — `*` = any run of
 * characters, `?` = one — or `re:<regex>` for a JavaScript regular expression.
 * A command is checked as a whole AND segment by segment (split on `&&`, `||`,
 * `;`, `|`, newlines — naively, ignoring quotes, which only ever makes the
 * check stricter): a deny pattern matching the whole command or any segment
 * refuses it; with an allowlist, EVERY segment must match an allow pattern.
 * Deny wins over allow. The built-in deny list can be dropped with
 * --no-default-deny.
 *
 * This is a guard rail, not a sandbox: commands run with the user's own
 * permissions, and a determined command can always be phrased around a
 * pattern. The approval prompt (Ask mode) is the real gate.
 */

export interface CommandPolicy {
  allow: string[];
  deny: string[];
}

export const DEFAULT_DENY: readonly string[] = [
  'sudo *', 'sudo', 'su *', 'doas *',
  'rm -rf /', 'rm -rf /*', 'rm -rf ~', 'rm -rf ~/*', 'rm -fr /', 'rm -fr /*',
  'git push --force*', 'git push -f*', 'git push * --force*', 'git push * -f',
  'mkfs*', 'dd * of=/dev/*', 'shutdown*', 'reboot*', 'halt', 'poweroff',
  're:(curl|wget)\\b[^|]*\\|\\s*(sudo\\s+)?(ba|z|da)?sh\\b',
  're::\\(\\)\\s*\\{\\s*:\\|:&\\s*\\};:',
];

export function compilePattern(p: string): RegExp {
  if (p.startsWith('re:')) return new RegExp(p.slice(3));
  const escaped = p.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/** Validate patterns up front (a bad regex is a usage error, not a silent allow). */
export function validatePatterns(patterns: string[]): string | null {
  for (const p of patterns) {
    try { compilePattern(p); } catch (err: any) { return `invalid pattern "${p}": ${err?.message ?? err}`; }
  }
  return null;
}

export function splitSegments(command: string): string[] {
  return command.split(/&&|\|\||;|\||\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export type PolicyVerdict = { ok: true } | { ok: false; reason: string };

export function checkCommand(command: string, policy: CommandPolicy): PolicyVerdict {
  const whole = command.trim();
  if (!whole) return { ok: false, reason: 'empty command' };
  const segments = splitSegments(whole);
  for (const p of policy.deny) {
    const re = compilePattern(p);
    if (re.test(whole)) return { ok: false, reason: `matches the deny pattern "${p}"` };
    const hit = segments.find((s) => re.test(s));
    if (hit) return { ok: false, reason: `"${hit}" matches the deny pattern "${p}"` };
  }
  if (policy.allow.length) {
    const res = policy.allow.map(compilePattern);
    if (res.some((re) => re.test(whole)) && segments.length <= 1) return { ok: true };
    const miss = segments.find((s) => !res.some((re) => re.test(s)));
    if (miss) return { ok: false, reason: `"${miss}" is not on the allowlist (${policy.allow.map((a) => `"${a}"`).join(', ')})` };
  }
  return { ok: true };
}
