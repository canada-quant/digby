/**
 * Saved prompts (CHAT-9) — the pure helpers behind the composer's "/" picker
 * and the manage form: when the picker opens, how it filters, how built-ins
 * and saved prompts share it (built-ins win a clash), placeholder spans, the
 * insert, and the client-side bounds that mirror the API.
 */

import { describe, expect, it } from 'vitest';
import {
  PROMPT_COMMAND_RE,
  PROMPT_LIMITS,
  builtinClash,
  filterSlashCommands,
  findPlaceholders,
  insertPromptBody,
  mergeSlashCommands,
  nextPlaceholder,
  placeholderNames,
  sanitizeCommandInput,
  slashQuery,
  suggestCommand,
  validatePromptDraft,
  BUILTIN_SLASH_COMMANDS,
} from './saved-prompts';

const saved = (command: string, name = `Prompt ${command}`, body = `Body ${command}`) => ({ id: `id-${command}`, command, name, body });

describe('slashQuery — the picker opens only on "/" at the very start', () => {
  it('opens on a bare "/" with an empty query', () => {
    expect(slashQuery('/', 1)).toBe('');
  });

  it('the query is the first token after the slash', () => {
    expect(slashQuery('/stand', 6)).toBe('stand');
    expect(slashQuery('/stand-up', 9)).toBe('stand-up');
  });

  it('never opens when the slash is not the first character', () => {
    expect(slashQuery('hello /stand', 12)).toBeNull();
    expect(slashQuery(' /stand', 7)).toBeNull();
    expect(slashQuery('', 0)).toBeNull();
  });

  it('closes once the caret leaves the first token (a space was typed)', () => {
    expect(slashQuery('/stand ', 7)).toBeNull();
    expect(slashQuery('/stand up', 9)).toBeNull();
  });

  it('stays open with the caret inside the token, reading the whole token', () => {
    expect(slashQuery('/stand more text', 3)).toBe('stand');
  });

  it('closes with the caret before the slash', () => {
    expect(slashQuery('/stand', 0)).toBeNull();
  });

  it('closes on characters a command can never hold (a pasted path)', () => {
    expect(slashQuery('/usr/bin', 8)).toBeNull();
    expect(slashQuery('/what?', 6)).toBeNull();
  });

  it('matches case-insensitively (the filter lowercases)', () => {
    expect(slashQuery('/Stand', 6)).toBe('Stand');
  });
});

describe('mergeSlashCommands — built-ins and saved prompts in one picker', () => {
  it('the built-in registry starts empty (the web composer had no slash mechanism before CHAT-9)', () => {
    expect(BUILTIN_SLASH_COMMANDS).toEqual([]);
  });

  it('built-ins first, then saved prompts, each alphabetical', () => {
    const items = mergeSlashCommands(
      [{ command: 'zz-builtin', name: 'Z', body: 'z' }, { command: 'a-builtin', name: 'A', body: 'a' }],
      [saved('review'), saved('apple')],
    );
    expect(items.map((i) => `${i.source}:${i.command}`)).toEqual([
      'builtin:a-builtin', 'builtin:zz-builtin', 'saved:apple', 'saved:review',
    ]);
  });

  it('a built-in WINS a name clash: the saved prompt stays listed but is marked shadowed', () => {
    const items = mergeSlashCommands([{ command: 'standup', name: 'Built-in standup', body: 'builtin body' }], [saved('standup'), saved('other')]);
    const savedStandup = items.find((i) => i.source === 'saved' && i.command === 'standup')!;
    expect(savedStandup.shadowed).toBe(true);
    expect(items.find((i) => i.source === 'builtin')!.shadowed).toBeUndefined();
    expect(items.find((i) => i.command === 'other')!.shadowed).toBeUndefined();
  });

  it('keys are unique even when a built-in and a saved prompt share a command', () => {
    const items = mergeSlashCommands([{ command: 'x', name: 'X', body: '' }], [saved('x')]);
    expect(new Set(items.map((i) => i.key)).size).toBe(2);
  });

  it('builtinClash names the built-in a command collides with', () => {
    expect(builtinClash('standup', [{ command: 'standup', name: 'S', body: '' }])?.name).toBe('S');
    expect(builtinClash('standup', [])).toBeNull();
    expect(builtinClash('standup')).toBeNull();
  });
});

describe('filterSlashCommands', () => {
  const items = mergeSlashCommands([], [
    saved('standup', 'Daily standup'),
    saved('review', 'Code review'),
    saved('weekly-standup', 'Weekly'),
    saved('email', 'Polite email to a standup-hater'),
  ]);

  it('an empty query lists everything in merge order', () => {
    expect(filterSlashCommands(items, '').map((i) => i.command)).toEqual(['email', 'review', 'standup', 'weekly-standup']);
  });

  it('prefix matches first, then commands containing the query, then names containing it', () => {
    expect(filterSlashCommands(items, 'stand').map((i) => i.command)).toEqual(['standup', 'weekly-standup', 'email']);
  });

  it('is case-insensitive', () => {
    expect(filterSlashCommands(items, 'REV').map((i) => i.command)).toEqual(['review']);
    expect(filterSlashCommands(items, 'code').map((i) => i.command)).toEqual(['review']);
  });

  it('no match is an empty list', () => {
    expect(filterSlashCommands(items, 'zzz')).toEqual([]);
  });
});

