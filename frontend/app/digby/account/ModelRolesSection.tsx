'use client';

/**
 * Model roles — Digby Edge admin section (Account → Admin → Endpoints, below
 * the endpoint registry). Lets an admin point each NAMED SEAT of the Digby
 * experience (Digby the lead, Checker models, The Helper fast tier, the
 * background utility model, the capability seats — Image reader, PDF reader
 * (OCR), Browser agent, Computer-use vision, Grounding (AGT-6 — follows
 * Computer-use vision until assigned), Digby Kids — the RAG embeddings/reranker,
 * and the speech seats ASR + TTS) at a built-in model or any registered custom
 * endpoint model ("<label>:<modelId>") — so an Edge instance without the cloud
 * provider keys can run the FULL experience on its own servers. Seat names are
 * the SAME strings the chat's status stream and More-info cards show (owner
 * 2026-09-15). Every model call is a seat, the built-in picks per seat come
 * from the backend (`builtInOptions`), and a read-only MODEL MAP below the
 * seats lists every built-in model's fixed call parameters and every fixed
 * chain (fallback orders, pipelines).
 *
 * "Add custom fallback" (owner 2026-09-15): fallbackable seats carry a second
 * picker — the model that serves when the seat's own model fails — replacing
 * Digby's built-in fallback behaviour (described under the picker).
 *
 * Every row has a live "Test" button that exercises the REAL call shape
 * (streamed chat completion to first token / /embeddings with the 1536-dim
 * check / Cohere-style /rerank / multipart /audio/transcriptions with a tiny
 * silent WAV) — not just GET /models. The fallback slot has its own Test.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  modelRolesApi, modelEndpointsApi, isChatCapableModel,
  type ModelRole, type ModelRoleTestResult, type ModelEndpoint, type ProviderKeyStatus, type BuiltInModelInfo, type FixedChain,
  type SeatApplyReport,
} from '@/lib/api/model-endpoints';
import { groupModelRoles, summarizeProviderKeys } from '@/lib/model-role-groups';
import { Loader2, PlugZap, Check, X, UsersRound, KeyRound, LifeBuoy, Plus, Map, ChevronDown, ChevronRight, SlidersHorizontal, BookOpen } from 'lucide-react';
import { ExpandableDataImage } from '@/components/ui/custom/prompt/expandable-data-image';
import { AutoPoolsPanel } from './AutoPoolsPanel';
import { ReflectionCouncilPanel } from './ReflectionCouncilPanel';
import { GhostModePanel } from './GhostModePanel';

// ── Seats govern sessions (2026-09-28): "Apply seats to existing sessions" ──
//
// The Workspace default seat now governs every coding session at run time
// (explicit session pick → human-set project pick → a preference the user set
// themselves → the seat). This action is the one-click re-point for the
// RECORDS: it clears framework-stamped project overrides that point at
// built-ins, re-stamps provenance-less live sessions to the seat and lists the
// explicit picks it leaves alone. Dry-run preview first, then apply.

/** One line per counter of a report — pure, shared by the preview and the applied result. */
export function seatApplySummaryLines(r: SeatApplyReport): string[] {
  return [
    `Seat: ${r.seat}`,
    `Projects: ${r.projects.cleared} override${r.projects.cleared === 1 ? '' : 's'} ${r.dryRun ? 'to clear' : 'cleared'} (framework-stamped built-ins), ${r.projects.kept} human / registry pick${r.projects.kept === 1 ? '' : 's'} left alone`,
    `Sessions: ${r.sessions.restamped} live session${r.sessions.restamped === 1 ? '' : 's'} ${r.dryRun ? 'to re-stamp' : 're-stamped'} to the seat, ${r.sessions.explicit} explicit pick${r.sessions.explicit === 1 ? '' : 's'} left alone, ${r.sessions.alreadyOnSeat} already on the seat`,
    `Preferences: ${r.prefs.explicit} explicit personal pick${r.prefs.explicit === 1 ? '' : 's'} (their sessions follow it), ${r.prefs.ignored} stored value${r.prefs.ignored === 1 ? '' : 's'} with no explicit marker (the seat governs — nothing to change)`,
    ...(r.errors.length ? [`Errors: ${r.errors.length} — ${r.errors.slice(0, 3).join('; ')}${r.errors.length > 3 ? ' …' : ''}`] : []),
  ];
}

