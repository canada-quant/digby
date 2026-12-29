'use client';

/**
 * Account → Integrations → MCP servers (ticket e294f9a4, owner 2026-10-05:
 * "add ability for users to add their own mcp integration … self integrated
 * and healing / testing / port over most common mcp base quick start
 * templates").
 *
 * The user adds any REMOTE MCP server (Streamable HTTP / SSE URL + optional
 * token, both encrypted server-side), from scratch or from a quick-start
 * template; Digby tests it at once (initialize + tools/list), shows its tools,
 * health-checks it in the background (healthy / flaky / unhealthy, automatic
 * recovery) and offers its tools to the user's chats and coding sessions as
 * mcp_<server>_<tool>. Per server: pause, Test, edit the token, switch single
 * tools off, allow changes on scheduled runs (off by default — unattended runs
 * see read-only tools only), remove.
 *
 * AGT-7: the connector catalogue above opens this section's dialogs
 * (CONNECTOR_PICK_EVENT): a remote template pre-fills the form, a LOCAL
 * template shows its pinned command line + fields (LocalServerFields — admins
 * only), a bridge opens the automation-bridge dialog ("Add automation bridge"
 * here too).
 *
 * i18n: every string is in the `connectors` catalog (en-CA and fr-CA); the
 * health / probe wording of lib/mcp-servers.ts takes the same translator.
 * What a server or template sends (its name, description, auth note, error
 * text) is shown as it came. The section has loading / error / empty states,
 * icon buttons carry labels, and the dialog hands focus back to the control
 * that opened it.
 *
 * The section hides itself when the backend answers 404 (USER_MCP_DISABLED=1).
 * Pure helpers live in lib/mcp-servers.ts; the presentational pieces below are
 * exported for the static-markup tests.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertCircle, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, Loader2, Pencil, Plug, Plus, RefreshCw, ShieldAlert, Trash2, Workflow, Zap,
} from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Separator } from '@/components/ui/separator';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';
import { mcpServersApi, type AutomationProvider, type AutomationProviderId, type McpAppUiResource, type McpProbe, type McpPromptDef, type McpResourceDef, type McpServer, type McpServerTemplate, type McpTransportPref } from '@/lib/api/mcp-servers';
import { HtmlCanvasPreview } from '../components/HtmlCanvasPreview';
import { useT } from '@/lib/i18n/client';
import { CONNECTOR_PICK_EVENT, type ConnectorPickDetail } from '@/lib/connectors';
import AutomationBridgeDialog from './AutomationBridgeDialog';
import { EMPTY_LOCAL, LocalServerFields, localInput, missingLocalField, type LocalValues } from './LocalServerFields';
import {
  EMPTY_DRAFT, draftFromTemplate, healthBadge, healthLine, inputFromDraft, patchFromDraft, probeSummary, templateAuthLabel,
  validateDraft, type McpAuthMode, type McpServerDraft,
} from '@/lib/mcp-servers';

const errText = (err: any, fallback: string): string => err?.response?.data?.error || err?.response?.data?.message || fallback;

/** A segmented choice (transport, sign-in): one radio group, the selected option filled. */
const CHOICE = 'h-7 px-2.5 rounded-md border text-[11px]';
const CHOICE_ON = 'bg-primary text-primary-foreground border-primary';
const CHOICE_OFF = 'bg-muted/40 hover:bg-muted';

// ── Presentational pieces (exported for tests) ──────────────────────────────

export function McpHealthBadge({ status, enabled }: { status: McpServer['health']['status']; enabled: boolean }) {
  const tc = useT('connectors');
  const b = healthBadge(status, enabled, tc);
  return (
    <Badge
      data-mcp-health={b.tone}
      variant="outline"
      className={cn('text-[10px] h-5 px-1.5 gap-0.5',
        b.tone === 'ok' && 'bg-success-muted text-success-strong border-ok/40',
        b.tone === 'warn' && 'border-warn/40 text-warn-ink',
        b.tone === 'bad' && 'border-destructive/40 text-destructive',
        b.tone === 'muted' && 'text-muted-foreground')}
    >
      {b.tone === 'ok' ? <CheckCircle2 className="size-2.5" aria-hidden="true" /> : b.tone === 'bad' || b.tone === 'warn' ? <AlertCircle className="size-2.5" aria-hidden="true" /> : null}
      {b.label}
    </Badge>
  );
}

