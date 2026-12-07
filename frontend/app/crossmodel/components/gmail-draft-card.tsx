/**
 * GmailDraftCard — the in-chat EDITABLE card for a REAL Gmail draft
 * (ticket b6952bd4, 2026-12-06).
 *
 * CONTEXT: the older chat had an in-band [SEND_EMAIL] marker card
 * (PlainEmailCard). The 2026-09-23 Gmail doctrine replaced that with REAL
 * drafts (gmail_create_draft / gmail_manage_draft), which fixed deliverability
 * but left NO card in the chat — the owner had to leave for Gmail or ask the
 * agent to send. This card renders from the tool_result envelope the write
 * persists on the message parts (extractGmailDraftFromParts) and is wired
 * straight at the real draft through three HTTP routes:
 *   GET  /google/draft        — authoritative content + attachments
 *   POST /google/draft        — round-trip edits (update, NEVER a fork)
 *   POST /google/send-draft   — the Send button (UI-confirmed send)
 *
 * ATTACHMENTS (owner scope, 2026-12-06): existing Gmail attachments render
 * with name/size and a remove toggle; new ones attach from the chat's files,
 * the Files page, or a direct upload (persisted as a durable ChatFile). Every
 * edit carries the untouched set forward server-side — an update never
 * silently strips attachments.
 *
 * SENT-STATE DISCIPLINE (ba5cee97): `sentAt` is the persisted
 * metadata.emailSent stamp on the drafting row. A re-opened chat renders
 * "Sent" from it — never a live Send button that would send twice. It can
 * arrive LATE (snapshot paints pre-send rows first), so card state is DERIVED
 * from it, like PlainEmailCard.
 */
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Paperclip, Pencil, Send, X, Check, Loader2, FileText, AlertCircle, RefreshCw } from 'lucide-react';
import { googleApi, chatFilesApi, filesApi, type ChatFileMeta, type GeneratedFileMeta } from '@/lib/api/crossmodel';
import { Button } from '@/components/ui/button';
import type { GmailDraftPart } from './code-transcript';

/** The draft view the backend returns (mirrors google-mcp.ts GmailDraftView). */
interface DraftView {
  draftId: string;
  messageId?: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  attachments: { filename: string; mimeType?: string; sizeLabel?: string; attachmentId?: string }[];
  /** True when Gmail's attachment set could not be read — editing is refused
   *  (review B1: an unverifiable set can only be carried forward as "none"). */
  attachmentsReadFailed?: boolean;
}

/** A not-yet-saved attachment the user added in this card session. */
interface PendingAttachment {
  filename: string;
  sizeLabel?: string;
  /** The spec the update route accepts: {chatFileId} | {fileId}. */
  spec: Record<string, unknown>;
}