describe('placeholders', () => {
  it('finds {{name}} spans in order, trimming the name', () => {
    const text = 'Hi {{ name }}, about {{topic}} and {{name}}.';
    expect(findPlaceholders(text)).toEqual([
      { start: 3, end: 13, name: 'name' },
      { start: 21, end: 30, name: 'topic' },
      { start: 35, end: 43, name: 'name' },
    ]);
    expect(text.slice(3, 13)).toBe('{{ name }}');
  });

  it('ignores blank, multi-line and nested-brace spans', () => {
    expect(findPlaceholders('{{ }} {{a\nb}} {single} {{{x}}}')).toEqual([{ start: 24, end: 29, name: 'x' }]);
  });

  it('nextPlaceholder: the first at or after the caret, wrapping to the start', () => {
    const text = '{{a}} mid {{b}} end';
    expect(nextPlaceholder(text, 0)!.name).toBe('a');
    expect(nextPlaceholder(text, 5)!.name).toBe('b');
    expect(nextPlaceholder(text, 16)!.name).toBe('a');
    expect(nextPlaceholder('nothing here', 0)).toBeNull();
  });

  it('placeholderNames lists distinct names', () => {
    expect(placeholderNames('{{a}} {{b}} {{a}}')).toEqual(['a', 'b']);
  });
});

describe('insertPromptBody — replaces the "/token", keeps what followed', () => {
  it('a bare token becomes the body', () => {
    expect(insertPromptBody('/stand', 'BODY')).toEqual({ text: 'BODY', bodyEnd: 4 });
  });

  it('text after the token is kept after the body', () => {
    expect(insertPromptBody('/stand and more', 'BODY')).toEqual({ text: 'BODY and more', bodyEnd: 4 });
  });

  it('the body is inserted verbatim — markup stays plain text', () => {
    const body = '<img src=x onerror=alert(1)> **bold**';
    expect(insertPromptBody('/x', body).text).toBe(body);
  });
});

describe('command input helpers', () => {
  it('sanitizeCommandInput lowercases, hyphenates spaces/underscores, drops the slash and anything else', () => {
    expect(sanitizeCommandInput('/Daily Stand_up!')).toBe('daily-stand-up');
    expect(sanitizeCommandInput('x'.repeat(40))).toHaveLength(PROMPT_LIMITS.commandMax);
  });

  it('suggestCommand slugs a name into a valid command', () => {
    expect(suggestCommand('Daily stand-up!')).toBe('daily-stand-up');
    expect(suggestCommand('  Résumé review  ')).toBe('resume-review');
    expect(suggestCommand('!!!')).toBe('');
    const long = suggestCommand('a very long prompt name that goes on and on and on');
    expect(long.length).toBeLessThanOrEqual(32);
    expect(PROMPT_COMMAND_RE.test(long)).toBe(true);
  });
});

describe('validatePromptDraft — the API bounds, client-side', () => {
  const ok = { name: 'Standup', command: 'standup', body: 'Summarize {{x}}' };

  it('a valid draft has no errors', () => {
    expect(validatePromptDraft(ok)).toEqual({});
  });

  it('name: required, at most 80 chars, one line', () => {
    expect(validatePromptDraft({ ...ok, name: '  ' }).name).toBeTruthy();
    expect(validatePromptDraft({ ...ok, name: 'n'.repeat(81) }).name).toBeTruthy();
    expect(validatePromptDraft({ ...ok, name: 'n'.repeat(80) }).name).toBeUndefined();
    expect(validatePromptDraft({ ...ok, name: 'a\nb' }).name).toBeTruthy();
  });

  it('command: ^[a-z0-9][a-z0-9-]{0,31}$ (a leading "/" is forgiven)', () => {
    expect(validatePromptDraft({ ...ok, command: '' }).command).toBeTruthy();
    expect(validatePromptDraft({ ...ok, command: '-x' }).command).toBeTruthy();
    expect(validatePromptDraft({ ...ok, command: 'Upper' }).command).toBeTruthy();
    expect(validatePromptDraft({ ...ok, command: 'c'.repeat(33) }).command).toBeTruthy();
    expect(validatePromptDraft({ ...ok, command: 'c'.repeat(32) }).command).toBeUndefined();
    expect(validatePromptDraft({ ...ok, command: '/standup' }).command).toBeUndefined();
  });

  it('body: required (not just spaces), at most 20,000 chars', () => {
    expect(validatePromptDraft({ ...ok, body: ' \n ' }).body).toBeTruthy();
    expect(validatePromptDraft({ ...ok, body: 'b'.repeat(20_001) }).body).toBeTruthy();
    expect(validatePromptDraft({ ...ok, body: 'b'.repeat(20_000) }).body).toBeUndefined();
  });

  it('the limits match the API', () => {
    expect(PROMPT_LIMITS).toEqual({ maxPerUser: 200, nameMax: 80, commandMax: 32, bodyMax: 20_000 });
  });
});