export function McpProbeLine({ probe }: { probe: McpProbe }) {
  const tc = useT('connectors');
  return (
    <p data-mcp-probe={probe.ok ? 'ok' : 'fail'} className={cn('text-[11px] leading-relaxed break-words', probe.ok ? 'text-success-strong' : 'text-destructive')}>
      <span aria-hidden="true">{probe.ok ? '✓ ' : '✕ '}</span>{probeSummary(probe, tc)}
    </p>
  );
}

export function McpTemplateGrid({ templates, onPick }: { templates: McpServerTemplate[]; onPick: (t: McpServerTemplate) => void }) {
  const tc = useT('connectors');
  if (!templates.length) return null;
  return (
    <div data-mcp-templates className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
      {templates.map((tpl) => (
        <button
          key={tpl.id}
          type="button"
          onClick={() => onPick(tpl)}
          title={tpl.description}
          className="flex flex-col items-start gap-0.5 rounded-lg border border-dashed border-muted-foreground/25 px-2.5 py-2 text-left hover:bg-muted/50 transition-colors min-w-0"
        >
          <span className="text-[11px] font-medium truncate w-full">{tpl.name}</span>
          <span className={cn('text-[11px] break-words', tpl.auth.kind === 'oauth' ? 'text-warn-ink' : 'text-ink-3')}>{templateAuthLabel(tpl, tc)}</span>
        </button>
      ))}
    </div>
  );
}

export interface McpServerCardProps {
  server: McpServer;
  probe?: McpProbe | null;
  busy?: boolean;
  expanded?: boolean;
  now?: number;
  onToggleExpanded?: () => void;
  onTest?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onToggleEnabled?: (v: boolean) => void;
  onToggleMachineWrites?: (v: boolean) => void;
  onToggleTool?: (tool: string, enabled: boolean) => void;
}

