/**
 * Wave 9C (Bug 4.1) — Per-conversation attachment bucket isolation tests.
 *
 * Verifies:
 *   1. Chat A and Chat B have completely isolated attachment, rejection, and
 *      busy-lock buckets — a slow upload started in Chat A that finishes after
 *      switching to Chat B lands strictly in Chat A and never locks Chat B.
 *   2. Creating a brand-new chat from Home migrates `'__new__'` -> `newChatId`
 *      (and rolls back cleanly on hand-off failure).
 *   3. Failed-send `restoreAttachments` targets the originating chat bucket
 *      with uploadId deduplication.
 *   4. Source-level wiring pins for `page.tsx` and `CodeSessionView.tsx`.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  NEW_CHAT_ATTACHMENT_KEY,
  attachmentBucketKey,
  dropBucketRecord,
  mergeRestoredAttachments,
  migrateBucketRecord,
  updateBucketRecord,
} from './chat-attachments-store';

type StubAtt = { uploadId: string; filename: string };

describe('chat-attachments-store (Wave 9C Bug 4.1)', () => {
  it('keys buckets by chatId, guest:<id>, or __new__', () => {
    expect(attachmentBucketKey('chat-a')).toBe('chat-a');
    expect(attachmentBucketKey('chat-a', 'guest-1')).toBe('chat-a');
    expect(attachmentBucketKey(null, 'guest-1')).toBe('guest:guest-1');
    expect(attachmentBucketKey(null, null)).toBe(NEW_CHAT_ATTACHMENT_KEY);
    expect(attachmentBucketKey(undefined)).toBe('__new__');
  });

  it('isolates Chat A and Chat B buckets completely (zero cross-chat leak)', () => {
    const a1: StubAtt = { uploadId: 'up-a1', filename: 'invoice.pdf' };
    const b1: StubAtt = { uploadId: 'up-b1', filename: 'photo.jpg' };

    let store: Record<string, StubAtt[]> = {};
    store = updateBucketRecord(store, 'chat-a', prev => [...prev, a1]);
    expect(store['chat-a']).toEqual([a1]);
    expect(store['chat-b']).toBeUndefined();

    // User switches to Chat B and stages a file while Chat A upload finishes late.
    store = updateBucketRecord(store, 'chat-b', prev => [...prev, b1]);
    const a2: StubAtt = { uploadId: 'up-a2', filename: 'late-finish.png' };
    store = updateBucketRecord(store, 'chat-a', prev => [...prev, a2]);

    expect(store['chat-a']).toEqual([a1, a2]);
    expect(store['chat-b']).toEqual([b1]);

    // Clearing Chat B never affects Chat A.
    store = updateBucketRecord(store, 'chat-b', []);
    expect('chat-b' in store).toBe(false);
    expect(store['chat-a']).toEqual([a1, a2]);
  });

  it('migrates Home (__new__) bucket into a newly created chatId atomically', () => {
    const homeFile: StubAtt = { uploadId: 'up-home', filename: 'spec.md' };
    let store: Record<string, StubAtt[]> = {};
    store = updateBucketRecord(store, NEW_CHAT_ATTACHMENT_KEY, [homeFile]);

    store = migrateBucketRecord(store, NEW_CHAT_ATTACHMENT_KEY, 'chat-new-1');
    expect(store[NEW_CHAT_ATTACHMENT_KEY]).toBeUndefined();
    expect(store['chat-new-1']).toEqual([homeFile]);

    // Rollback on orphan creation moves chips back to __new__.
    store = migrateBucketRecord(store, 'chat-new-1', NEW_CHAT_ATTACHMENT_KEY);
    expect(store['chat-new-1']).toBeUndefined();
    expect(store[NEW_CHAT_ATTACHMENT_KEY]).toEqual([homeFile]);
  });

  it('drops deleted/archived chat buckets cleanly without touching siblings', () => {
    let store: Record<string, StubAtt[]> = {
      'chat-a': [{ uploadId: 'u1', filename: 'a.txt' }],
      'chat-b': [{ uploadId: 'u2', filename: 'b.txt' }],
    };
    store = dropBucketRecord(store, 'chat-a');
    expect(store['chat-a']).toBeUndefined();
    expect(store['chat-b']).toEqual([{ uploadId: 'u2', filename: 'b.txt' }]);
  });

  it('mergeRestoredAttachments prepends failed-send chips deduped by uploadId', () => {
    const existing: StubAtt[] = [{ uploadId: 'u2', filename: 'newer.png' }];
    const restored: StubAtt[] = [
      { uploadId: 'u1', filename: 'failed.png' },
      { uploadId: 'u2', filename: 'dup.png' },
    ];
    expect(mergeRestoredAttachments(existing, restored)).toEqual([
      { uploadId: 'u1', filename: 'failed.png' },
      { uploadId: 'u2', filename: 'newer.png' },
    ]);
  });
});

describe('Wave 9C Bug 4.1 — page.tsx & CodeSessionView.tsx per-chat wiring', () => {
  const PAGE = readFileSync(fileURLToPath(new URL('../app/digby/page.tsx', import.meta.url)), 'utf8');
  const VIEW = readFileSync(fileURLToPath(new URL('../app/digby/components/CodeSessionView.tsx', import.meta.url)), 'utf8');

  it('page.tsx stores attachments, rejections, and busy counters per chat bucket', () => {
    expect(PAGE).toContain('const [attachmentsByChat, setAttachmentsByChat] = useState<Record<string, AttachmentInfo[]>>({});');
    expect(PAGE).toContain('const [rejectionsByChat, setRejectionsByChat] = useState<Record<string, AttachmentRejection[]>>({});');
    expect(PAGE).toContain('const attachBusyCountByChatRef = useRef<Map<string, number>>(new Map());');
    expect(PAGE).toContain('const [attachBusyByChat, setAttachBusyByChat] = useState<Record<string, boolean>>({});');
    expect(PAGE).toContain('migrateAttachmentBucket(NEW_CHAT_ATTACHMENT_KEY, createdId);');
  });

  it('processFiles captures the originating bucket key up front and writes only to it', () => {
    const idx = PAGE.indexOf('const processFiles = useCallback(async (fileList: FileList | File[], targetBucketKey?: string) => {');
    expect(idx).toBeGreaterThan(-1);
    const body = PAGE.slice(idx, idx + 1200);
    expect(body).toContain('const bucketKey = targetBucketKey ?? activeAttachmentKeyRef.current;');
    expect(body).toContain('beginBucketAttachBusy(bucketKey);');
    expect(body).toContain('endBucketAttachBusy(bucketKey);');
    expect(body).toContain('setAttachmentsFor(bucketKey,');
    expect(body).toContain('setAttachmentRejectionsFor(bucketKey,');
  });

  it('CodeSessionView passes originating sid into restoreAttachments so failed sends never leak across chats', () => {
    expect((VIEW.match(/if \(atts\.length\) plainCfg\.restoreAttachments\?\.\(atts, sid\);/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(VIEW).not.toContain('restoreAttachments?.(atts)');
  });
});
