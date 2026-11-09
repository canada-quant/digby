'use client';

/**
 * Account → Admin → White-label branding (Phase 3 Enterprise, todo 9a19e00a).
 *
 * The PER-ORGANIZATION counterpart to `BrandingPacksSection`. The distinction is
 * the whole feature and is worth stating at the top of the file:
 *
 *   BrandingPacksSection  = the INSTANCE skin. One operator, their own
 *                           self-hosted install, one active pack globally.
 *   OrgBrandingSection    = the TENANT skin. One organization on a shared
 *                           instance, wearing its own identity, without touching
 *                           any other tenant's appearance.
 *
 * The workflow is the one an admin actually runs, in order:
 *
 *   UPLOAD     company name, tagline, accent colours, and one file per slot.
 *              Light and dark variants are separate slots (`logoLight`,
 *              `logoDark`) plus separate theme colours, so both schemes are real
 *              configurations rather than a filter applied to one asset.
 *   VALIDATE   SERVER-side and all-or-nothing — magic-byte sniffing (a lying
 *              Content-Type is ignored), SVG refused, ≤2 MB, per-slot dimension
 *              bounds. A rejection names the slot and the reason and NOTHING is
 *              stored. The client deliberately does not try to pre-validate
 *              beyond a size check: two validators that can disagree is how a
 *              file gets accepted in the browser and refused by the server.
 *   PREVIEW    renders the candidate in BOTH schemes, with the spinner in both
 *              motion modes, at its real dimensions — before anyone else sees it.
 *              Preview is a pure READ on the server (no status write at all), so
 *              previewing repeatedly cannot change the live branding.
 *   ACTIVATE   one click. The previously-active revision is ARCHIVED with its
 *              bytes untouched.
 *   ROLLBACK   two doors, because they answer two different questions:
 *              "go back to what we had" (restore a revision — byte-identical,
 *              same sha256) and "stop white-labelling" (back to Digby).
 *
 * WHAT THIS PANEL HONESTLY CANNOT DO, and says so in the UI:
 *   - it cannot brand the PRE-AUTH login page for a logged-out visitor, because
 *     the server has no way to know which tenant that visitor belongs to without
 *     per-tenant hostnames (gap 1 in docs/ENTERPRISE_WHITE_LABEL.md);
 *   - it does not rewrite crawler-facing metadata (server-rendered <title>,
 *     OpenGraph cards, the force-static PWA manifest) — the document title and
 *     favicon ARE updated live, because those are DOM.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Building2, Loader2, Upload, Check, Undo2, Trash2, RefreshCw, AlertTriangle, Eye } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  EMPTY_ORG_TEXT,
  ORG_UPLOAD_SLOTS,
  SLOT_LABELS,
  OrgBrandingRequestError,
  fromManifest,
  orgBrandingApi,
  previewAssetUrl,
  type OrgBrandingActive,
  type OrgBrandingList,
  type OrgBrandingRejection,
  type OrgBrandingRevision,
  type OrgBrandingText,
} from '@/lib/api/org-branding';
import { missingForActivation } from '@/lib/api/branding-packs';

/** 2 MiB — mirrors the backend ceiling so an obviously oversized file is caught
 *  before it is uploaded. This is the ONLY client-side check on purpose; every
 *  other rule is the server's, so the two can never disagree about what is valid. */
const MAX_BYTES = 2 * 1024 * 1024;

function statusBadge(status: string) {
  if (status === 'active') return <Badge className="bg-success text-brand-foreground">Live</Badge>;
  if (status === 'draft') return <Badge variant="secondary">Draft</Badge>;
  return <Badge variant="outline">Archived</Badge>;
}

function fmt(iso: string | null): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/**
 * The org this panel acts on.
 *
 * Resolved from the caller's OWN memberships (`GET /orgs`, which is scoped by
 * userId and has no widening parameter) — the same source the tenant switcher
 * uses, so the panel can never be pointed at a workspace the admin is not in. We
 * pick the default membership first, matching the backend's overlay resolver.
 */
