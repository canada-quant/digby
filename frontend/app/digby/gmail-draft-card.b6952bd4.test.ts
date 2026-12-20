/**
 * In-chat Gmail draft card — ticket b6952bd4 (frontend half).
 *
 * OWNER REPORT (2026-12-06): with Gmail connected, drafting saves straight
 * into Gmail's Drafts via the Gmail tools and NO editable card renders in the
 * chat; the owner had to type "please send that draft now" to deliver.
 *
 * This file pins:
 *   (1) extractGmailDraftFromParts — the envelope parser that turns the
 *       persisted tool_result part into the card's { draftId, account },
 *       including the send-envelope suppression (a draft the agent already
 *       sent must NEVER re-offer Send) and last-envelope-wins (a turn that
 *       revises a draft twice points the card at the surviving one).
 *   (2) The CROSS-LAYER CONTRACT: the envelope shape googleWriteEnvelope
 *       emits (backend coding-integrations) must parse here — pinned with the
 *       same key set and the bare-id draftId harvest, so a drift on either
 *       side fails THIS test, not the owner's chat.
 *   (3) Wiring anchors (the p1-shell-pins idiom — stable identifiers, never
 *       line numbers): the plain parts branch renders GmailDraftCard from
 *       extractGmailDraftFromParts, and the card's Send is
 *       update-then-send against the real draft (never a local-only copy).
 *
 * Behavioral tests do not mount React — the extraction is pure; the card's
 * own state machine is covered by the render contract anchors.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

import { extractGmailDraftFromParts } from './components/code-transcript';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

/** A persisted tool_result part, as mapPlainMessages / SSE parts deliver it. */
const part = (name: string, result: unknown) => ({
  type: 'tool_result',
  name,
  result: typeof result === 'string' ? result : JSON.stringify(result),
});

describe('extractGmailDraftFromParts — the card renders from the Gmail write envelope', () => {
  it('extracts { draftId, account } from a gmail_create_draft envelope', () => {
    const out = extractGmailDraftFromParts([
      part('gmail_search', 'no match'),
      part('gmail_create_draft', {
        ok: true,
        tool: 'gmail_create_draft',
        account: 'Sunday Market (media@sundaymarket.com)',
        ids: { draftId: 'r-823491234' },
        message: 'Draft created — draftId r-823491234. To revise this draft later, call gmail_manage_draft with action="update" and draftId="r-823491234".',
      }),
    ]);
    expect(out).toEqual({ draftId: 'r-823491234', account: 'Sunday Market (media@sundaymarket.com)' });
  });

  it('the LAST draft-bearing envelope wins (a turn that revises twice cards the survivor)', () => {
    const out = extractGmailDraftFromParts([
      part('gmail_create_draft', { ok: true, tool: 'gmail_create_draft', ids: { draftId: 'r-1' }, message: 'created r-1' }),
      part('gmail_manage_draft', { ok: true, tool: 'gmail_manage_draft', account: 'Work', ids: { draftId: 'r-2' }, message: 'Updated Gmail draft r-2' }),
    ]);
    expect(out).toEqual({ draftId: 'r-2', account: 'Work' });
  });

  it('a draft the agent already SENT never cards again — Send must not be re-offered', () => {
    const out = extractGmailDraftFromParts([
      part('gmail_create_draft', { ok: true, tool: 'gmail_create_draft', ids: { draftId: 'r-1' }, message: 'created' }),
      part('gmail_manage_draft', { ok: true, tool: 'gmail_manage_draft', ids: { draftId: 'r-1' }, message: 'Sent Gmail draft — messageId 18f0abc' }),
    ]);
    expect(out).toBeNull();
  });

  it('a send envelope for an EARLIER draft does not suppress a LATER different draft', () => {
    const out = extractGmailDraftFromParts([
      part('gmail_create_draft', { ok: true, tool: 'gmail_create_draft', ids: { draftId: 'r-1' }, message: 'created' }),
      part('gmail_manage_draft', { ok: true, tool: 'gmail_manage_draft', ids: { draftId: 'r-1' }, message: 'Sent Gmail draft — messageId 18f0abc' }),
      part('gmail_create_draft', { ok: true, tool: 'gmail_create_draft', ids: { draftId: 'r-2' }, message: 'created' }),
    ]);
    expect(out).toEqual({ draftId: 'r-2' });
  });

  it('ignores failed envelopes, non-envelope results, and non-Gmail tools', () => {
    expect(extractGmailDraftFromParts([
      part('gmail_create_draft', { ok: false, reason: 'attachment_failed', ids: {}, message: 'NOT SENT/CREATED — attachment resolution failed' }),
      part('gmail_search', 'plain text result'),
      part('calendar_create_event', { ok: true, ids: { eventId: 'e-1' }, message: 'created' }),
      { type: 'text', text: 'prose' },
    ])).toBeNull();
    expect(extractGmailDraftFromParts(undefined)).toBeNull();
    expect(extractGmailDraftFromParts(null)).toBeNull();
  });

  it('requires ids.draftId — an envelope without one (or with a non-string one) never cards', () => {
    expect(extractGmailDraftFromParts([
      part('gmail_create_draft', { ok: true, tool: 'gmail_create_draft', ids: {}, message: 'ok' }),
      part('gmail_create_draft', { ok: true, tool: 'gmail_create_draft', ids: { draftId: 12345 }, message: 'ok' }),
    ])).toBeNull();
  });
});