export function GmailDraftCard({ draft, chatId, messageId, sentAt }: {
  draft: GmailDraftPart;
  chatId?: string;
  messageId?: string;
  sentAt?: string;
}) {
  const [view, setView] = useState<DraftView | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'gone' | 'error'>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<'saving' | 'sending' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // null = no local interaction this mount; the persisted stamp decides.
  const [localSentAt, setLocalSentAt] = useState<string | null>(null);
  const sentStamp = sentAt ?? localSentAt;

  const [editTo, setEditTo] = useState('');
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');

  // Attachment working set: existing (from the draft, droppable) + pending.
  const [dropped, setDropped] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<PendingAttachment[]>([]);
  const [attachPanelOpen, setAttachPanelOpen] = useState(false);
  const [chatFiles, setChatFiles] = useState<ChatFileMeta[]>([]);
  const [generatedFiles, setGeneratedFiles] = useState<GeneratedFileMeta[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    setPhase('loading');
    setLoadError(null);
    // Full result type on the catch fallback too (review B5): a bare
    // { success, error } widens `success` to boolean and breaks narrowing.
    type GetDraftResult = Awaited<ReturnType<typeof googleApi.getDraft>>;
    const res: GetDraftResult = await googleApi.getDraft(draft.draftId, draft.account)
      .catch((e: any): GetDraftResult => ({ success: false, error: String(e?.response?.data?.error ?? e?.message ?? e) }));
    if (!res.success) {
      setLoadError(res.error ?? null);
      setPhase(/not found|no longer|404/i.test(String(res.error)) ? 'gone' : 'error');
      return;
    }
    setView(res.draft ?? null);
    setEditTo(res.draft?.to ?? '');
    setEditSubject(res.draft?.subject ?? '');
    setEditBody(res.draft?.body ?? '');
    setDropped(new Set());
    setPending([]);
    setPhase('ready');
  }, [draft.draftId, draft.account]);

  useEffect(() => { void load(); }, [load]);

  // The attach panel's pickers (loaded on first open, kept for the session).
  useEffect(() => {
    if (!attachPanelOpen || !chatId) return;
    let cancelled = false;
    chatFilesApi.listForChat(chatId)
      .then(files => { if (!cancelled) setChatFiles(files); })
      .catch(() => { /* the panel just shows the upload path */ });
    filesApi.listGenerated(chatId)
      .then(files => { if (!cancelled) setGeneratedFiles(files); })
      .catch(() => { /* same — upload path still works */ });
    return () => { cancelled = true; };
  }, [attachPanelOpen, chatId]);

  const hasLocalChanges = editing
    ? (editTo !== (view?.to ?? '') || editSubject !== (view?.subject ?? '') || editBody !== (view?.body ?? ''))
    : false;
  const hasAttachmentChanges = dropped.size > 0 || pending.length > 0;
  const existingShown = view?.attachments?.filter(a => !dropped.has(a.filename)) ?? [];

  const buildChange = useCallback((): Record<string, unknown> => ({
    ...(editing ? { to: editTo, subject: editSubject, body: editBody } : {}),
    ...(pending.length ? { attachments: pending.map(p => p.spec) } : {}),
    ...(dropped.size ? { dropAttachments: [...dropped] } : {}),
  }), [editing, editTo, editSubject, editBody, pending, dropped]);

  const save = useCallback(async (): Promise<boolean> => {
    if (!view) return false;
    // Review M5: the Gmail update merge falls back to the EXISTING recipient/
    // subject when a field arrives empty — so clearing the To line and
    // tapping Send would silently mail the OLD recipient. Refuse here instead.
    if (editing && (!editTo.trim() || !editSubject.trim())) {
      setActionError('Recipient and subject cannot be empty — the Gmail update would silently fall back to the previous value.');
      return false;
    }
    setBusy('saving');
    setActionError(null);
    try {
      const res = await googleApi.updateDraft({ draftId: draft.draftId, ...(draft.account ? { label: draft.account } : {}), ...buildChange() } as Parameters<typeof googleApi.updateDraft>[0]);
      if (!res.success) {
        setActionError(res.error ?? 'The draft update did not land.');
        return false;
      }
      if (res.draft) {
        setView(res.draft);
        setEditTo(res.draft.to);
        setEditSubject(res.draft.subject);
        setEditBody(res.draft.body);
      }
      setDropped(new Set());
      setPending([]);
      setEditing(false);
      toast.success('Draft updated in Gmail');
      return true;
    } catch (e: any) {
      setActionError(String(e?.response?.data?.error ?? e?.message ?? e) || 'The draft update did not land.');
      return false;
    } finally {
      setBusy(null);
    }
  }, [view, draft.draftId, draft.account, buildChange]);

  const send = useCallback(async () => {
    if (!view) return;
    setBusy('sending');
    setActionError(null);
    try {
      // Unsafed edits ride along: update the real draft FIRST, then send it —
      // one tap, but the email that leaves is the one the card shows.
      if ((editing && hasLocalChanges) || hasAttachmentChanges) {
        const saved = await save();
        if (!saved) return;
      }
      const res = await googleApi.sendDraft({
        draftId: draft.draftId,
        ...(draft.account ? { label: draft.account } : {}),
        ...(chatId ? { chatId } : {}),
        ...(messageId ? { messageId } : {}),
      });
      if (!res.success) {
        // Backend refusal text carries the contract verbatim (e.g. the
        // unknown-outcome timeout warning) — surface it, never auto-retry.
        setActionError(res.error ?? 'The draft was not sent.');
        return;
      }
      setLocalSentAt(res.emailSent?.at ?? new Date().toISOString());
      toast.success('Email sent from Gmail draft');
    } catch (e: any) {
      setActionError(String(e?.response?.data?.error ?? e?.message ?? e) || 'The draft was not sent.');
    } finally {
      setBusy(null);
    }
  }, [view, editing, hasLocalChanges, hasAttachmentChanges, save, draft.draftId, draft.account, chatId, messageId]);

  const uploadFiles = useCallback(async (files: FileList | null) => {
    if (!files?.length || !chatId) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        try {
          const row = await chatFilesApi.upload(chatId, file);
          setPending(prev => [...prev, { filename: row.filename, sizeLabel: `${Math.max(1, Math.round(row.sizeBytes / 1024))} KB`, spec: { chatFileId: row.id } }]);
        } catch (e: any) {
          toast.error(String(e?.message ?? e) || `Could not attach ${file.name}`);
        }
      }
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [chatId]);

  // ── Sent: the durable stamp decides. ──────────────────────────────────────
  if (sentStamp) {
    return (
      <div className="mt-3 rounded-xl border border-success-border bg-success-soft/60 dark:bg-success-soft p-4 flex items-center gap-3" data-testid="gmail-draft-card-sent">
        <Check className="size-5 text-success flex-shrink-0" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-success-strong">Gmail draft sent</p>
          <p className="text-xs text-success/80 dark:text-success-accent mt-0.5 truncate">
            {view ? `To: ${view.to}` : (draft.account ? `via ${draft.account}` : '')}
          </p>
        </div>
      </div>
    );
  }

  // ── Loading / gone / error shells ─────────────────────────────────────────
  if (phase === 'loading') {
    return (
      <div className="mt-3 rounded-xl border border-line bg-hover/40 dark:bg-hover/10 px-4 py-3 flex items-center gap-2.5 text-sm text-ink-2" data-testid="gmail-draft-card-loading">
        <Loader2 className="size-4 animate-spin" />
        Gmail draft · loading…
      </div>
    );
  }
  if (phase === 'gone') {
    return (
      <div className="mt-3 rounded-lg border border-muted p-3 flex items-center gap-2 text-sm text-muted-foreground" data-testid="gmail-draft-card-gone">
        <X className="size-4 flex-shrink-0" />
        <span className="min-w-0">Gmail draft no longer in Gmail — sent or deleted. {draft.account ? <span className="text-ink-3">({draft.account})</span> : null}</span>
      </div>
    );
  }
  if (phase === 'error') {
    return (
      <div className="mt-3 rounded-lg border border-muted p-3 flex items-center gap-2 text-sm text-muted-foreground" data-testid="gmail-draft-card-error">
        <AlertCircle className="size-4 flex-shrink-0" />
        <span className="min-w-0 flex-1">{loadError ?? 'Could not read the Gmail draft.'}</span>
        <Button variant="ghost" size="sm" onClick={() => void load()} aria-label="Retry loading the draft">
          <RefreshCw className="size-4" />
        </Button>
      </div>
    );
  }
  if (!view) return null;

  // ── The card ───────────────────────────────────────────────────────────────
  const attachmentCount = existingShown.length + pending.length;
  return (
    <div className="mt-3 rounded-xl border border-line bg-hover/40 dark:bg-hover/10 overflow-hidden" data-testid="gmail-draft-card">
      <div className="flex items-center gap-2.5 px-4 py-2.5 bg-hover/60 dark:bg-hover/20 border-b border-line">
        <Paperclip className="size-4 text-ink-2 flex-shrink-0" />
        <span className="text-sm font-medium text-ink">Gmail draft</span>
        {draft.account && (
          <span className="ml-auto text-[11.5px] text-ink-3 truncate max-w-[60%]" title={draft.account}>{draft.account}</span>
        )}
      </div>

      <div className="p-4 space-y-2.5">
        {actionError && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive flex items-start gap-2" role="alert" data-testid="gmail-draft-card-error-banner">
            <AlertCircle className="size-4 flex-shrink-0 mt-0.5" />
            <span className="min-w-0 break-words">{actionError}</span>
          </div>
        )}

        {view.attachmentsReadFailed && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400 flex items-start gap-2" role="alert" data-testid="gmail-draft-card-attachments-unreadable">
            <AlertCircle className="size-4 flex-shrink-0 mt-0.5" />
            <span className="min-w-0 break-words">Gmail's attachments for this draft could not be read right now, so edits are disabled (an edit could not guarantee keeping them). Sending is still safe — it delivers the stored content.</span>
          </div>
        )}

        {editing ? (
          <div className="space-y-1.5">
            <label className="text-[11.5px] text-ink-3">To</label>
            <input
              className="w-full rounded-lg border border-line bg-card px-2.5 py-1.5 text-sm text-ink outline-none focus:ring-1 focus:ring-ring"
              value={editTo}
              onChange={e => setEditTo(e.target.value)}
              aria-label="Email recipient"
            />
            <label className="text-[11.5px] text-ink-3">Subject</label>
            <input
              className="w-full rounded-lg border border-line bg-card px-2.5 py-1.5 text-sm text-ink outline-none focus:ring-1 focus:ring-ring"
              value={editSubject}
              onChange={e => setEditSubject(e.target.value)}
              aria-label="Email subject"
            />
            <label className="text-[11.5px] text-ink-3">Body</label>
            <textarea
              className="w-full min-h-32 rounded-lg border border-line bg-card px-2.5 py-1.5 text-sm text-ink outline-none focus:ring-1 focus:ring-ring [overflow-wrap:anywhere]"
              value={editBody}
              onChange={e => setEditBody(e.target.value)}
              aria-label="Email body"
            />
          </div>
        ) : (
          <div className="space-y-1 text-sm">
            <div className="flex gap-2"><span className="text-[11.5px] text-ink-3 pt-0.5 w-14 flex-shrink-0">To</span><span className="text-ink break-words min-w-0 [overflow-wrap:anywhere]">{view.to}</span></div>
            {view.cc ? <div className="flex gap-2"><span className="text-[11.5px] text-ink-3 pt-0.5 w-14 flex-shrink-0">Cc</span><span className="text-ink break-words min-w-0 [overflow-wrap:anywhere]">{view.cc}</span></div> : null}
            <div className="flex gap-2"><span className="text-[11.5px] text-ink-3 pt-0.5 w-14 flex-shrink-0">Subject</span><span className="text-ink font-medium break-words min-w-0 [overflow-wrap:anywhere]">{view.subject}</span></div>
            <p className="text-xs text-ink-2 whitespace-pre-wrap [overflow-wrap:anywhere] max-h-40 overflow-y-auto mt-1.5 border-t border-line pt-2">{view.body}</p>
          </div>
        )}

        {/* Attachments: existing (removable) + pending (removable) */}
        {attachmentCount > 0 && (
          <div className="space-y-1" data-testid="gmail-draft-card-attachments">
            <div className="text-[11.5px] text-ink-3">Attachments ({attachmentCount})</div>
            <ul className="space-y-1">
              {existingShown.map(a => (
                <li key={`ex-${a.filename}`} className="flex items-center gap-2 rounded-lg border border-line px-2.5 py-1.5 text-xs">
                  <FileText className="size-3.5 text-ink-3 flex-shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-ink" title={a.filename}>{a.filename}{a.sizeLabel ? <span className="text-ink-3"> · {a.sizeLabel}</span> : null}</span>
                  <button type="button" className="text-ink-3 hover:text-destructive" aria-label={`Remove ${a.filename} from the email`} onClick={() => setDropped(prev => new Set([...prev, a.filename]))}>
                    <X className="size-3.5" />
                  </button>
                </li>
              ))}
              {pending.map((p, i) => (
                <li key={`pend-${i}`} className="flex items-center gap-2 rounded-lg border border-dashed border-line px-2.5 py-1.5 text-xs">
                  <Paperclip className="size-3.5 text-ink-3 flex-shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-ink" title={p.filename}>{p.filename}{p.sizeLabel ? <span className="text-ink-3"> · {p.sizeLabel}</span> : null}</span>
                  <span className="text-[10px] text-ink-3 flex-shrink-0">attaches on save</span>
                  <button type="button" className="text-ink-3 hover:text-destructive" aria-label={`Remove ${p.filename}`} onClick={() => setPending(prev => prev.filter((_, j) => j !== i))}>
                    <X className="size-3.5" />
                  </button>
                </li>
              ))}
            </ul>
            {dropped.size > 0 && (
              <p className="text-[11px] text-ink-3">{dropped.size} removed — applies on save/send.</p>
            )}
          </div>
        )}

        {/* Attach picker */}
        {attachPanelOpen && chatId && (
          <div className="rounded-lg border border-line p-2.5 space-y-2" data-testid="gmail-draft-card-attach-panel">
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
                {uploading ? <Loader2 className="size-3.5 animate-spin" /> : <Paperclip className="size-3.5" />} Upload from computer
              </Button>
              <input ref={fileInputRef} type="file" multiple className="hidden" onChange={e => void uploadFiles(e.target.files)} aria-label="Upload files to attach" />
            </div>
            {chatFiles.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11.5px] text-ink-3">This chat&apos;s files</div>
                <ul className="max-h-32 overflow-y-auto space-y-1">
                  {chatFiles.map(f => (
                    <li key={`cf-${f.id}`}>
                      <button type="button" className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-hover text-left" onClick={() => setPending(prev => [...prev, { filename: f.filename, sizeLabel: `${Math.max(1, Math.round(f.sizeBytes / 1024))} KB`, spec: { chatFileId: f.id } }])}>
                        <FileText className="size-3.5 text-ink-3 flex-shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-ink">{f.filename}</span>
                        <span className="text-[10px] text-ink-3 flex-shrink-0">{Math.max(1, Math.round(f.sizeBytes / 1024))} KB</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {generatedFiles.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11.5px] text-ink-3">Files page (this chat)</div>
                <ul className="max-h-32 overflow-y-auto space-y-1">
                  {generatedFiles.map(f => (
                    <li key={`gf-${f.id}`}>
                      <button type="button" className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-hover text-left" onClick={() => setPending(prev => [...prev, { filename: f.filename, sizeLabel: `${Math.max(1, Math.round(f.size / 1024))} KB`, spec: { fileId: f.id } }])}>
                        <FileText className="size-3.5 text-ink-3 flex-shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-ink">{f.filename}</span>
                        <span className="text-[10px] text-ink-3 flex-shrink-0">{f.format}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="flex justify-end">
              <Button variant="ghost" size="sm" onClick={() => setAttachPanelOpen(false)}>Done</Button>
            </div>
          </div>
        )}

        <div className="flex items-center gap-2 pt-1">
          {editing ? (
            <>
              <Button size="sm" disabled={busy !== null} onClick={() => void save()} data-testid="gmail-draft-card-save">
                {busy === 'saving' ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />} Save to Gmail
              </Button>
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => { setEditing(false); setEditTo(view.to); setEditSubject(view.subject); setEditBody(view.body); }}>
                Cancel
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="outline" disabled={busy !== null || !chatId} onClick={() => setAttachPanelOpen(o => !o)} aria-label="Attach files">
                <Paperclip className="size-3.5" /> Attach
              </Button>
              <Button variant="ghost" size="sm" disabled={busy !== null || !!view.attachmentsReadFailed} onClick={() => setEditing(true)} aria-label="Edit the draft">
                <Pencil className="size-3.5" /> Edit
              </Button>
              <Button size="sm" disabled={busy !== null} className="ml-auto" onClick={() => void send()} data-testid="gmail-draft-card-send">
                {busy === 'sending' ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />} Send
              </Button>
            </>
          )}
        </div>
        {editing && (
          <p className="text-[11px] text-ink-3">Edits round-trip to the real Gmail draft (update, not a copy).</p>
        )}
      </div>
    </div>
  );
}
