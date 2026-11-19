/**
 * CHAT-5 — the chat export / import client. fetch is injected (node vitest,
 * no DOM): the URL, method, Bearer header and multipart field are pinned, and
 * every failure surfaces the server's own message.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_IMPORT_MAX_BYTES,
  describeImportResult,
  fetchChatExport,
  filenameFromDisposition,
  importChatsFile,
} from './chat-transfer';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('filenameFromDisposition', () => {
  it('prefers the RFC 6266 filename* form, then the quoted fallback', () => {
    expect(filenameFromDisposition(`attachment; filename="caf_.md"; filename*=UTF-8''caf%C3%A9.md`)).toBe('café.md');
    expect(filenameFromDisposition('attachment; filename="plan-2026-11-19.md"')).toBe('plan-2026-11-19.md');
    expect(filenameFromDisposition('attachment; filename=plain.json')).toBe('plain.json');
    expect(filenameFromDisposition(`attachment; filename*=UTF-8''%E0%A4%A; filename="fallback.md"`)).toBe('fallback.md');
    expect(filenameFromDisposition(null)).toBeNull();
    expect(filenameFromDisposition('inline')).toBeNull();
  });
});

describe('fetchChatExport', () => {
  const g = globalThis as any;
  let savedWindow: unknown;
  beforeEach(() => {
    savedWindow = g.window;
    g.window = { localStorage: { getItem: (k: string) => (k === 'accessToken' ? 'tok-123' : null) } };
  });
  afterEach(() => {
    g.window = savedWindow;
  });

  it('GETs the export route with the Bearer token and returns the blob + server filename', async () => {
    const fetchImpl = vi.fn(async () => new Response('# Title\n', {
      status: 200,
      headers: { 'content-type': 'text/markdown', 'content-disposition': 'attachment; filename="title-2026-11-19.md"' },
    }));
    const { blob, filename } = await fetchChatExport('chat-1', 'md', fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/crossmodel\/chats\/chat-1\/export\?format=md$/);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-123');
    expect(filename).toBe('title-2026-11-19.md');
    expect(await blob.text()).toBe('# Title\n');
  });

  it('asks for JSON with format=json and falls back to a default filename', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const { filename } = await fetchChatExport('chat-1', 'json', fetchImpl as unknown as typeof fetch);
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toMatch(/format=json$/);
    expect(filename).toBe('chat.json');
  });

  it("throws the server's message (or an honest default) on failure", async () => {
    await expect(fetchChatExport('x', 'md', (async () => jsonResponse(403, { error: 'Only the chat owner can export it' })) as unknown as typeof fetch))
      .rejects.toThrow('Only the chat owner can export it');
    await expect(fetchChatExport('x', 'md', (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch))
      .rejects.toThrow('Chat not found.');
  });
});

describe('importChatsFile', () => {
  const RESULT = {
    format: 'chatgpt',
    imported: 2,
    skipped: 1,
    messageCount: 7,
    chats: [
      { id: 'n1', title: 'A', messageCount: 4, truncatedMessages: 0 },
      { id: 'n2', title: 'B', messageCount: 3, truncatedMessages: 0 },
    ],
  };

  it('POSTs the file as multipart field "file" without a hand-set Content-Type', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(201, { success: true, data: RESULT }));
    const file = new File(['[]'], 'conversations.json', { type: 'application/json' });
    const result = await importChatsFile(file, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual(RESULT);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/crossmodel\/chats\/import$/);
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    const sent = (init.body as FormData).get('file') as File;
    expect(sent.name).toBe('conversations.json');
    expect(await sent.text()).toBe('[]');
    expect(init.headers as Record<string, string>).not.toHaveProperty('Content-Type');
  });

  it("throws the server's 400 message", async () => {
    const fetchImpl = async () => jsonResponse(400, { error: 'That file is not valid JSON.' });
    await expect(importChatsFile(new File(['x'], 'x.txt'), fetchImpl as unknown as typeof fetch)).rejects.toThrow('That file is not valid JSON.');
  });

  it('refuses an oversized file before uploading it', async () => {
    const fetchImpl = vi.fn();
    const big = { size: CHAT_IMPORT_MAX_BYTES + 1, name: 'big.json' } as unknown as File;
    await expect(importChatsFile(big, fetchImpl as unknown as typeof fetch)).rejects.toThrow(/too large.*25 MB/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('describeImportResult', () => {
  it('reads as one sentence', () => {
    expect(describeImportResult({ imported: 1, skipped: 0 })).toBe('Imported 1 chat.');
    expect(describeImportResult({ imported: 3, skipped: 2 })).toBe('Imported 3 chats (2 skipped — empty or unreadable).');
  });
});