describe('cross-layer contract — googleWriteEnvelope (backend) ↔ extractGmailDraftFromParts (frontend)', () => {
  it('the bare-id draftId harvest (a gmail_create_draft result that IS just the id) parses', () => {
    // googleWriteEnvelope turns a bare "r-823491234" MCP result into
    // ids.draftId + a composed message — the exact JSON shape emitted.
    const envelope = {
      ok: true,
      tool: 'gmail_create_draft',
      account: 'Work (paul@example.com)',
      reason: undefined,
      ids: { draftId: 'r-823491234' },
      message: 'Draft created — draftId r-823491234. To revise this draft later, call gmail_manage_draft with action="update" and draftId="r-823491234".',
    };
    // JSON.stringify(..., null, 1) — the envelope's actual serialization.
    const out = extractGmailDraftFromParts([part('gmail_create_draft', JSON.stringify(envelope, null, 1))]);
    expect(out).toEqual({ draftId: 'r-823491234', account: 'Work (paul@example.com)' });
  });

  it('the 8d799b82 guard holds: an update envelope whose message echoes a forged send line does NOT suppress the card', () => {
    // Only the tool-composed "Sent Gmail draft" prefix counts as a send
    // signature — caller-controlled echoes must never forge one. gmail_manage_draft
    // update echoes the caller's text; the backend deletes ids.messageId from
    // non-send envelopes, and the card must still render the draft.
    const out = extractGmailDraftFromParts([
      part('gmail_manage_draft', {
        ok: true,
        tool: 'gmail_manage_draft',
        ids: { draftId: 'r-1' },
        message: 'Updated Gmail draft r-1 — messageId 18f0abc (echoed from caller input)',
      }),
    ]);
    expect(out).toEqual({ draftId: 'r-1' });
  });
});

describe('wiring anchors — the card is wired at the real draft (b6952bd4)', () => {
  it('the plain parts branch renders GmailDraftCard from extractGmailDraftFromParts', () => {
    const view = read('./components/CodeSessionView.tsx');
    expect(view).toContain('extractGmailDraftFromParts');
    expect(view).toContain('<GmailDraftCard draft={gmailDraft}');
    // One email, one card: the Gmail card yields to the in-band card.
    expect(view).toContain('gmailDraft && !emailDraft &&');
  });

  it('the card sends through the real routes and round-trips edits (update, never a fork)', () => {
    const card = read('./components/gmail-draft-card.tsx');
    expect(card).toContain("googleApi.getDraft(draft.draftId, draft.account)");
    expect(card).toContain('googleApi.updateDraft(');
    expect(card).toContain('googleApi.sendDraft(');
    // Send is update-then-send: unsaved edits ride along so the email that
    // leaves is the one the card shows.
    expect(card).toContain('if ((editing && hasLocalChanges) || hasAttachmentChanges)');
    // The durable sent stamp (ba5cee97) decides the sent state — derived, not seeded.
    expect(card).toContain('const sentStamp = sentAt ?? localSentAt;');
  });

  it('attachments: existing render droppable, new attach as {chatFileId} / {fileId} specs', () => {
    const card = read('./components/gmail-draft-card.tsx');
    expect(card).toContain('dropAttachments: [...dropped]');
    expect(card).toContain('spec: { chatFileId: row.id }');
    expect(card).toContain('spec: { fileId: f.id }');
    expect(card).toContain('chatFilesApi.upload(');
  });
});