export function McpServerCard(p: McpServerCardProps) {
  const tc = useT('connectors');
  const toolsId = useId();
  const s = p.server;
  const enabledTools = s.tools.filter((t) => t.enabled).length;
  const toolLabel = (t: McpServer['tools'][number]) => (t.readOnly
    ? (t.readOnlySource === 'name' ? tc('mcpReadOnlyByName') : t.readOnlySource === 'declared' ? tc('readOnlyDeclared') : tc('mcpReadOnly'))
    : t.destructive ? tc('mcpDestructive') : tc('mcpChangesData'));
  const hasCaps = Boolean(s.health.hasResources || s.health.hasPrompts);
  const [capsOpen, setCapsOpen] = useState(false);
  const [capsLoading, setCapsLoading] = useState(false);
  const [resources, setResources] = useState<McpResourceDef[] | null>(null);
  const [prompts, setPrompts] = useState<McpPromptDef[] | null>(null);
  const [previewApp, setPreviewApp] = useState<McpAppUiResource | null>(null);

  const toggleCaps = async () => {
    const next = !capsOpen;
    setCapsOpen(next);
    if (!next || resources !== null || prompts !== null) return;
    setCapsLoading(true);
    try {
      const [resOut, prOut] = await Promise.all([
        s.health.hasResources ? mcpServersApi.listResources(s.id).catch(() => ({ resources: [], truncated: false })) : Promise.resolve({ resources: [], truncated: false }),
        s.health.hasPrompts ? mcpServersApi.listPrompts(s.id).catch(() => ({ prompts: [], truncated: false })) : Promise.resolve({ prompts: [], truncated: false }),
      ]);
      setResources(resOut.resources ?? []);
      setPrompts(prOut.prompts ?? []);
    } finally {
      setCapsLoading(false);
    }
  };

  const openUiResource = async (uri: string) => {
    try {
      const res = await mcpServersApi.readResource(s.id, uri);
      if (res.uiApps?.length) setPreviewApp(res.uiApps[0]);
      else toast.info('Resource loaded (no interactive ui:// app payload).');
    } catch (err) {
      toast.error(errText(err, 'Could not load MCP resource.'));
    }
  };
  return (
    <div data-mcp-server={s.slug} className={cn('min-w-0 rounded-xl border p-3 space-y-2', !s.enabled && 'opacity-70')}>
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs font-semibold truncate">{s.name}</span>
            <McpHealthBadge status={s.health.status} enabled={s.enabled} />
            {s.kind === 'local' && <Badge variant="outline" data-mcp-kind="local" className="text-[10px] h-5 px-1.5">{tc('kindLocal')}</Badge>}
            {s.kind === 'bridge' && <Badge variant="outline" data-mcp-kind="bridge" className="text-[10px] h-5 px-1.5">{tc('kindBridge')}</Badge>}
            {s.hasAuth && <Badge variant="outline" className="text-[10px] h-5 px-1.5">{s.authCredentialRef ? tc('mcpVaultBadge', { envKey: s.authCredentialRef.envKey }) : s.authPreview ? tc('mcpTokenBadge', { preview: s.authPreview }) : tc('mcpTokenBadgeSet')}</Badge>}
            {s.extraHeaders && s.extraHeaders.length > 0 && <Badge variant="outline" className="text-[10px] h-5 px-1.5">{tc('mcpExtraHeadersBadge', { count: s.extraHeaders.length })}</Badge>}
          </div>
          <p className="text-[10px] text-muted-foreground font-mono truncate" title={s.url || s.bridge?.baseUrl || ''}>{s.bridge?.baseUrl || s.url || [s.command, ...(s.args ?? [])].filter(Boolean).join(' ')}</p>
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          <Button variant="ghost" size="sm" className="size-8 p-0 sm:size-7" title={tc('mcpTestConnection')} aria-label={tc('mcpTestAria', { name: s.name })} disabled={p.busy} onClick={p.onTest}>
            {p.busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
          </Button>
          <Button variant="ghost" size="sm" className="size-8 p-0 sm:size-7" title={tc('mcpEdit')} aria-label={tc('mcpEditAria', { name: s.name })} onClick={p.onEdit}>
            <Pencil className="size-3.5" aria-hidden="true" />
          </Button>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="ghost" size="sm" className="size-8 p-0 sm:size-7 text-destructive hover:text-destructive" title={tc('mcpRemove')} aria-label={tc('mcpRemoveAria', { name: s.name })}>
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{tc('mcpRemoveTitle', { name: s.name })}</AlertDialogTitle>
                <AlertDialogDescription>{tc('mcpRemoveBody', { count: s.tools.length, pattern: `mcp_${s.slug}_*` })}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{tc('mcpCancel')}</AlertDialogCancel>
                <AlertDialogAction className={buttonVariants({ variant: 'destructive' })} onClick={p.onDelete}>{tc('mcpRemove')}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>

      <p data-mcp-health-line className={cn('text-[11px] break-words', s.health.status === 'unhealthy' && s.enabled ? 'text-destructive' : 'text-muted-foreground')}>
        {healthLine(s, p.now, tc)}
      </p>
      {s.authUnreadable && (
        <p className="text-[11px] text-destructive flex items-start gap-1"><ShieldAlert className="size-3 mt-0.5 shrink-0" aria-hidden="true" /> {tc('mcpTokenUnreadable')}</p>
      )}
      {p.probe && <McpProbeLine probe={p.probe} />}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-0.5">
        <label className="flex items-center gap-1.5 text-[11px]">
          <Switch checked={s.enabled} onCheckedChange={(v) => p.onToggleEnabled?.(v)} aria-label={tc('mcpOfferAria')} />
          {tc('mcpOffer')}
        </label>
        <label className="flex items-center gap-1.5 text-[11px]" title={tc('mcpMachineWritesHint')}>
          <Switch checked={s.machineWrites} onCheckedChange={(v) => p.onToggleMachineWrites?.(v)} aria-label={tc('mcpMachineWrites')} />
          {tc('mcpMachineWrites')}
        </label>
      </div>

      {s.tools.length > 0 && (
        <div>
          <button
            type="button"
            className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground text-left"
            aria-expanded={!!p.expanded}
            aria-controls={p.expanded ? toolsId : undefined}
            onClick={p.onToggleExpanded}
          >
            {p.expanded ? <ChevronDown className="size-3 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-3 shrink-0" aria-hidden="true" />}
            {tc('mcpToolsOn', { enabled: enabledTools, count: s.tools.length })}{s.health.toolsTruncated ? ` ${tc('mcpListTruncated')}` : ''}
          </button>
          {p.expanded && (
            <ul id={toolsId} data-mcp-tools className="mt-1.5 space-y-1 max-h-64 overflow-y-auto pr-1">
              {s.tools.map((t) => (
                <li key={t.name} className="flex items-start gap-2 rounded-md bg-muted/30 px-2 py-1.5 min-w-0">
                  <Switch className="mt-0.5" checked={t.enabled} onCheckedChange={(v) => p.onToggleTool?.(t.name, v)} aria-label={tc('mcpUseToolAria', { tool: t.name })} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1 flex-wrap">
                      <code className="text-[10px] font-mono break-all">{t.exposedName || t.name}</code>
                      <span className={cn('text-[11px]', t.readOnly ? 'text-ink-3' : t.destructive ? 'text-destructive' : 'text-warn-ink')}>{toolLabel(t)}</span>
                    </div>
                    {t.description && <p className="text-[10px] text-muted-foreground line-clamp-2 break-words">{t.description}</p>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {hasCaps && s.enabled && (
        <div className="pt-0.5" data-mcp-caps>
          <button
            type="button"
            className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
            aria-expanded={capsOpen}
            onClick={() => void toggleCaps()}
          >
            {capsOpen ? <ChevronDown className="size-3 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-3 shrink-0" aria-hidden="true" />}
            {[s.health.hasResources ? tc('mcpResourcesAndApps') : '', s.health.hasPrompts ? tc('mcpPrompts') : ''].filter(Boolean).join(' · ')}
          </button>
          {capsOpen && (
            <div className="mt-1.5 space-y-2 rounded-lg bg-muted/25 p-2 text-[11px]">
              {capsLoading && <p className="text-muted-foreground flex items-center gap-1"><Loader2 className="size-3 animate-spin" /> {tc('mcpLoading')}</p>}
              {!capsLoading && s.health.hasResources && (
                <div className="space-y-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{tc('mcpResourcesCount', { count: resources?.length ?? 0 })}</p>
                  {resources && resources.length > 0 ? (
                    <ul className="space-y-1 max-h-36 overflow-y-auto">
                      {resources.slice(0, 25).map((r) => (
                        <li key={r.uri} className="flex items-center justify-between gap-2 rounded bg-background/70 px-2 py-1">
                          <div className="min-w-0">
                            <p className="font-medium truncate">{r.title || r.name}</p>
                            <p className="text-[10px] font-mono text-muted-foreground truncate">{r.uri}</p>
                          </div>
                          {r.uri.startsWith('ui://') && (
                            <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => void openUiResource(r.uri)}>
                              {tc('mcpPreviewApp')}
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-[10px] text-muted-foreground">{tc('mcpNoResources')}</p>
                  )}
                </div>
              )}
              {!capsLoading && s.health.hasPrompts && (
                <div className="space-y-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{tc('mcpSlashPromptsCount', { count: prompts?.length ?? 0 })}</p>
                  {prompts && prompts.length > 0 ? (
                    <ul className="space-y-1 max-h-36 overflow-y-auto">
                      {prompts.slice(0, 25).map((pr) => (
                        <li key={pr.name} className="rounded bg-background/70 px-2 py-1">
                          <code className="text-[10px] font-mono">/{s.slug}-{pr.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}</code>
                          {pr.description && <p className="text-[10px] text-muted-foreground line-clamp-1">{pr.description}</p>}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-[10px] text-muted-foreground">{tc('mcpNoPrompts')}</p>
                  )}
                </div>
              )}
              {previewApp && (
                <div className="rounded-lg border border-line overflow-hidden">
                  <div className="flex items-center justify-between px-2 py-1 bg-muted/50 text-[10px]">
                    <span className="font-medium truncate">{previewApp.title}</span>
                    <button type="button" className="underline text-muted-foreground hover:text-foreground" onClick={() => setPreviewApp(null)}>{tc('mcpClose')}</button>
                  </div>
                  <div className="h-64 w-full">
                    <HtmlCanvasPreview html={previewApp.html} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── The add / edit dialog ────────────────────────────────────────────────────

function McpServerDialog({
  open, editing, template, initial, onClose, onSaved,
}: {
  open: boolean;
  editing: McpServer | null;
  template: McpServerTemplate | null;
  initial: McpServerDraft;
  onClose: () => void;
  onSaved: (server: McpServer, probe: McpProbe | null) => void;
}) {
  const tc = useT('connectors');
  const ids = useId();
  const [draft, setDraft] = useState<McpServerDraft>(initial);
  // AGT-7: a LOCAL template (stdio) — its placeholders, settings and secret.
  const isLocal = !editing && template?.kind === 'local' && !!template.local;
  const [local, setLocal] = useState<LocalValues>(EMPTY_LOCAL);
  const [clearToken, setClearToken] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probe, setProbe] = useState<McpProbe | null>(null);
  // Focus order: the dialog opens from a button (Add server, a card's Edit, a
  // quick-start template, the catalogue) and hands focus back to it on close —
  // Radix only does that for a DialogTrigger, which this dialog has none of.
  const [opener] = useState<HTMLElement | null>(() => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)));
  useEffect(() => { setDraft(initial); setProbe(null); setClearToken(false); setLocal(EMPTY_LOCAL); }, [initial, open]);
  const set = (patch: Partial<McpServerDraft>) => { setDraft((d) => ({ ...d, ...patch })); setProbe(null); };
  const missingLocal = isLocal ? missingLocalField(template!, local) : null;
  const problem = isLocal ? (missingLocal ? tc('localFieldRequired', { field: missingLocal }) : null) : validateDraft(draft, { requireName: !editing, editing: !!editing }, tc);

  const test = async () => {
    if (problem) { toast.error(problem); return; }
    if (isLocal) {
      setTesting(true);
      try { const { name: _n, ...body } = localInput(template!, draft.name, local); setProbe(await mcpServersApi.testDraft(body)); } catch (err) { toast.error(errText(err, tc('mcpTestFailed'))); } finally { setTesting(false); }
      return;
    }
    if (editing && !draft.url.trim()) { setTesting(true); try { const r = await mcpServersApi.test(editing.id); setProbe(r.probe); } catch (err) { toast.error(errText(err, tc('mcpTestFailed'))); } finally { setTesting(false); } return; }
    setTesting(true);
    try {
      const { url, transport, authHeader, authValue } = inputFromDraft(draft);
      setProbe(await mcpServersApi.testDraft({ url, transport, ...(authHeader ? { authHeader, authValue } : {}) }));
    } catch (err) { toast.error(errText(err, tc('mcpTestFailed'))); } finally { setTesting(false); }
  };

  const save = async () => {
    if (problem) { toast.error(problem); return; }
    setSaving(true);
    try {
      const out = editing
        ? await mcpServersApi.update(editing.id, patchFromDraft(draft, editing, { clearToken }))
        : isLocal ? await mcpServersApi.create(localInput(template!, draft.name, local)) : await mcpServersApi.create(inputFromDraft(draft));
      onSaved(out.server, out.probe);
    } catch (err) { toast.error(errText(err, tc('mcpSaveFailed'))); } finally { setSaving(false); }
  };

  const authModes: Array<{ id: McpAuthMode; label: string }> = [
    { id: 'none', label: tc('mcpAuthModeNone') }, { id: 'bearer', label: tc('mcpAuthModeBearer') }, { id: 'header', label: tc('mcpAuthModeHeader') },
  ];
  const transports: Array<{ id: McpTransportPref; label: string }> = [
    { id: 'auto', label: tc('mcpTransportAuto') }, { id: 'streamable_http', label: tc('mcpTransportStreamable') }, { id: 'sse', label: tc('mcpTransportSse') },
  ];
  const title = editing ? tc('mcpDialogEdit', { name: editing.name }) : template && template.id !== 'custom' ? tc('mcpDialogAddTemplate', { name: template.name }) : tc('mcpDialogAdd');
  const extraTools = probe?.ok ? probe.tools.length - 12 : 0;
  const toolList = probe?.ok ? probe.tools.slice(0, 12).map((t) => t.name).join(', ') : '';

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent
        className="sm:max-w-lg max-h-[90vh] overflow-y-auto"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          const back = opener && opener !== document.body && opener.isConnected ? opener : document.querySelector<HTMLElement>('[data-mcp-add]');
          back?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 min-w-0 pr-8"><Plug className="size-4 shrink-0" aria-hidden="true" /><span className="min-w-0 break-words">{title}</span></DialogTitle>
          <DialogDescription>
            {template?.description ?? tc('mcpDialogIntro')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-1 min-w-0">
          {template?.auth.note && (
            <p className={cn('text-[11px] rounded-md px-2.5 py-2 break-words', template.auth.kind === 'oauth' ? 'border border-warn/40 bg-warn/6 dark:bg-warn/8 text-warn-ink' : 'bg-hover text-ink-2')}>
              {template.auth.note}
            </p>
          )}
          <div className="space-y-1">
            <label htmlFor={`${ids}-name`} className="text-[11px] font-medium">{tc('mcpName')}</label>
            <Input id={`${ids}-name`} className="h-8 text-xs" value={draft.name} placeholder={editing?.name ?? tc('mcpNamePlaceholder')} onChange={(e) => set({ name: e.target.value })} />
          </div>
          {isLocal ? <LocalServerFields template={template!} values={local} onChange={(v) => { setLocal(v); setProbe(null); }} /> : <>
          <div className="space-y-1">
            <label htmlFor={`${ids}-url`} className="text-[11px] font-medium">{tc('mcpUrl')}</label>
            <Input
              id={`${ids}-url`}
              className="h-8 text-xs font-mono"
              value={draft.url}
              placeholder={editing ? tc('mcpUrlUnchanged', { url: editing.url }) : template?.urlHint ?? tc('mcpUrlPlaceholder')}
              aria-describedby={template?.urlHint && !editing ? `${ids}-url-hint` : undefined}
              onChange={(e) => set({ url: e.target.value })}
            />
            {template?.urlHint && !editing && <p id={`${ids}-url-hint`} className="text-[10px] text-muted-foreground break-words">{template.urlHint}</p>}
          </div>
          <div className="space-y-1">
            <p id={`${ids}-transport`} className="text-[11px] font-medium">{tc('mcpTransport')}</p>
            <div role="radiogroup" aria-labelledby={`${ids}-transport`} className="flex flex-wrap gap-1">
              {transports.map((t) => (
                <button key={t.id} type="button" role="radio" aria-checked={draft.transport === t.id} onClick={() => set({ transport: t.id })}
                  className={cn(CHOICE, draft.transport === t.id ? CHOICE_ON : CHOICE_OFF)}>
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <p id={`${ids}-auth`} className="text-[11px] font-medium">{tc('mcpSignIn')}</p>
            <div role="radiogroup" aria-labelledby={`${ids}-auth`} className="flex flex-wrap gap-1">
              {authModes.map((m) => (
                <button key={m.id} type="button" role="radio" aria-checked={draft.authMode === m.id} onClick={() => set({ authMode: m.id })}
                  className={cn(CHOICE, draft.authMode === m.id ? CHOICE_ON : CHOICE_OFF)}>
                  {m.label}
                </button>
              ))}
            </div>
            {draft.authMode === 'header' && (
              <Input className="h-8 text-xs font-mono" value={draft.headerName} placeholder={tc('mcpHeaderPlaceholder')} aria-label={tc('mcpHeaderName')} onChange={(e) => set({ headerName: e.target.value })} />
            )}
            {draft.authMode !== 'none' && (
              <Input
                className="h-8 text-xs font-mono"
                type="password"
                autoComplete="off"
                value={draft.token}
                aria-label={template?.auth.tokenLabel ?? tc('mcpToken')}
                aria-describedby={`${ids}-encrypted`}
                placeholder={editing?.hasAuth ? tc('mcpTokenKeep', { preview: editing.authPreview ?? '••••' }) : template?.auth.tokenLabel ?? tc('mcpToken')}
                onChange={(e) => set({ token: e.target.value })}
              />
            )}
            {template?.auth.tokenHelpUrl && draft.authMode !== 'none' && (
              <a href={template.auth.tokenHelpUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground">
                {tc('mcpWhereToken')} <ExternalLink className="size-2.5" aria-hidden="true" /><span className="sr-only">{tc('mcpOpensNewTab')}</span>
              </a>
            )}
            {editing?.hasAuth && (
              <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <input type="checkbox" className="accent-brand-accent" checked={clearToken} onChange={(e) => setClearToken(e.target.checked)} /> {tc('mcpClearToken')}
              </label>
            )}
            <p id={`${ids}-encrypted`} className="text-[10px] text-muted-foreground">{tc('mcpEncrypted')}</p>
          </div>
          </>}
          {probe && <McpProbeLine probe={probe} />}
          {probe?.ok && probe.tools.length > 0 && (
            <p className="text-[10px] text-muted-foreground break-words">{extraTools > 0 ? tc('mcpProbeToolsMore', { list: toolList, count: extraTools }) : tc('mcpProbeTools', { list: toolList })}</p>
          )}
          {template && (
            <a href={template.docsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground break-words">
              {tc('mcpTemplateDocs', { name: template.name, date: template.verifiedAt })} <ExternalLink className="size-2.5 shrink-0" aria-hidden="true" /><span className="sr-only">{tc('mcpOpensNewTab')}</span>
            </a>
          )}
        </div>

        <div className="flex flex-col-reverse sm:flex-row gap-2">
          <Button variant="outline" className="sm:flex-1" onClick={onClose}>{tc('mcpCancel')}</Button>
          <Button variant="outline" className="sm:flex-1 gap-1.5" onClick={test} disabled={testing || saving}>
            {testing ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Zap className="size-3.5" aria-hidden="true" />} {tc('mcpTestConnection')}
          </Button>
          <Button className="sm:flex-1 gap-1.5" onClick={save} disabled={saving || testing || !!problem}>
            {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <CheckCircle2 className="size-3.5" aria-hidden="true" />} {editing ? tc('mcpSave') : tc('mcpAddServer')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ── The section ──────────────────────────────────────────────────────────────

export default function McpServersSection() {
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const tc = useT('connectors');
  const [templates, setTemplates] = useState<McpServerTemplate[]>([]);
  const [bridges, setBridges] = useState<AutomationProvider[]>([]);
  const [bridgeDialog, setBridgeDialog] = useState<{ provider?: AutomationProviderId } | null>(null);
  const [hidden, setHidden] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [probes, setProbes] = useState<Record<string, McpProbe | null>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [dialog, setDialog] = useState<{ editing: McpServer | null; template: McpServerTemplate | null; draft: McpServerDraft } | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  /** A removed server's card (and the button that had focus) is gone: focus moves to Add server. */
  const focusAddAfterRender = useRef(false);
  useEffect(() => {
    if (!focusAddAfterRender.current) return;
    focusAddAfterRender.current = false;
    addRef.current?.focus();
  });

  const load = useCallback(async () => {
    try {
      const [list, info] = await Promise.all([mcpServersApi.list(), mcpServersApi.templatesInfo().catch(() => ({ templates: [] as McpServerTemplate[], bridges: [] as AutomationProvider[], airgap: false }))]);
      setServers(list);
      setTemplates(info.templates);
      setBridges(info.bridges);
      setLoadFailed(false);
    } catch (err: any) {
      if (err?.response?.status === 404) { setHidden(true); return; }
      setLoadFailed(true);
      setServers((s) => s ?? []);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // AGT-7: the connector catalogue asks this section to open a template's dialog or the bridge dialog.
  useEffect(() => {
    const onPick = (ev: Event) => {
      const detail = (ev as CustomEvent<ConnectorPickDetail>).detail;
      const tpl = templates.find((x) => x.id === detail?.templateId);
      if (!tpl) return;
      if (tpl.kind === 'bridge') { setBridgeDialog({ provider: tpl.bridge?.provider }); return; }
      setDialog({ editing: null, template: tpl, draft: draftFromTemplate(tpl) });
      document.querySelector('[data-mcp-section]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    window.addEventListener(CONNECTOR_PICK_EVENT, onPick);
    return () => window.removeEventListener(CONNECTOR_PICK_EVENT, onPick);
  }, [templates]);

  const replace = (s: McpServer) => setServers((list) => (list ?? []).some((x) => x.id === s.id) ? (list ?? []).map((x) => (x.id === s.id ? s : x)) : [...(list ?? []), s]);

  const patch = async (s: McpServer, body: Parameters<typeof mcpServersApi.update>[1], ok?: string) => {
    setBusy((b) => ({ ...b, [s.id]: true }));
    try {
      const out = await mcpServersApi.update(s.id, body);
      replace(out.server);
      if (out.probe) setProbes((p) => ({ ...p, [s.id]: out.probe }));
      if (ok) toast.success(ok);
    } catch (err) { toast.error(errText(err, tc('mcpUpdateFailed'))); } finally { setBusy((b) => ({ ...b, [s.id]: false })); }
  };

  const test = async (s: McpServer) => {
    setBusy((b) => ({ ...b, [s.id]: true }));
    try {
      const out = await mcpServersApi.test(s.id);
      replace(out.server);
      setProbes((p) => ({ ...p, [s.id]: out.probe }));
    } catch (err) { toast.error(errText(err, tc('mcpTestFailed'))); } finally { setBusy((b) => ({ ...b, [s.id]: false })); }
  };

  const remove = async (s: McpServer) => {
    try {
      await mcpServersApi.remove(s.id);
      focusAddAfterRender.current = true;
      setServers((list) => (list ?? []).filter((x) => x.id !== s.id));
      toast.success(tc('mcpRemovedToast', { name: s.name }));
    } catch (err) { toast.error(errText(err, tc('mcpRemoveFailed'))); }
  };

  if (hidden) return null;
  const list = servers ?? [];
  const pattern = <code className="text-[10px]">{tc('mcpToolPattern')}</code>;

  return (
    <>
    <Separator />
    <div className="space-y-3 min-w-0" data-mcp-section>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Plug className="size-5 text-brand-accent flex-shrink-0" aria-hidden="true" />
          <h3 className="text-sm font-semibold">{tc('mcpTitle')}</h3>
          {list.length > 0 && <Badge variant="outline" className="text-[10px] h-4 px-1.5">{tc('mcpAddedCount', { count: list.length })}</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {bridges.some((b) => b.supported) && (
            <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" data-add-bridge onClick={() => setBridgeDialog({})}>
              <Workflow className="size-3.5" aria-hidden="true" /> {tc('addBridge')}
            </Button>
          )}
          <Button ref={addRef} size="sm" variant="outline" className="h-7 text-xs gap-1.5" data-mcp-add onClick={() => setDialog({ editing: null, template: null, draft: { ...EMPTY_DRAFT } })}>
            <Plus className="size-3.5" aria-hidden="true" /> {tc('mcpAddServer')}
          </Button>
        </div>
      </div>
      <p className="text-[11px] text-muted-foreground leading-relaxed">{tc.rich('mcpIntro', { pattern })}</p>

      {loadFailed && (
        <div data-mcp-load-error role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 flex flex-wrap items-center gap-2 text-[11px] text-destructive">
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" /> {tc('mcpLoadError')}
          <button type="button" className="underline" onClick={() => void load()}>{tc('retry')}</button>
        </div>
      )}
      {servers === null && !loadFailed && (
        <p data-mcp-loading role="status" className="text-[11px] text-muted-foreground flex items-center gap-1"><Loader2 className="size-3 animate-spin" aria-hidden="true" /> {tc('mcpLoading')}</p>
      )}
      {servers !== null && !loadFailed && list.length === 0 && (
        <p data-mcp-empty className="rounded-xl border border-dashed p-3 text-[11px] text-muted-foreground">{tc('mcpEmpty')}</p>
      )}

      {list.length > 0 && (
        <div className="space-y-2">
          {list.map((s) => (
            <McpServerCard
              key={s.id}
              server={s}
              probe={probes[s.id] ?? null}
              busy={!!busy[s.id]}
              expanded={!!expanded[s.id]}
              onToggleExpanded={() => setExpanded((e) => ({ ...e, [s.id]: !e[s.id] }))}
              onTest={() => void test(s)}
              onEdit={() => setDialog({
                editing: s,
                template: templates.find((t) => t.id === s.templateId) ?? null,
                draft: { ...EMPTY_DRAFT, name: s.name, url: '', transport: s.transport, authMode: s.hasAuth ? (s.authHeader.toLowerCase() === 'authorization' ? 'bearer' : 'header') : 'none', headerName: s.authHeader || 'Authorization', templateId: s.templateId },
              })}
              onDelete={() => void remove(s)}
              onToggleEnabled={(v) => void patch(s, { enabled: v }, v ? tc('mcpResumedToast', { name: s.name }) : tc('mcpPausedToast', { name: s.name }))}
              onToggleMachineWrites={(v) => void patch(s, { machineWrites: v })}
              onToggleTool={(tool, on) => void patch(s, { disabledTools: on ? s.tools.filter((t) => !t.enabled && t.name !== tool).map((t) => t.name) : [...s.tools.filter((t) => !t.enabled).map((t) => t.name), tool] })}
            />
          ))}
        </div>
      )}

      {templates.length > 0 && (
        <div className="rounded-xl border p-3 space-y-2">
          <p className="text-[11px] font-medium">{tc('mcpQuickStart')}</p>
          <McpTemplateGrid templates={templates.filter((t) => !t.kind || t.kind === 'remote')} onPick={(t) => setDialog({ editing: null, template: t, draft: draftFromTemplate(t) })} />
          <p className="text-[10px] text-muted-foreground">{tc('mcpQuickStartNote')}</p>
        </div>
      )}

      {bridgeDialog && (
        <AutomationBridgeDialog
          open
          providers={bridges}
          initialProvider={bridgeDialog.provider}
          onClose={() => setBridgeDialog(null)}
          onSaved={(server, probe) => {
            replace(server);
            setProbes((p) => ({ ...p, [server.id]: probe }));
            setExpanded((e) => ({ ...e, [server.id]: true }));
            setBridgeDialog(null);
          }}
        />
      )}

      {dialog && (
        <McpServerDialog
          open
          editing={dialog.editing}
          template={dialog.template}
          initial={dialog.draft}
          onClose={() => setDialog(null)}
          onSaved={(server, probe) => {
            replace(server);
            setProbes((p) => ({ ...p, [server.id]: probe }));
            setExpanded((e) => ({ ...e, [server.id]: true }));
            setDialog(null);
            if (probe && !probe.ok) toast.warning(tc('mcpSavedTestFailedToast', { name: server.name }));
            else if (dialog.editing) toast.success(tc('mcpUpdatedToast', { name: server.name }));
            else toast.success(probe?.ok ? tc('mcpAddedToolsToast', { name: server.name, count: probe.toolCount }) : tc('mcpAddedToast', { name: server.name }));
          }}
        />
      )}
    </div>
    </>
  );
}
