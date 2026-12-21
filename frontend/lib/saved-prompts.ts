/**
 * Saved prompts (CHAT-9) — the pure half: bounds, `/command` parsing for the
 * composer's slash picker, `{{placeholder}}` spans, and how saved prompts and
 * built-in commands share one picker.
 *
 * A prompt body is only ever INSERTED into the composer as plain text: nothing
 * here renders HTML or runs anything, and choosing a prompt never sends it.
 *
 * Bounds mirror the backend (crossmodel/prompts/prompt-templates.service.ts);
 * the server is the authority, these exist so the form can say what is wrong
 * before a round trip.
 */

export const PROMPT_LIMITS = Object.freeze({
  maxPerUser: 200,
  nameMax: 80,
  commandMax: 32,
  bodyMax: 20_000,
});

/** A `/command` slug as stored (no slash): 1–32 chars, lowercase letters, digits and hyphens. */
export const PROMPT_COMMAND_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/* ── Built-in commands ─────────────────────────────────────────────────────
 * The web composer had no slash or mention mechanism before CHAT-9, so this
 * registry starts EMPTY. It exists so that a future built-in can join the same
 * picker with one entry here. The contract is fixed now: a built-in WINS a
 * name clash — the user's saved prompt with that command stays listed but is
 * disabled, with a note saying the built-in took the name (mergeSlashCommands).
 * A built-in inserts text exactly like a saved prompt (never auto-sends). */
export interface BuiltinSlashCommand {
  command: string;
  name: string;
  body: string;
}
export const BUILTIN_SLASH_COMMANDS: readonly BuiltinSlashCommand[] = [];

/** One row of the slash picker. */
export interface SlashCommandItem {
  /** Stable React / aria id fragment. */
  key: string;
  command: string;
  name: string;
  body: string;
  description?: string;
  source: 'builtin' | 'saved' | 'mcp';
  /** MCP prompt provenance (source === 'mcp'). */
  mcpServerId?: string;
  mcpServerName?: string;
  mcpPromptName?: string;
  /** A saved prompt whose command a built-in already uses: listed, not choosable. */
  shadowed?: boolean;
}

export interface SavedPromptLike {
  id: string;
  name: string;
  command: string;
  body: string;
}

/**
 * Built-ins first, then saved prompts, each alphabetical by command. A saved
 * prompt that shares a built-in's command is kept (so the picker can say why it
 * does not run) but marked `shadowed`.
 */
export function mergeSlashCommands(
  builtins: readonly BuiltinSlashCommand[],
  saved: readonly SavedPromptLike[],
): SlashCommandItem[] {
  const builtinNames = new Set(builtins.map((b) => b.command));
  const byCommand = (a: { command: string }, b: { command: string }) => a.command.localeCompare(b.command);
  return [
    ...[...builtins].sort(byCommand).map((b): SlashCommandItem => ({
      key: `builtin-${b.command}`, command: b.command, name: b.name, body: b.body, source: 'builtin',
    })),
    ...[...saved].sort(byCommand).map((p): SlashCommandItem => ({
      key: `saved-${p.id}`, command: p.command, name: p.name, body: p.body, source: 'saved',
      ...(builtinNames.has(p.command) ? { shadowed: true } : {}),
    })),
  ];
}

/**
 * The picker's filter: commands that START with the query first, then commands
 * that contain it, then prompts whose NAME contains it. Within a rank the
 * merge order (built-ins first, alphabetical) is kept.
 */
export function filterSlashCommands(items: readonly SlashCommandItem[], query: string): SlashCommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const ranked: Array<{ item: SlashCommandItem; rank: number; order: number }> = [];
  items.forEach((item, order) => {
    const rank = item.command.startsWith(q) ? 0
      : item.command.includes(q) ? 1
        : item.name.toLowerCase().includes(q) ? 2
          : -1;
    if (rank >= 0) ranked.push({ item, rank, order });
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.order - b.order).map((r) => r.item);
}

/** Characters a command query may contain while the picker stays open. */
const QUERY_CHARS = /^[a-z0-9-]*$/i;

/**
 * The slash picker's query, or null when the picker should be closed.
 *
 * Open only when the composer text STARTS with "/" and the caret is still in
 * that first token (nothing typed past a space). The query is the whole first
 * token after the slash. A token with characters a command can never contain
 * ("/usr/bin", "/?") closes it, so pasting a path does not pop a menu.
 */