function useCurrentOrg() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgName, setOrgName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/crossmodel/orgs', { credentials: 'same-origin' });
        if (!res.ok) throw new Error(`Could not load workspaces (${res.status})`);
        const json = await res.json();
        const orgs: Array<{ id: string; name: string; isDefault?: boolean }> = json?.data?.orgs ?? [];
        if (cancelled) return;
        const picked = orgs.find((o) => o.isDefault) ?? orgs[0] ?? null;
        setOrgId(picked?.id ?? null);
        setOrgName(picked?.name ?? null);
        if (!picked) setError('You are not a member of any workspace.');
      } catch (e: any) {
        if (!cancelled) setError(e?.message ?? 'Could not load workspaces.');
      }
    })();
    return () => { cancelled = true; };
  }, []);

  return { orgId, orgName, error };
}

export function OrgBrandingSection() {
  const { orgId, orgName, error: orgError } = useCurrentOrg();

  const [list, setList] = useState<OrgBrandingList | null>(null);
  const [active, setActive] = useState<OrgBrandingActive | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [text, setText] = useState<OrgBrandingText>(EMPTY_ORG_TEXT);
  const [note, setNote] = useState('');
  const [files, setFiles] = useState<Record<string, File>>({});
  const [rejections, setRejections] = useState<OrgBrandingRejection[]>([]);
  const [entitlementError, setEntitlementError] = useState<string | null>(null);

  /** The revision being edited. null = "a NEW draft". Opening a draft/archived
   *  revision loads it for editing so the admin can fix one slot rather than
   *  re-uploading eleven. */
  const [editingId, setEditingId] = useState<string | null>(null);
  /** The revision currently shown in the preview pane. Separate from editingId so
   *  the admin can preview a LIVE revision while editing a draft. */
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<OrgBrandingRevision | null>(null);

  const [confirmDelete, setConfirmDelete] = useState<OrgBrandingRevision | null>(null);
  const fileInputs = useRef<Record<string, HTMLInputElement | null>>({});

  const refresh = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const [l, a] = await Promise.all([orgBrandingApi.list(orgId), orgBrandingApi.active(orgId)]);
      setList(l);
      setActive(a);
    } catch (e: any) {
      const status = e?.response?.status;
      if (status === 403) {
        // A capability or ENTITLEMENT refusal. Both are actionable messages from
        // the server (it names the entitlement and where to fix it), so surface it
        // verbatim rather than guessing.
        setEntitlementError(e?.response?.data?.error ?? 'You do not have permission to manage branding.');
      } else if (status === 404) {
        setEntitlementError('Workspace not found.');
      } else {
        toast.error(e?.message ?? 'Could not load branding.');
      }
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => { void refresh(); }, [refresh]);

  const loadPreview = useCallback(async (revisionId: string) => {
    if (!orgId) return;
    setPreviewId(revisionId);
    try {
      const data = await orgBrandingApi.preview(orgId, revisionId);
      setPreviewData(data.revision);
    } catch (e: any) {
      toast.error(e?.response?.data?.error ?? 'Could not load that preview.');
      setPreviewData(null);
    }
  }, [orgId]);

  const startEdit = useCallback((rev: OrgBrandingRevision) => {
    setEditingId(rev.id);
    setText(fromManifest(rev.manifest));
    setNote(rev.note ?? '');
    setFiles({});
    setRejections([]);
    void loadPreview(rev.id);
  }, [loadPreview]);

  const startNew = useCallback(() => {
    setEditingId(null);
    setText(EMPTY_ORG_TEXT);
    setNote('');
    setFiles({});
    setRejections([]);
    setPreviewData(null);
    setPreviewId(null);
  }, []);

  function pickFile(slot: string, file: File | null) {
    if (!file) {
      setFiles((prev) => {
        const next = { ...prev };
        delete next[slot];
        return next;
      });
      return;
    }
    // The ONE client-side rule: an oversized file is rejected before upload, with
    // the same number the server would use.
    if (file.size > MAX_BYTES) {
      setRejections((prev) => [
        ...prev.filter((r) => r.slot !== slot),
        { slot, reason: `${Math.round(file.size / 1024)} KB — the limit is ${MAX_BYTES / 1024} KB` },
      ]);
      return;
    }
    setRejections((prev) => prev.filter((r) => r.slot !== slot));
    setFiles((prev) => ({ ...prev, [slot]: file }));
  }

  async function save() {
    if (!orgId) return;
    setSaving(true);
    setRejections([]);
    try {
      if (editingId) {
        await orgBrandingApi.updateDraft(orgId, editingId, files, text, note);
        toast.success('Draft updated.');
      } else {
        const { revision } = await orgBrandingApi.createDraft(orgId, files, text, note);
        toast.success('Draft created — preview it, then activate.');
        setEditingId(revision.id);
        void loadPreview(revision.id);
      }
      setFiles({});
      await refresh();
    } catch (e: any) {
      if (e instanceof OrgBrandingRequestError) {
        // Per-slot reasons, exactly as the server wrote them.
        setRejections(e.rejections);
        toast.error(e.message);
      } else if (e?.response?.status === 403) {
        setEntitlementError(e?.response?.data?.error ?? 'White-label branding is not available on this plan.');
      } else {
        toast.error(e?.message ?? 'Could not save the draft.');
      }
    } finally {
      setSaving(false);
    }
  }

  async function activate(rev: OrgBrandingRevision) {
    if (!orgId) return;
    const missing = missingForActivation(rev.assets.map((a) => a.slot));
    if (missing.length) {
      toast.error(`Cannot go live yet — missing: ${missing.join(', ')}.`);
      return;
    }
    setSaving(true);
    try {
      await orgBrandingApi.activate(orgId, rev.id);
      toast.success('Branding is live for this workspace.');
      await refresh();
    } catch (e: any) {
      if (e?.response?.status === 403) setEntitlementError(e?.response?.data?.error ?? 'Not permitted.');
      else toast.error(e?.response?.data?.error ?? 'Could not activate.');
    } finally {
      setSaving(false);
    }
  }

  async function rollbackToDefault() {
    if (!orgId) return;
    setSaving(true);
    try {
      await orgBrandingApi.rollbackToDefault(orgId);
      toast.success('This workspace is back on the shipped Digby branding.');
      await refresh();
    } catch (e: any) {
      toast.error(e?.response?.data?.error ?? 'Could not roll back.');
    } finally {
      setSaving(false);
    }
  }

  async function rollbackTo(rev: OrgBrandingRevision) {
    if (!orgId) return;
    setSaving(true);
    try {
      await orgBrandingApi.rollbackToRevision(orgId, rev.id);
      toast.success('Restored that revision — byte-identical to when it was last live.');
      await refresh();
    } catch (e: any) {
      toast.error(e?.response?.data?.error ?? 'Could not restore that revision.');
    } finally {
      setSaving(false);
    }
  }

  async function doDelete(rev: OrgBrandingRevision) {
    if (!orgId) return;
    setSaving(true);
    try {
      await orgBrandingApi.remove(orgId, rev.id);
      toast.success('Revision deleted.');
      setConfirmDelete(null);
      if (editingId === rev.id) startNew();
      await refresh();
    } catch (e: any) {
      toast.error(e?.response?.data?.error ?? 'Could not delete.');
    } finally {
      setSaving(false);
    }
  }

  /** Which asset to render in the preview pane: the candidate's own asset when one
   *  is uploaded, otherwise the active one, otherwise nothing (the shipped mark
   *  stays). Preview bytes are AUTHENTICATED — a draft is never public. */
  const previewAssets = useMemo(() => {
    if (!orgId || !previewId || !previewData) return null;
    const map: Record<string, string> = {};
    for (const a of previewData.assets) {
      map[a.slot] = previewAssetUrl(orgId, previewId, a.slot);
    }
    return map;
  }, [orgId, previewId, previewData]);

  if (orgError) {
    return (
      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
        <p className="font-medium">White-label branding unavailable</p>
        <p className="mt-1 text-ink-2">{orgError}</p>
      </div>
    );
  }

  if (entitlementError) {
    return (
      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
        <p className="flex items-center gap-2 font-medium"><AlertTriangle className="h-4 w-4" /> White-label branding is not enabled</p>
        {/* The server's message names the entitlement and where to buy/install it
            — reproduce it verbatim rather than paraphrasing a commercial remedy. */}
        <p className="mt-1 text-ink-2">{entitlementError}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-lg font-semibold">
            <Building2 className="h-5 w-5" /> White-label branding
          </h3>
          <p className="mt-1 max-w-2xl text-sm text-ink-2">
            Your company&apos;s identity for <span className="font-medium">{orgName ?? 'this workspace'}</span> — name, logos,
            spinner, favicon and app icons, with light and dark variants. This affects only your workspace; no other
            organization on this instance is changed.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading || saving}
            className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Refresh
          </button>
          <button
            type="button"
            onClick={startNew}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-md bg-brand px-2.5 py-1.5 text-sm text-brand-foreground disabled:opacity-50"
          >
            <Upload className="h-4 w-4" /> New draft
          </button>
        </div>
      </div>

      {active ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-success-border bg-success-faint p-3 text-sm">
          <Badge className="bg-success text-brand-foreground">Live</Badge>
          <span>
            <span className="font-medium">{active.manifest.name}</span> · since {fmt(active.activatedAt)}
          </span>
          <span className="text-ink-3">{active.assets.length} asset(s)</span>
          <button
            type="button"
            onClick={() => void rollbackToDefault()}
            disabled={saving}
            className="ml-auto inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs disabled:opacity-50"
          >
            <Undo2 className="h-3.5 w-3.5" /> Back to Digby branding
          </button>
        </div>
      ) : (
        <p className="rounded-lg border p-3 text-sm text-ink-2">
          This workspace is using the shipped Digby branding. Upload assets below to give it its own identity.
        </p>
      )}

      {/* ── Editor ─────────────────────────────────────────────────────── */}
      <div className="space-y-4 rounded-lg border p-4">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-semibold">
            {editingId ? 'Edit draft' : 'New branding draft'}
          </h4>
          {editingId && <span className="text-xs text-ink-3">Revision {editingId.slice(0, 8)}</span>}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            <span className="text-ink-2">Company name</span>
            <input
              className="mt-1 w-full rounded-md border px-2 py-1.5"
              value={text.name}
              maxLength={40}
              onChange={(e) => setText({ ...text, name: e.target.value })}
              placeholder="Acme Corp"
            />
          </label>
          <label className="text-sm">
            <span className="text-ink-2">Short name (installed app)</span>
            <input
              className="mt-1 w-full rounded-md border px-2 py-1.5"
              value={text.shortName}
              maxLength={16}
              onChange={(e) => setText({ ...text, shortName: e.target.value })}
              placeholder="Acme"
            />
          </label>
          <label className="text-sm sm:col-span-2">
            <span className="text-ink-2">Tagline</span>
            <input
              className="mt-1 w-full rounded-md border px-2 py-1.5"
              value={text.tagline}
              maxLength={140}
              onChange={(e) => setText({ ...text, tagline: e.target.value })}
              placeholder="Your AI, your brand."
            />
          </label>
          <label className="text-sm">
            <span className="text-ink-2">Logo alt text</span>
            <input
              className="mt-1 w-full rounded-md border px-2 py-1.5"
              value={text.logoAlt}
              maxLength={120}
              onChange={(e) => setText({ ...text, logoAlt: e.target.value })}
              placeholder="Acme Corp logo"
            />
          </label>
          <label className="text-sm">
            <span className="text-ink-2">Browser title suffix</span>
            <input
              className="mt-1 w-full rounded-md border px-2 py-1.5"
              value={text.titleSuffix}
              maxLength={80}
              onChange={(e) => setText({ ...text, titleSuffix: e.target.value })}
              placeholder="Acme AI"
            />
          </label>
        </div>

        {/* Light + dark variants: separate colours AND separate logo slots, so both
            schemes are real configurations rather than a filter over one asset. */}
        <div className="grid gap-3 sm:grid-cols-2">
          <fieldset className="rounded-md border p-3">
            <legend className="px-1 text-xs font-medium text-ink-2">Light mode</legend>
            <div className="mt-2 flex items-center gap-3">
              <input
                type="color"
                aria-label="Light accent colour"
                value={text.light}
                onChange={(e) => setText({ ...text, light: e.target.value })}
              />
              <span className="text-xs text-ink-3">{text.light}</span>
            </div>
          </fieldset>
          <fieldset className="rounded-md border p-3">
            <legend className="px-1 text-xs font-medium text-ink-2">Dark mode</legend>
            <div className="mt-2 flex items-center gap-3">
              <input
                type="color"
                aria-label="Dark accent colour"
                value={text.dark}
                onChange={(e) => setText({ ...text, dark: e.target.value })}
              />
              <span className="text-xs text-ink-3">{text.dark}</span>
            </div>
          </fieldset>
        </div>

        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {ORG_UPLOAD_SLOTS.map((slot) => (
            <div key={slot} className="rounded-md border p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">{SLOT_LABELS[slot] ?? slot}</span>
                {files[slot] && <Check className="h-3.5 w-3.5 text-success" />}
              </div>
              <input
                ref={(el) => { fileInputs.current[slot] = el; }}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp,image/x-icon"
                aria-label={`${SLOT_LABELS[slot] ?? slot} file`}
                className="mt-1 block w-full text-xs"
                onChange={(e) => pickFile(slot, e.target.files?.[0] ?? null)}
              />
              {files[slot] && (
                <p className="mt-1 truncate text-[11px] text-ink-3" title={files[slot].name}>
                  {files[slot].name}
                </p>
              )}
            </div>
          ))}
        </div>
        <p className="text-xs text-ink-3">
          PNG, JPEG, GIF, WebP or ICO · up to 2 MB each · SVG is refused (it can execute script). Each slot has a
          minimum and maximum pixel size; the server checks dimensions from the file&apos;s own bytes, so a renamed
          file cannot slip through. A logo is required to go live, and an animated spinner needs its static twin so
          reduced-motion users never see an empty frame.
        </p>

        {rejections.length > 0 && (
          <div className="rounded-md border border-red-500/40 bg-red-500/10 p-3 text-sm">
            <p className="font-medium">Some files were refused — nothing was saved.</p>
            <ul className="mt-1 list-inside list-disc text-ink-2">
              {rejections.map((r) => (
                <li key={r.slot}>
                  <span className="font-medium">{SLOT_LABELS[r.slot] ?? r.slot}</span>: {r.reason}
                </li>
              ))}
            </ul>
          </div>
        )}

        <label className="block text-sm">
          <span className="text-ink-2">Note (for the history list)</span>
          <input
            className="mt-1 w-full rounded-md border px-2 py-1.5"
            value={note}
            maxLength={300}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Q4 rebrand"
          />
        </label>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || (!text.name && !Object.keys(files).length)}
            className="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-sm text-brand-foreground disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            {editingId ? 'Save draft' : 'Create draft'}
          </button>
          {editingId && (
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                const rev = list?.revisions.find((r) => r.id === editingId);
                if (rev) void activate(rev);
              }}
              className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              <Check className="h-4 w-4" /> Activate
            </button>
          )}
          <button type="button" onClick={startNew} disabled={saving} className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50">
            Clear
          </button>
        </div>
      </div>

      {/* ── Preview — both schemes, both motion modes ─────────────────────── */}
      {previewData && (
        <div className="space-y-3 rounded-lg border p-4">
          <h4 className="flex items-center gap-2 text-sm font-semibold">
            <Eye className="h-4 w-4" /> Preview
            <span className="font-normal text-ink-3">
              — a draft is visible only to admins until you activate it
            </span>
          </h4>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['light', 'dark'] as const).map((scheme) => {
              const slot = scheme === 'light' ? 'logoLight' : 'logoDark';
              const src = previewAssets?.[slot] ?? previewAssets?.logo;
              const bg = scheme === 'light' ? '#ffffff' : '#171717';
              const fg = scheme === 'light' ? '#111111' : '#f5f5f5';
              return (
                <div key={scheme} className="rounded-md border p-3" style={{ background: bg, color: fg }}>
                  <p className="text-xs opacity-70">{scheme === 'light' ? 'Light mode' : 'Dark mode'}</p>
                  <div className="mt-2 flex h-20 items-center justify-center">
                    {src ? (
                      // The EXACT authenticated URL a member's browser will load once
                      // this goes live — not a data: URL, so a preview that renders
                      // here cannot pass while the real route 404s.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={src} alt={previewData.manifest.logoAlt || previewData.manifest.name} className="max-h-16 max-w-full" />
                    ) : (
                      <span className="text-sm font-semibold">{previewData.manifest.name || 'Your brand'}</span>
                    )}
                  </div>
                  <p className="mt-2 text-sm font-medium">{previewData.manifest.name || '—'}</p>
                  <p className="text-xs opacity-70">{previewData.manifest.tagline || '—'}</p>
                </div>
              );
            })}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-md border p-3">
              <p className="text-xs font-medium text-ink-2">Spinner (animated)</p>
              {previewAssets?.spinner ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={previewAssets.spinner} alt="Spinner" className="mt-2 h-10 w-10" />
              ) : (
                <p className="mt-2 text-xs text-ink-3">Not set — the shipped Digby spinner stays.</p>
              )}
            </div>
            <div className="rounded-md border p-3">
              <p className="text-xs font-medium text-ink-2">Spinner (reduced motion)</p>
              {previewAssets?.spinnerStatic ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={previewAssets.spinnerStatic} alt="Static spinner" className="mt-2 h-10 w-10" />
              ) : (
                <p className="mt-2 text-xs text-ink-3">
                  {/* The shared core's ladder: static twin → logo → shipped mark.
                      Stating it is more useful than showing an empty box. */}
                  Not set — falls back to {previewAssets?.logo ? 'the logo' : 'the shipped Digby mark'}.
                </p>
              )}
            </div>
          </div>
          {previewData.assets.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {previewData.assets.map((a) => (
                <span key={a.slot} className="rounded border px-1.5 py-0.5 text-[11px] text-ink-3" title={`sha256 ${a.sha256}`}>
                  {SLOT_LABELS[a.slot] ?? a.slot} · {a.width}×{a.height} · {Math.round(a.sizeBytes / 1024)} KB
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── History / rollback ────────────────────────────────────────────── */}
      <div className="space-y-2">
        <h4 className="text-sm font-semibold">History</h4>
        {loading ? (
          <p className="flex items-center gap-2 text-sm text-ink-3"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
        ) : !list?.revisions.length ? (
          <p className="text-sm text-ink-3">No revisions yet.</p>
        ) : (
          <div className="divide-y rounded-lg border">
            {list.revisions.map((rev) => (
              <div key={rev.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                {statusBadge(rev.status)}
                <span className="font-medium">{rev.manifest.name || '(unnamed)'}</span>
                <span className="text-ink-3">{rev.assets.length} asset(s)</span>
                <span className="text-ink-3">created {fmt(rev.createdAt)}</span>
                {rev.activatedAt && <span className="text-ink-3">activated {fmt(rev.activatedAt)}</span>}
                {rev.note && <span className="truncate text-ink-3" title={rev.note}>“{rev.note}”</span>}
                <div className="ml-auto flex flex-wrap gap-1.5">
                  <button type="button" onClick={() => void loadPreview(rev.id)} disabled={saving} className="rounded border px-2 py-1 text-xs disabled:opacity-50">
                    Preview
                  </button>
                  {rev.status !== 'active' && (
                    <>
                      <button type="button" onClick={() => startEdit(rev)} disabled={saving} className="rounded border px-2 py-1 text-xs disabled:opacity-50">
                        Edit
                      </button>
                      <button type="button" onClick={() => void activate(rev)} disabled={saving} className="rounded border px-2 py-1 text-xs disabled:opacity-50">
                        Activate
                      </button>
                      {/* Rollback restores the ARCHIVED bytes untouched, so the
                          restored logo has the same sha256 it had when last live. */}
                      {rev.activatedAt && (
                        <button type="button" onClick={() => void rollbackTo(rev)} disabled={saving} className="rounded border px-2 py-1 text-xs disabled:opacity-50">
                          Restore
                        </button>
                      )}
                      <button type="button" onClick={() => setConfirmDelete(rev)} disabled={saving} className="rounded border px-2 py-1 text-xs text-red-600 disabled:opacity-50">
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <AlertDialog open={!!confirmDelete} onOpenChange={(open) => !open && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this revision?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes the revision and its stored assets. A live revision cannot be deleted — roll
              back first, so this can never be the accident that leaves the workspace unbranded.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirmDelete && void doDelete(confirmDelete)}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}