function SeatApplyPanel({ onApplied }: { onApplied: () => void }) {
  const [busy, setBusy] = useState<'preview' | 'apply' | null>(null);
  const [preview, setPreview] = useState<SeatApplyReport | null>(null);
  const [applied, setApplied] = useState<SeatApplyReport | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const runPreview = async () => {
    setBusy('preview');
    setApplied(null);
    try {
      setPreview(await modelRolesApi.applySeats(true));
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.response?.data?.message || 'Preview failed');
    } finally {
      setBusy(null);
    }
  };
  const runApply = async () => {
    setConfirmOpen(false);
    setBusy('apply');
    try {
      const r = await modelRolesApi.applySeats(false);
      setApplied(r);
      setPreview(null);
      toast.success(`Applied — ${r.sessions.restamped} session(s) re-stamped, ${r.projects.cleared} project override(s) cleared`);
      onApplied();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.response?.data?.message || 'Apply failed');
    } finally {
      setBusy(null);
    }
  };
  const shown = applied ?? preview;
  return (
    <div className="rounded-xl border p-3 space-y-2" data-testid="seat-apply-panel">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <span className="text-xs font-semibold">Apply seats to existing sessions</span>
          <p className="text-[11px] text-muted-foreground mt-0.5">
            Seats govern every coding session at run time (an explicit session pick, a human-set project pick or a personal pick you made yourself still wins). This re-points the records: it clears framework-stamped project overrides that name a built-in model, re-stamps live sessions with no provenance to the Workspace default seat, and lists the explicit picks it leaves alone. Preview first — nothing is written until you apply.
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={runPreview} disabled={busy !== null} data-testid="seat-apply-preview">
          {busy === 'preview' && <Loader2 className="size-3.5 animate-spin mr-1" />}
          Preview (dry run)
        </Button>
        <Button size="sm" onClick={() => setConfirmOpen(true)} disabled={busy !== null || !preview} data-testid="seat-apply-run" title={preview ? 'Apply the previewed plan' : 'Run the preview first'}>
          {busy === 'apply' && <Loader2 className="size-3.5 animate-spin mr-1" />}
          Apply seats to existing sessions
        </Button>
      </div>
      {shown && (
        <div className="rounded-md border border-dashed px-2 py-1 text-[11px] space-y-0.5" data-testid="seat-apply-report">
          <p className="font-medium">{shown.dryRun ? 'Preview — nothing written yet' : 'Applied'} · {new Date(shown.at).toISOString().slice(0, 16).replace('T', ' ')}Z</p>
          {seatApplySummaryLines(shown).map(line => <p key={line} className="text-muted-foreground break-words">{line}</p>)}
          {shown.projects.rows.filter(r => r.action === 'cleared').length > 0 && (
            <p className="text-muted-foreground break-words">Project overrides {shown.dryRun ? 'to clear' : 'cleared'}: {shown.projects.rows.filter(r => r.action === 'cleared').map(r => `${r.projectId.slice(0, 8)} (${r.codingModel})`).join(', ')}</p>
          )}
          {shown.sessions.rows.filter(r => r.action === 'explicit').length > 0 && (
            <p className="text-muted-foreground break-words">Explicit session picks left alone: {shown.sessions.rows.filter(r => r.action === 'explicit').map(r => `${r.sessionId.slice(0, 8)} (${r.from}, ${r.modelSource})`).join(', ')}</p>
          )}
        </div>
      )}
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Apply seats to existing sessions?</AlertDialogTitle>
            <AlertDialogDescription>
              {preview ? seatApplySummaryLines(preview).join(' · ') : 'Run the preview first.'} Explicit picks (a session set with set_session_model or a spawn-time model, a human-set project pick, a personal pick you made yourself) are never touched.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={runApply}>Apply</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Roles whose call shape is not chat/completions — they take any registered
 *  endpoint model (no [coding] flag), never a built-in chat id. Mirrors
 *  NON_CHAT_ROLES in backend model-roles.service.ts. */
const NON_CHAT_ROLES = new Set(['embeddings', 'rerank', 'asr', 'tts']);

/** Seats that send images inline — their custom endpoint models must be
 *  flagged [vision] as well as [coding]. Mirrors VISION_ROLES in the backend
 *  (AGT-6: + the Grounding seat, which sends the screenshot to locate a target). */
const VISION_ROLES = new Set(['vision_describe', 'pdf_ocr', 'computer_vision', 'grounding']);

/** Image GENERATION seats (owner ask 2026-09-24): the picker offers the
 *  backend's built-in image ids (builtInOptions) plus registry models flagged
 *  [image] (an OpenAI-shaped /images/generations route) — never [coding] chat
 *  models. Mirrors IMAGE_ROLES in the backend. */
const IMAGE_ROLES = new Set(['image_generate']);

/** Video GENERATION seats (public c8f80ec / #57): the picker offers the
 *  backend's built-in video ids (builtInOptions) plus registry models flagged
 *  [video] (the OpenAI Videos API) — never chat models. Mirrors VIDEO_ROLES in
 *  the backend. */
const VIDEO_ROLES = new Set(['video_generate']);

/** The built-in ids a seat accepts come from the backend (`builtInOptions`,
 *  computed by builtInOptionsFor — ONE source of truth for the save-time gate
 *  and this picker). Pre-2026-09-22 backends omit the field → no built-ins
 *  offered rather than a stale client-side list. */
const builtInsFor = (role: ModelRole): string[] => role.builtInOptions ?? [];

/** The Image generator seat's Test result carries the probe's actual picture
 *  (2026-09-24) — shown as a small expandable thumbnail (click → lightbox) so
 *  the admin SEES what the seat draws, not just "connected". */
function ProbeImage({ image, label }: { image: { mediaType: string; data: string }; label: string }) {
  return (
    <div className="mt-1.5" data-testid="probe-image">
      <ExpandableDataImage
        src={`data:${image.mediaType};base64,${image.data}`}
        alt={label}
        className="max-h-32 max-w-full rounded-md border border-border object-contain"
      />
    </div>
  );
}

/** The Video generator seat's Test result carries the probe's actual CLIP
 *  (public c8f80ec / #57) — played inline so the admin SEES what the seat renders. */
function ProbeVideo({ video, label }: { video: { mediaType: string; data: string; durationSec?: number }; label: string }) {
  return (
    <div className="mt-1.5" data-testid="probe-video">
      <video
        src={`data:${video.mediaType};base64,${video.data}`}
        controls
        playsInline
        preload="metadata"
        className="max-h-40 max-w-full rounded-md border border-border bg-black"
        aria-label={label}
      />
    </div>
  );
}

export function ModelRolesSection() {
  const [roles, setRoles] = useState<ModelRole[]>([]);
  const [providerKeys, setProviderKeys] = useState<ProviderKeyStatus[]>([]);
  const [builtIns, setBuiltIns] = useState<BuiltInModelInfo[]>([]);
  const [chains, setChains] = useState<FixedChain[]>([]);
  const [sovereignStrict, setSovereignStrict] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [legacySeatsOpen, setLegacySeatsOpen] = useState(false);
  const [providerKeysOpen, setProviderKeysOpen] = useState(false);
  const [seatApplyOpen, setSeatApplyOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [endpoints, setEndpoints] = useState<ModelEndpoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  // Custom fallback per seat (owner 2026-09-15) — '' = Digby's built-in behaviour.
  const [fallbackDraft, setFallbackDraft] = useState<Record<string, string>>({});
  // Seats whose "Add custom fallback" picker is open (a saved fallback opens it).
  const [fallbackOpen, setFallbackOpen] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [testingRole, setTestingRole] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ModelRoleTestResult>>({});

  const resetDraft = (rs: ModelRole[]) => {
    const d: Record<string, string> = {};
    const f: Record<string, string> = {};
    const open: Record<string, boolean> = {};
    for (const r of rs) {
      d[r.key] = r.override ?? '';
      f[r.key] = r.fallback ?? '';
      if (r.fallback) open[r.key] = true;
    }
    setDraft(d);
    setFallbackDraft(f);
    setFallbackOpen(prev => ({ ...prev, ...open }));
  };

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const [rolesResp, eps] = await Promise.all([
        modelRolesApi.list(),
        modelEndpointsApi.list(),
      ]);
      setRoles(rolesResp.roles);
      setProviderKeys(rolesResp.providerKeys);
      setBuiltIns(rolesResp.builtIns);
      setChains(rolesResp.chains);
      setSovereignStrict(rolesResp.sovereignStrictMode === true);
      setEndpoints(eps);
      resetDraft(rolesResp.roles);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Registry options: agent seats take every CHAT-capable model (2026-09-27 —
  // "coding is a seat choice, not a model capability": kind 'chat', the legacy
  // [coding] flag, a detection, or an id that does not look like an
  // embeddings / rerank / asr / tts / image / video model — the run path
  // applies the same rule); embeddings/rerank/asr/tts take ANY registered model.
  const registryOptions = useMemo(() => {
    const all: Array<{ spec: string; name: string; chatCapable: boolean; image: boolean; video: boolean }> = [];
    for (const ep of endpoints.filter(e => e.enabled)) {
      for (const m of ep.models) {
        all.push({ spec: `${ep.label}:${m.id}`, name: `${ep.label} · ${m.displayName || m.id}`, chatCapable: isChatCapableModel(m), image: m.image === true, video: m.video === true });
      }
    }
    return all;
  }, [endpoints]);

  const dirtyKeys = roles.filter(r => (draft[r.key] ?? '') !== (r.override ?? '')).map(r => r.key);
  const dirtyFallbackKeys = roles.filter(r => r.fallbackable && (fallbackDraft[r.key] ?? '') !== (r.fallback ?? '')).map(r => r.key);
  const dirtyCount = dirtyKeys.length + dirtyFallbackKeys.length;

  const save = async () => {
    if (!dirtyCount) return;
    setSaving(true);
    try {
      const patch: Record<string, string> = {};
      for (const k of dirtyKeys) patch[k] = draft[k] ?? '';
      const fallbacks: Record<string, string> = {};
      for (const k of dirtyFallbackKeys) fallbacks[k] = fallbackDraft[k] ?? '';
      const { roles: rs, warnings } = await modelRolesApi.updateWithWarnings(patch, fallbacks);
      setRoles(rs);
      resetDraft(rs);
      // 09a03aef: save-time advisories (a slow [image] seat model that will
      // time out at chat sizes) surface as their own warning toast — the save
      // SUCCEEDED, but the admin must see WHY the seat would silently serve a
      // fallback model. One toast per warning (a multi-seat save can produce
      // several), each long-lived like ModelEndpointsSection's clamped-fields
      // advisory.
      toast.success('Model roles saved');
      for (const w of warnings) toast.warning(w, { duration: 10000 });
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to save model roles');
    } finally {
      setSaving(false);
    }
  };

  const runTest = async (role: ModelRole, slot: 'seat' | 'fallback' = 'seat') => {
    const resultKey = slot === 'fallback' ? `${role.key}:fallback` : role.key;
    setTestingRole(resultKey);
    setTestResults(prev => { const { [resultKey]: _gone, ...rest } = prev; return rest; });
    try {
      // Tests the CURRENT selection (saved or not) — '' exercises the built-in
      // default; the fallback slot tests its own candidate.
      // Ticket 61d33af9 (2026-10-10): the image seat rides the STREAMING test —
      // its probe can run 180 s (a real self-hosted image backend takes ~118 s
      // at the OpenAI Images default shape), which outlives every sync JSON
      // timeout on the path (client 45 s default, ALB 60 s idle); the stream
      // keepalives past all of them and delivers the same result object.
      const call = slot === 'fallback'
        ? { role: role.key, model: fallbackDraft[role.key] ?? '', opts: { fallback: true } as const }
        : { role: role.key, model: draft[role.key] ?? '', opts: undefined as undefined | { fallback: true } };
      // A video probe renders a clip for minutes — same streaming path as the
      // image seat (the sync JSON would die at the ALB's 60 s idle timeout).
      const result = IMAGE_ROLES.has(role.key) || VIDEO_ROLES.has(role.key)
        ? await modelRolesApi.testStream(call.role, call.model, call.opts)
        : await modelRolesApi.test(call.role, call.model, call.opts);
      setTestResults(prev => ({ ...prev, [resultKey]: result }));
      const who = slot === 'fallback' ? `${role.persona} fallback` : role.persona;
      if (result.ok) toast.success(`${who}: connected (${(result.latencyMs / 1000).toFixed(1)}s)`);
      else toast.error(`${who}: ${result.error || 'connection failed'}`);
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Test failed');
    } finally {
      setTestingRole(null);
    }
  };

  const providerKeySummary = useMemo(() => summarizeProviderKeys(providerKeys), [providerKeys]);

  if (loading) {
    return <div className="flex items-center justify-center py-12"><Loader2 className="size-5 animate-spin text-brand-accent" /></div>;
  }
  if (loadError) {
    return (
      <div className="rounded-xl border border-dashed p-6 text-center text-xs text-muted-foreground">
        Failed to load model roles. <button className="underline" onClick={load}>Retry</button>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold flex items-center gap-1.5">
            <UsersRound className="size-4 text-brand-accent" /> Model roles
            {sovereignStrict && (
              <Badge
                variant="outline"
                className="text-[10px] font-medium border-success/50 text-success"
                data-testid="sovereign-strict-badge"
                title="Sovereign strict mode is active: built-in external vendor API keys and public third-party vendor hosts are hard-blocked; only configured sovereign endpoints serve traffic."
              >
                Sovereign Strict
              </Badge>
            )}
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Choose which model serves each seat of Digby — Digby (the lead), Checker models (configured below), the helper tier, background utility, the capability seats (image reader, PDF OCR, browser agent, computer use, grounding, Digby Kids), RAG embeddings/rerank, and speech-to-text plus text-to-speech. The Image generator seat draws the pictures generate_image makes and the Video generator seat renders the short clips generate_video makes.
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            <span className="font-medium text-foreground">Instance-wide:</span> defaults for every user and chat (live within ~30 seconds, no redeploy). Seats govern EXISTING coding sessions too — yielding only to an explicit session pick, a human-set project pick, or a personal pick in Account → Coding.
          </p>
        </div>
        {dirtyCount > 0 && (
          <Button size="sm" onClick={save} disabled={saving} className="shrink-0">
            {saving && <Loader2 className="size-3.5 animate-spin mr-1" />}
            Save {dirtyCount} change{dirtyCount === 1 ? '' : 's'}
          </Button>
        )}
      </div>

      {/* Dynamic roster phase 1 (2026-10-03): Checker models & per-lane Auto pools — primary configuration at the top of Model roles. */}
      <AutoPoolsPanel />

      {(() => {
        const deprecatedRoles = roles.filter(r => r.deprecated);
        const legacyDirty = deprecatedRoles.some(r => (draft[r.key] ?? '') !== (r.override ?? '') || (r.fallbackable && (fallbackDraft[r.key] ?? '') !== (r.fallback ?? '')));
        const showLegacy = legacySeatsOpen || legacyDirty;
        const renderedCards = roles.map(role => {
          const value = draft[role.key] ?? '';
          const nonChat = NON_CHAT_ROLES.has(role.key);
          const options = nonChat ? registryOptions : registryOptions.filter(o => o.chatCapable);
          const builtIns = builtInsFor(role);
          const needsVision = VISION_ROLES.has(role.key);
          // The Utility seat's custom fallback takes ONLY custom endpoint specs —
          // the backend (assertAssignable asFallback) refuses built-in ids for
          // it: they are already legs of the built-in chain (DeepSeek primary /
          // DashScope safety net), so offering them would be redundant-to-harmful.
          const fallbackBuiltIns = role.key === 'utility' ? [] : builtIns;
          // Image generator seat (2026-09-24): registry options are the models
          // flagged [image] (an /images/generations route), never the [coding]
          // chat models; the built-in image ids come from builtInOptions.
          const imageSeat = IMAGE_ROLES.has(role.key);
          // Video generator seat (public c8f80ec / #57): same rule with the [video] flag.
          const videoSeat = VIDEO_ROLES.has(role.key);
          const seatOptions = imageSeat
            ? registryOptions.filter(o => o.image)
            : videoSeat
              ? registryOptions.filter(o => o.video)
              : options;
          const test = testResults[role.key];
          const fallbackTest = testResults[`${role.key}:fallback`];
          const dirty = value !== (role.override ?? '');
          const fallbackValue = fallbackDraft[role.key] ?? '';
          const fallbackDirty = role.fallbackable && fallbackValue !== (role.fallback ?? '');
          const showFallback = role.fallbackable && (fallbackOpen[role.key] || !!role.fallback || !!fallbackValue);
          // An inheriting seat's "Default" IS the parent seat's model (AGT-6:
          // the Grounding seat follows Computer-use vision) — name the parent
          // so an admin sees that leaving it unset changes nothing.
          const followsPersona = role.inheritsFrom ? roles.find(r => r.key === role.inheritsFrom)?.persona : undefined;
          return {
            key: role.key,
            deprecated: !!role.deprecated,
            el: (
            <div key={role.key} className={cn('rounded-xl border p-3', (dirty || fallbackDirty) && 'border-brand-accent/50')}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{role.persona}</span>
                {role.deprecated && (
                  <Badge
                    variant="outline"
                    className="text-[10px] text-muted-foreground"
                    title={role.key === 'coding_default'
                      ? 'Superseded by the unified Digby primary lead seat — leave unset so workspace/coding sessions follow Digby automatically.'
                      : 'Superseded by Checker models above — kept as fallback when the Checker models list is empty and for legacy seats that inherit from it.'}
                  >
                    deprecated
                  </Badge>
                )}
                {role.override && <Badge variant="secondary" className="text-[10px]">custom</Badge>}
                {role.override && role.resolves === false && (
                  <Badge variant="destructive" className="text-[10px]" title="The assigned endpoint model no longer resolves (endpoint deleted/disabled/renamed) — this seat is silently running its default until fixed.">
                    not resolving
                  </Badge>
                )}
                {role.servable === false && !dirty && (
                  <Badge variant="destructive" className="text-[10px] font-mono" title={role.unservableReason || 'This seat\'s model cannot be served on this instance — assign an endpoint model or set the provider API key.'}>
                    {role.missingEnvKey ? `add ${role.missingEnvKey}` : 'no API key on this instance'}
                  </Badge>
                )}
                {role.latched && (
                  // 2026-09-27: the seat's model was rejected DETERMINISTICALLY (tools over
                  // the model's cap, reasoning_effort refused with tools, tools unsupported,
                  // unknown parameter, model not found, context too long) and is latched off —
                  // the runs use the fallback until `until`. Harness fact from loop_metrics.
                  <Badge
                    variant="outline"
                    data-testid="seat-latched"
                    className="text-[10px] border-warn/60 bg-warn/10 text-warn-ink max-w-full whitespace-normal break-words"
                    title={`${role.latched.fingerprint ? `${role.latched.fingerprint} — ` : ''}${role.latched.reason}. Retried after ${role.latched.until.slice(0, 16).replace('T', ' ')}Z. Fix the model entry in Endpoints (max tools / effort / kind) or re-seat.`}
                  >
                    seat unusable: {role.latched.reason} — running on {role.latched.to || 'the built-in fallback'} since {role.latched.since.slice(0, 16).replace('T', ' ')}Z (retried after {role.latched.until.slice(11, 16)}Z)
                  </Badge>
                )}
                {role.quickAnswersOn && !dirty && (
                  // 2026-11-24: this seat's model reasons before every answer and cannot be told not to, so a
                  // one-line fact waited ~10 s for its first word. Quick turns run on a model that answers straight
                  // away; the seat is untouched and takes over again the moment it holds a model that can.
                  <Badge
                    variant="outline"
                    data-testid="seat-quick-answers-on"
                    className="text-[10px] border-warn/60 bg-warn/10 text-warn-ink max-w-full whitespace-normal break-words"
                    title={`${role.quickAnswersOn.reason}, so quick turns would wait for reasoning nobody reads. They are answered on ${role.quickAnswersOn.model} with thinking off. Seat a model that can answer without thinking (for example deepseek-flash or qwen3.6-flash) to choose it yourself, or set QUICK_LANE_NO_THINK_DISABLED=1 to make this seat's model answer.`}
                  >
                    quick turns answer on {role.quickAnswersOn.model} — {role.quickAnswersOn.reason}
                  </Badge>
                )}
                {role.providerClass === 'frontier' && (
                  <Badge variant="destructive" className="text-[10px]" title={role.frontierSeatsAllowed !== false
                    ? 'This seat runs a frontier-class model (a frontier vendor host, or a proxy model id naming a closed frontier family). Auto-routed pools stay open-model only; this explicit seat setting saves, serves and tests normally — the badge and a seat_governance telemetry row are the only effect. FRONTIER_SEATS_REFUSE=1 would make the next save of such a model refuse.'
                    : 'This seat runs a frontier-class model (a frontier vendor host, or a proxy model id naming a closed frontier family). FRONTIER_SEATS_REFUSE=1 is set on this instance: the seat keeps serving and testing, but re-saving this model is refused — assign an open-weight model, or unset the switch.'}>
                    frontier
                  </Badge>
                )}
                {role.fallbackProviderClass === 'frontier' && (
                  <Badge variant="destructive" className="text-[10px]" title={role.frontierSeatsAllowed !== false
                    ? 'The custom fallback is a frontier-class model. It saves and serves normally (observe-only governance; a seat_governance telemetry row records it); FRONTIER_SEATS_REFUSE=1 would make re-saving it refuse.'
                    : 'The custom fallback is a frontier-class model and FRONTIER_SEATS_REFUSE=1 is set on this instance — re-saving it on a chat / supervisor seat is refused (an owner-confirmed set_model_role_fallback card still passes).'}>
                    frontier fallback
                  </Badge>
                )}
                {role.fallback && (
                  <Badge variant="secondary" className="text-[10px]" title={`Custom fallback: ${role.fallback}`}>
                    <LifeBuoy className="size-2.5 mr-0.5" /> fallback set
                  </Badge>
                )}
                {role.fallback && role.fallbackResolves === false && (
                  <Badge variant="destructive" className="text-[10px]" title="The custom fallback model no longer resolves (endpoint deleted/disabled/renamed) — Digby's built-in fallback behaviour applies until fixed.">
                    fallback not resolving
                  </Badge>
                )}
                {(dirty || fallbackDirty) && <Badge className="text-[10px] bg-brand-accent">unsaved</Badge>}
                <div className="flex-1" />
                <select
                  value={value}
                  onChange={e => setDraft(d => ({ ...d, [role.key]: e.target.value }))}
                  className="h-8 max-w-[260px] rounded-md border bg-background px-2 text-xs font-mono"
                  aria-label={`${role.persona} model`}
                >
                  <option value="">Default — {role.defaultModel || (role.followsSession ? "each lane's own coding model" : sovereignStrict ? (role.key === 'embeddings' ? 'optional — PostgreSQL full-text search' : role.key === 'rerank' ? 'optional — fused ranking' : 'unset — assign an endpoint model') : 'built-in chain')}{followsPersona ? ` (follows ${followsPersona})` : ''}</option>
                  {builtIns.length > 0 && (
                    <optgroup label="Built-in models">
                      {builtIns.map(id => <option key={id} value={id}>{id}</option>)}
                    </optgroup>
                  )}
                  {seatOptions.length > 0 && (
                    <optgroup label="Custom endpoints">
                      {seatOptions.map(o => <option key={o.spec} value={o.spec}>{o.name}</option>)}
                    </optgroup>
                  )}
                </select>
                <button
                  onClick={() => runTest(role)}
                  disabled={testingRole !== null}
                  className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
                  title="Live connection test with this role's real call shape"
                >
                  {testingRole === role.key ? <Loader2 className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5" />}
                  Test
                </button>
              </div>
              <p className="text-xs text-muted-foreground mt-1">{role.description}</p>
              {/* Custom fallback (owner 2026-09-15): "add custom fallback" so the
                  admin can override the normal Digby fallbacks with a model of
                  their own when the preferred model fails. */}
              {role.fallbackable && !showFallback && (
                <button
                  type="button"
                  onClick={() => setFallbackOpen(o => ({ ...o, [role.key]: true }))}
                  className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-brand-accent hover:underline"
                  data-testid={`add-fallback-${role.key}`}
                >
                  <Plus className="size-3" /> Add custom fallback
                </button>
              )}
              {showFallback && (
                <div className="mt-2 rounded-lg border border-dashed p-2.5 space-y-1.5" data-testid={`fallback-${role.key}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 text-xs font-medium"><LifeBuoy className="size-3.5 text-brand-accent" /> Custom fallback</span>
                    {fallbackDirty && <Badge className="text-[10px] bg-brand-accent">unsaved</Badge>}
                    <div className="flex-1" />
                    <select
                      value={fallbackValue}
                      onChange={e => setFallbackDraft(d => ({ ...d, [role.key]: e.target.value }))}
                      className="h-8 max-w-[260px] rounded-md border bg-background px-2 text-xs font-mono"
                      aria-label={`${role.persona} custom fallback model`}
                    >
                      <option value="">None — Digby&apos;s built-in fallback</option>
                      {fallbackBuiltIns.length > 0 && (
                        <optgroup label="Built-in models">
                          {fallbackBuiltIns.map(id => <option key={id} value={id}>{id}</option>)}
                        </optgroup>
                      )}
                      {seatOptions.length > 0 && (
                        <optgroup label="Custom endpoints">
                          {seatOptions.map(o => <option key={o.spec} value={o.spec}>{o.name}</option>)}
                        </optgroup>
                      )}
                    </select>
                    <button
                      onClick={() => runTest(role, 'fallback')}
                      disabled={testingRole !== null || !fallbackValue}
                      className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
                      title="Live connection test of the fallback model with this seat's real call shape"
                    >
                      {testingRole === `${role.key}:fallback` ? <Loader2 className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5" />}
                      Test
                    </button>
                    {!role.fallback && (
                      <button
                        type="button"
                        onClick={() => { setFallbackOpen(o => ({ ...o, [role.key]: false })); setFallbackDraft(d => ({ ...d, [role.key]: '' })); }}
                        className="text-xs text-muted-foreground hover:text-foreground"
                        aria-label={`Cancel custom fallback for ${role.persona}`}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Serves when this seat&apos;s model fails (provider error, nothing returned, or it rejects the request). Without one: {role.builtInFallback}
                  </p>
                  {fallbackTest && (
                    <p className={cn('flex items-center gap-1 text-xs', fallbackTest.ok ? 'text-success' : 'text-destructive')}>
                      {fallbackTest.ok ? <Check className="size-3 shrink-0" /> : <X className="size-3 shrink-0" />}
                      {fallbackTest.ok
                        ? `${fallbackTest.target}: ${fallbackTest.detail || 'connected'} (${(fallbackTest.latencyMs / 1000).toFixed(1)}s)`
                        : `${fallbackTest.target}: ${fallbackTest.error || 'connection failed'}`}
                    </p>
                  )}
                  {fallbackTest?.ok && fallbackTest.image && <ProbeImage image={fallbackTest.image} label={`${role.persona} fallback test image`} />}
                  {fallbackTest?.ok && fallbackTest.video && <ProbeVideo video={fallbackTest.video} label={`${role.persona} fallback test clip`} />}
                </div>
              )}
              {role.key === 'coding_default' && role.viewerPick && (
                <p className="text-[11px] text-muted-foreground mt-1">
                  <Badge variant="secondary" className="text-[10px] mr-1">your pick shadows this</Badge>
                  New sessions you start run <code className="font-mono">{role.viewerPick.resolved}</code>, not this default — your personal coding pick (Account → Coding) wins over the workspace default. Change it there to use the workspace default for your own sessions.
                </p>
              )}
              {nonChat && options.length === 0 && (
                <p className="text-[11px] text-muted-foreground mt-1">Add the embedding / rerank / speech-to-text / text-to-speech model to an endpoint under the Endpoints tab to make it assignable here.</p>
              )}
              {needsVision && (
                <p className="text-[11px] text-muted-foreground mt-1">This seat sends images inline — a custom endpoint model must be flagged [vision] (and be a chat model — kind: chat) on its endpoint entry.</p>
              )}
              {imageSeat && (
                <p className="text-[11px] text-muted-foreground mt-1">This seat generates pictures — a custom endpoint model must be flagged [image] on its endpoint entry (an OpenAI-shaped /images/generations route); Test draws a small picture and shows it here.</p>
              )}
              {videoSeat && (
                <p className="text-[11px] text-muted-foreground mt-1">This seat generates video clips — a custom endpoint model must be flagged [video] on its endpoint entry (the OpenAI Videos API: POST /videos returning a pollable job); flag [animate] too if it turns a still into video. Test renders a short clip and plays it here — a render takes 1–5 minutes.</p>
              )}
              {test && (
                <p className={cn('flex items-center gap-1 text-xs mt-2', test.ok ? 'text-success' : 'text-destructive')}>
                  {test.ok ? <Check className="size-3 shrink-0" /> : <X className="size-3 shrink-0" />}
                  {test.ok
                    ? `${test.target}: ${test.detail || 'connected'} (${(test.latencyMs / 1000).toFixed(1)}s)`
                    : `${test.target}: ${test.error || 'connection failed'}`}
                </p>
              )}
              {test?.ok && test.image && <ProbeImage image={test.image} label={`${role.persona} test image`} />}
              {test?.ok && test.video && <ProbeVideo video={test.video} label={`${role.persona} test clip`} />}
            </div>
            ),
          };
        });
        // Plain record, not Map: the lucide `Map` icon import shadows global Map in this file.
        const cardByKey: Record<string, (typeof renderedCards)[number]['el']> = {};
        for (const c of renderedCards) cardByKey[c.key] = c.el;
        const groupedRoleSections = groupModelRoles(roles);
        const deprecatedCards = renderedCards.filter(c => c.deprecated).map(c => c.el);
        return (
          <div className="space-y-5">
            {groupedRoleSections.map(group => (
              <section key={group.id} className="space-y-2" data-testid={`role-group-${group.id}`}>
                <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-1">
                  <div>
                    <h4 className="text-xs font-semibold tracking-tight">{group.title}</h4>
                    <p className="text-[11px] text-muted-foreground">{group.description}</p>
                  </div>
                  <Badge variant="outline" className="text-[10px] font-normal">
                    {group.roles.length} seat{group.roles.length === 1 ? '' : 's'}
                  </Badge>
                </div>
                <div className="space-y-2">
                  {group.roles.map(r => cardByKey[r.key])}
                </div>
              </section>
            ))}

            <section className="space-y-2" data-testid="specialized-modes">
              <div className="border-b pb-1">
                <h4 className="text-xs font-semibold tracking-tight">Specialized modes</h4>
                <p className="text-[11px] text-muted-foreground">Self-hosted ghost mode routing and the frontier reflection council.</p>
              </div>
              {/* Ghost mode (2026-10-22): the admin-designated self-hosted endpoint per-chat ghost mode routes through. */}
              <GhostModePanel />
              {/* F2 (2026-10-06): the reflection council — the one place frontier models run. */}
              <ReflectionCouncilPanel />
            </section>

            <section className="space-y-2" data-testid="roles-maintenance-section">
              <div className="border-b pb-1">
                <h4 className="text-xs font-semibold tracking-tight">Maintenance &amp; legacy</h4>
                <p className="text-[11px] text-muted-foreground">Provider keys, session seat migrations, built-in chains, deprecated seats, and technical notes.</p>
              </div>

              {providerKeys.length > 0 && (
                <div className="rounded-xl border p-3 space-y-2" data-testid="provider-keys-drawer">
                  <button
                    type="button"
                    onClick={() => setProviderKeysOpen(o => !o)}
                    aria-expanded={providerKeysOpen}
                    className="flex w-full flex-wrap items-center gap-1.5 text-left"
                  >
                    {providerKeysOpen ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                    <KeyRound className="size-3.5 text-brand-accent" />
                    <span className="text-xs font-semibold">Provider API keys on this instance</span>
                    {sovereignStrict ? (
                      <Badge variant="outline" className="text-[10px] font-normal ml-1 text-success border-success/40">
                        Sovereign profile · cloud keys disabled
                      </Badge>
                    ) : (
                      <>
                        <Badge variant="outline" className="text-[10px] font-normal ml-1">
                          {providerKeySummary.present}/{providerKeySummary.total} set
                        </Badge>
                        {providerKeySummary.missing > 0 && (
                          <Badge variant="secondary" className="text-[10px] text-warn-ink">
                            {providerKeySummary.missing} missing
                          </Badge>
                        )}
                      </>
                    )}
                  </button>
                  {providerKeysOpen && (
                    <div className="space-y-2 pt-1">
                      <div className="space-y-1">
                        {providerKeys.map(pk => (
                          <div key={pk.envKey} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                            <code className="font-mono text-[11px]">{pk.envKey}</code>
                            {pk.present ? (
                              <span className="inline-flex items-center gap-0.5 text-success"><Check className="size-3" /> set</span>
                            ) : (
                              <span className="inline-flex items-center gap-0.5 text-destructive"><X className="size-3" /> missing</span>
                            )}
                            <span className="text-muted-foreground">{pk.provider} — {pk.serves.join(', ')}</span>
                          </div>
                        ))}
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        These are the cloud providers behind the built-in seat defaults. Add a missing key to the backend <code className="font-mono">.env</code> and restart — or skip the key entirely by assigning your own endpoint models to the seats above. Key values never leave the server; only set/missing is shown.
                      </p>
                    </div>
                  )}
                </div>
              )}

              <div className="rounded-xl border p-3 space-y-2" data-testid="seat-apply-drawer">
                <button
                  type="button"
                  onClick={() => setSeatApplyOpen(o => !o)}
                  aria-expanded={seatApplyOpen}
                  className="flex w-full items-center gap-1.5 text-left"
                >
                  {seatApplyOpen ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                  <SlidersHorizontal className="size-3.5 text-brand-accent" />
                  <span className="text-xs font-semibold">Apply seats to existing sessions</span>
                  <span className="text-[11px] text-muted-foreground ml-1">(dry-run preview &amp; bulk re-stamp)</span>
                </button>
                {seatApplyOpen && (
                  <div className="pt-1">
                    <SeatApplyPanel onApplied={() => { void load(); }} />
                  </div>
                )}
              </div>

              {(builtIns.length > 0 || chains.length > 0) && (
                <div className="rounded-xl border p-3 space-y-2" data-testid="model-map">
                  <button type="button" onClick={() => setMapOpen(o => !o)} className="flex w-full items-center gap-1.5 text-left" aria-expanded={mapOpen}>
                    {mapOpen ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                    <Map className="size-3.5 text-brand-accent" />
                    <span className="text-xs font-semibold">Model map — built-in models &amp; fixed fallback chains</span>
                    <span className="text-[11px] text-muted-foreground ml-1">({builtIns.length} built-in models · {chains.length} chains)</span>
                  </button>
                  {mapOpen && (
                    <div className="space-y-3 pt-1">
                      <p className="text-[11px] text-muted-foreground">
                        Read-only. The seats above decide WHICH model runs; this lists the call parameters the code fixes for each built-in (reasoning, thinking, output caps, context budget) and the orders Digby walks when a model fails — so nothing about which model runs when is hidden in source.
                      </p>
                      <div className="space-y-1">
                        <div className="text-[11px] font-semibold">Built-in models</div>
                        {builtIns.map(m => (
                          <div key={m.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11px]">
                            <code className="font-mono">{m.id}</code>
                            <span className="text-muted-foreground">{m.provider}</span>
                            {m.envKey && (m.present
                              ? <span className="inline-flex items-center gap-0.5 text-success"><Check className="size-3" /> {m.envKey}</span>
                              : <span className="inline-flex items-center gap-0.5 text-destructive"><X className="size-3" /> {m.envKey} missing</span>)}
                            {m.supportsVision && <Badge variant="secondary" className="text-[10px]">vision</Badge>}
                            {m.mustStream && <Badge variant="secondary" className="text-[10px]">must stream</Badge>}
                            <span className="text-muted-foreground">{m.params}{m.contextChars ? `; context budget ~${Math.round(m.contextChars / 4000)}k tokens` : ''}</span>
                            {m.defaultFor.length > 0 && <span className="text-muted-foreground">— default for {m.defaultFor.join(', ')}</span>}
                          </div>
                        ))}
                      </div>
                      <div className="space-y-2">
                        <div className="text-[11px] font-semibold">Fixed chains</div>
                        {chains.map(c => (
                          <div key={c.key} className="text-[11px]">
                            <div className="font-medium">{c.title}{c.seats?.length ? <span className="text-muted-foreground font-normal"> · seats: {c.seats.join(', ')}</span> : null}</div>
                            <ol className="list-decimal pl-5 text-muted-foreground">
                              {c.steps.map((s, i) => <li key={i}>{s}</li>)}
                            </ol>
                            {c.envKeys?.length ? <div className="text-muted-foreground">env: {c.envKeys.map(k => <code key={k} className="font-mono mr-1">{k}</code>)}</div> : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {deprecatedCards.length > 0 && (
                <div className="rounded-xl border border-dashed p-3 space-y-2" data-testid="legacy-deprecated-seats">
                  <button
                    type="button"
                    onClick={() => setLegacySeatsOpen(o => !o)}
                    className="flex w-full items-center gap-1.5 text-left"
                    aria-expanded={showLegacy}
                  >
                    {showLegacy ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                    <span className="text-xs font-semibold">Legacy seats (deprecated)</span>
                    <span className="text-[11px] text-muted-foreground ml-1">
                      ({deprecatedCards.length} seat{deprecatedCards.length === 1 ? '' : 's'} — superseded by the unified Digby lead &amp; Checker models above)
                    </span>
                  </button>
                  {showLegacy && (
                    <div className="space-y-2 pt-1">
                      <p className="text-[11px] text-muted-foreground">
                        <strong>Workspace default</strong> now follows the primary <strong>Digby</strong> seat automatically when unset (eliminating chat-vs-workspace model drift), and fixed Double Checker / Triple Checker seats are superseded by <strong>Checker models</strong> in the panel above. Leave these legacy seats unset unless you need explicit backwards-compatible overrides or fallbacks.
                      </p>
                      {deprecatedCards}
                    </div>
                  )}
                </div>
              )}

              <div className="rounded-xl border p-3 space-y-2" data-testid="model-roles-notes">
                <button
                  type="button"
                  onClick={() => setNotesOpen(o => !o)}
                  aria-expanded={notesOpen}
                  className="flex w-full items-center gap-1.5 text-left"
                >
                  {notesOpen ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                  <BookOpen className="size-3.5 text-brand-accent" />
                  <span className="text-xs font-semibold">Technical notes &amp; fallback rules</span>
                  <span className="text-[11px] text-muted-foreground ml-1">(non-streaming seats, MRL embeddings, vision/image/video flags)</span>
                </button>
                {notesOpen && (
                  <div className="space-y-1.5 pt-1 text-[11px] text-muted-foreground">
                    <p>
                      Agent seats take built-ins or any chat-capable endpoint model (kind: chat — coding is a seat choice, not a model capability; embeddings / rerank / speech / image / video models never appear here); the image seats (Image reader, PDF reader, Computer-use vision) also need the [vision] flag. A seat whose model rejected a request deterministically (tools over its cap, reasoning_effort refused with tools, an unsupported parameter, model not found, context too long) is latched off for 30 minutes and shows an amber &quot;seat unusable&quot; badge naming what runs instead — fix the model entry under Endpoints (max tools / effort / kind, or run Detect capabilities) or re-seat it.
                    </p>
                    <p>
                      The Helper and Utility seats (and their custom fallbacks) are called non-streaming — a default-thinking custom model (Qwen3…) should be flagged &quot;no-think&quot; on its endpoint entry or it spends the whole budget reasoning; the Test button probes that exact shape. The Browser agent, Computer-use vision and image seats are also non-streaming (one bounded call per step) — Kimi is offered only where its per-step latency fits. A custom fallback only takes over when the seat&apos;s own model fails; leave it empty to keep Digby&apos;s built-in behaviour.
                    </p>
                    <p>
                      Embeddings are optional (when unset, uploads and memory run on PostgreSQL full-text search and document outlines). Overrides must yield 1536-dimension vectors: an MRL model that natively returns more works when flagged &quot;MRL&quot; on its endpoint entry (Digby truncates client-side), Save refuses a mismatch, and switching embedding models means re-ingesting existing documents. The reranker expects a Cohere-style /rerank route and falls back to fused keyword+vector order on failure. The speech-to-text (ASR) seat expects an OpenAI-compatible /audio/transcriptions route (voice notes + YouTube audio) and falls back to configured self-hosted STT (or hosted ASR when enabled). The text-to-speech seat expects an OpenAI-compatible /audio/speech route.
                    </p>
                    <p>
                      The Image generator seat takes the built-in image models (DashScope Qwen-Image / Wan / Z-Image, Z.AI GLM-Image / CogView) or an endpoint model flagged [image] (an OpenAI-compatible /images/generations route returning b64_json); when its model fails, the built-in image chain serves next, and its Test draws a small picture and shows it under the row. The Video generator seat takes the built-in video models (DashScope Wan t2v / i2v / t2v-flash, Z.AI CogVideoX-3) or an endpoint model flagged [video] (the OpenAI Videos API — POST /videos returning a pollable job; flag [animate] when it turns a still into video). Every provider is async, so the seat polls the job inside a 10-minute budget; when its model fails the built-in video chain serves next, and its Test renders a short clip and plays it under the row (a render takes 1–5 minutes).
                    </p>
                  </div>
                )}
              </div>
            </section>
          </div>
        );
      })()}
    </div>
  );
}
