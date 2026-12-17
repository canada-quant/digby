/**
 * CHAT-5 — the export / import UI bits. Node vitest (no DOM): the pure
 * ImportChatsBody renders through react-dom/server, the export helper runs with
 * injected download / toast, and the page wiring is pinned by source scan (the
 * frontier-redesign.test idiom) — Export on BOTH sidebar row menus (owner-gated
 * on the ungrouped list like its neighbours), Import chats in the account menu
 * for adults only, and the dialog mounted.
 */

import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { ImportChatsBody, RESULT_LIST_CAP, type ImportChatsState } from './ImportChatsDialog';
import { CHAT_EXPORT_OPTIONS, exportChatWithToast } from './ChatTransferMenu';
import type { ChatImportResult } from '@/lib/api/chat-transfer';

const render = (state: ImportChatsState) =>
  renderToStaticMarkup(createElement(ImportChatsBody, { state, onChooseFile: () => {}, onOpenChat: () => {} }));

const result = (n: number, over: Partial<ChatImportResult> = {}): ChatImportResult => ({
  format: 'chatgpt',
  imported: n,
  skipped: 0,
  messageCount: n * 2,
  chats: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, title: `Chat ${i}`, messageCount: 2, truncatedMessages: 0 })),
  ...over,
});

describe('ImportChatsBody', () => {
  it('idle: explains the accepted files and limits, offers the picker', () => {
    const html = render({ status: 'idle' });
    expect(html).toContain('conversations.json');
    expect(html).toMatch(/ChatGPT or Claude/);
    expect(html).toContain('Up to 500 conversations and 25 MB per file.');
    expect(html).toContain('Choose file…');
    expect(html).not.toContain('disabled=""');
    expect(html).not.toContain('role="alert"');
  });

  it('importing: the picker is disabled and names the file', () => {
    const html = render({ status: 'importing', fileName: 'conversations.json' });
    expect(html).toContain('Importing conversations.json…');
    expect(html).toContain('disabled=""');
  });

  it("error: shows the server's reason", () => {
    const html = render({ status: 'error', fileName: 'notes.txt', error: 'That file is not valid JSON.' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('notes.txt: That file is not valid JSON.');
  });

  it('done: summarizes, lists the new chats, and flags truncated ones', () => {
    const r = result(2, { skipped: 1 });
    r.chats[1].truncatedMessages = 12;
    const html = render({ status: 'done', fileName: 'conversations.json', result: r });
    expect(html).toContain('role="status"');
    expect(html).toContain('Imported 2 chats (1 skipped — empty or unreadable). From a ChatGPT export.');
    expect(html).toContain('Chat 0');
    expect(html).toContain('Chat 1');
    expect(html).toContain('12 later not imported');
  });

  it('done: caps the listed chats and points at the sidebar for the rest', () => {
    const html = render({ status: 'done', fileName: 'big.json', result: result(RESULT_LIST_CAP + 3, { format: 'claude' }) });
    expect(html).toContain('From a Claude export.');
    expect(html).toContain(`Chat ${RESULT_LIST_CAP - 1}`);
    expect(html).not.toContain(`Chat ${RESULT_LIST_CAP}<`);
    expect(html).toContain('…and 3 more in your sidebar.');
  });
});

describe('exportChatWithToast', () => {
  it('offers Markdown and JSON', () => {
    expect(CHAT_EXPORT_OPTIONS.map((o) => o.format)).toEqual(['md', 'json']);
  });

  it('downloads the chosen format', async () => {
    const download = vi.fn(async () => {});
    const notify = vi.fn();
    expect(await exportChatWithToast('chat-1', 'json', download, notify)).toBe(true);
    expect(download).toHaveBeenCalledWith('chat-1', 'json');
    expect(notify).not.toHaveBeenCalled();
  });

  it("turns a failure into a toast with the server's reason", async () => {
    const notify = vi.fn();
    const ok = await exportChatWithToast('chat-1', 'md', async () => { throw new Error('Only the chat owner can export it'); }, notify);
    expect(ok).toBe(false);
    expect(notify).toHaveBeenCalledWith('Only the chat owner can export it');
  });
});

describe('page wiring (source scan)', () => {
  const PAGE = readFileSync(new URL('../page.tsx', import.meta.url), 'utf8');

  it('both sidebar row menus carry the Export items, before Archive', () => {
    const uses = [...PAGE.matchAll(/<ChatExportMenuItems chatId=\{chat\.id\} \/>/g)].map((m) => m.index ?? 0);
    expect(uses).toHaveLength(2);
    for (const at of uses) {
      const archiveAt = PAGE.indexOf('onClick={() => void archiveChat(chat.id)}', at);
      expect(archiveAt).toBeGreaterThan(at);
      expect(archiveAt - at).toBeLessThan(600);
    }
  });

  it('the ungrouped list gates Export on ownership like Rename / Share / Archive / Delete', () => {
    expect(PAGE).toMatch(/\{\(!user\?\.id \|\| !chat\.userId \|\| chat\.userId === user\.id\) && \(\s*<ChatExportMenuItems chatId=\{chat\.id\} \/>\s*\)\}/);
  });

  it('Import chats is relocated out of the sidebar account menu and into Settings (adult-only /account)', () => {
    // Removed from the sidebar account menu so the rail footer menu stays uncluttered.
    expect(PAGE).not.toContain('setShowImportChatsDialog(true)');
    expect(PAGE).not.toContain('<ImportChatsDialog');
    // Lives inside Settings → General → Import & data (/account?tab=import).
    const ACCOUNT = readFileSync(new URL('../account/page.tsx', import.meta.url), 'utf8');
    const IMPORT_SECTION = readFileSync(new URL('../account/ImportChatsSection.tsx', import.meta.url), 'utf8');
    expect(ACCOUNT).toContain("import { ImportChatsSection } from './ImportChatsSection';");
    expect(ACCOUNT).toContain("{activeTab === 'import'       && <ImportChatsSection />}");
    expect(IMPORT_SECTION).toContain('<ImportChatsBody');
    expect(IMPORT_SECTION).toContain('importChatsFile');
  });
});