export function slashQuery(text: string, caret: number | null | undefined): string | null {
  if (!text.startsWith('/')) return null;
  const end = firstTokenEnd(text);
  const at = caret ?? text.length;
  if (at < 1 || at > end) return null;
  const query = text.slice(1, end);
  return QUERY_CHARS.test(query) ? query : null;
}

/** Index just past the first whitespace-delimited token. */
function firstTokenEnd(text: string): number {
  const m = /\s/.exec(text);
  return m ? m.index : text.length;
}

/**
 * Replace the leading "/token" with a prompt body; whatever followed the token
 * is kept after it. Returns the new text and where the body ends.
 */
export function insertPromptBody(text: string, body: string): { text: string; bodyEnd: number } {
  const rest = text.startsWith('/') ? text.slice(firstTokenEnd(text)) : text;
  return { text: body + rest, bodyEnd: body.length };
}

export interface PlaceholderSpan {
  /** Index of the first "{" of "{{". */
  start: number;
  /** Index just past the closing "}}". */
  end: number;
  /** The trimmed name between the braces. */
  name: string;
}

// {{ name }} on one line, a non-empty name of up to 64 characters, no braces inside.
const PLACEHOLDER_RE = /\{\{([^{}\r\n]{1,64})\}\}/g;

/** Every `{{placeholder}}` in the text, in order. `{{ }}` (blank) is not one. */
export function findPlaceholders(text: string): PlaceholderSpan[] {
  const spans: PlaceholderSpan[] = [];
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    const name = m[1].trim();
    if (!name) continue;
    spans.push({ start: m.index!, end: m.index! + m[0].length, name });
  }
  return spans;
}

/** The first placeholder at or after `from`, wrapping to the first one; null when none remain. */
export function nextPlaceholder(text: string, from: number): PlaceholderSpan | null {
  const spans = findPlaceholders(text);
  return spans.find((s) => s.start >= from) ?? spans[0] ?? null;
}

/** The distinct placeholder names in a body, in first-seen order (for the manage list). */
export function placeholderNames(body: string): string[] {
  return [...new Set(findPlaceholders(body).map((s) => s.name))];
}

/**
 * Live input filter for the command field: lowercase, spaces / underscores
 * become hyphens, a leading "/" and anything a command cannot hold are dropped,
 * capped at 32 characters. (A leading hyphen is left for validation to name.)
 */
export function sanitizeCommandInput(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^\/+/, '')
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, PROMPT_LIMITS.commandMax);
}

/** A command suggested from a prompt's name ("Daily stand-up!" → "daily-stand-up"). */
export function suggestCommand(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, PROMPT_LIMITS.commandMax)
    .replace(/-+$/, '');
}

export interface PromptDraft {
  name: string;
  command: string;
  body: string;
}

export type PromptDraftErrors = Partial<Record<keyof PromptDraft, string>>;

/** Client-side check of a draft against the server's bounds; {} when valid. */
export function validatePromptDraft(draft: PromptDraft): PromptDraftErrors {
  const errors: PromptDraftErrors = {};
  const name = draft.name.trim();
  if (!name) errors.name = 'Give the prompt a name.';
  else if (name.length > PROMPT_LIMITS.nameMax) errors.name = `Keep the name to ${PROMPT_LIMITS.nameMax} characters.`;
  else if (/[\r\n]/.test(name)) errors.name = 'The name must be a single line.';

  const command = draft.command.trim().replace(/^\//, '');
  if (!command) errors.command = 'Choose a command, like standup.';
  else if (!PROMPT_COMMAND_RE.test(command)) {
    errors.command = 'Use 1–32 lowercase letters, digits or hyphens, starting with a letter or digit.';
  }

  if (!draft.body.trim()) errors.body = 'Write the prompt text.';
  else if (draft.body.length > PROMPT_LIMITS.bodyMax) {
    errors.body = `Keep the prompt to ${PROMPT_LIMITS.bodyMax.toLocaleString('en-US')} characters.`;
  }
  return errors;
}

/** The built-in a command would collide with (the built-in wins), if any. */
export function builtinClash(command: string, builtins: readonly BuiltinSlashCommand[] = BUILTIN_SLASH_COMMANDS): BuiltinSlashCommand | null {
  return builtins.find((b) => b.command === command) ?? null;
}
