'use client';

/**
 * Account → Integrations → Custom tools (`ctool_<slug>`).
 *
 * Displays, tests, toggles, creates, edits, and removes per-user non-MCP custom
 * tools (HTTP API, isolated Python, and isolated JavaScript). Tools created by
 * Digby autonomously in chat (`manage_custom_tool`) appear here immediately.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertCircle, CheckCircle2, Code2, Globe, Loader2, Pencil, Play, Plus, Trash2, Wrench,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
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
import { useT } from '@/lib/i18n/client';
import {
  customToolsApi,
  type CustomHttpMethod,
  type CustomTool,
  type CustomToolInput,
  type CustomToolKind,
  type CustomToolTestResult,
} from '@/lib/api/custom-tools';

const errText = (err: any, fallback: string): string =>
  err?.response?.data?.error || err?.response?.data?.message || fallback;

interface CustomToolDraft {
  name: string;
  description: string;
  kind: CustomToolKind;
  readOnly: boolean;
  httpMethod: CustomHttpMethod;
  httpBaseUrl: string;
  httpPathTemplate: string;
  httpAuthHeader: string;
  httpAuthValue: string;
  httpBodyTemplate: string;
  httpResponsePath: string;
  code: string;
  inputSchemaJson: string;
  testArgsJson: string;
}

const DEFAULT_JS_CODE = 'function run(args) {\n  return { ok: true, received: args };\n}';
const DEFAULT_PY_CODE = 'def run(args):\n    return {"ok": True, "received": args}\n';
const DEFAULT_SCHEMA_JSON = '{\n  "type": "object",\n  "properties": {}\n}';

const EMPTY_DRAFT: CustomToolDraft = {
  name: '',
  description: '',
  kind: 'http',
  readOnly: true,
  httpMethod: 'GET',
  httpBaseUrl: '',
  httpPathTemplate: '/',
  httpAuthHeader: 'X-API-KEY',
  httpAuthValue: '',
  httpBodyTemplate: '',
  httpResponsePath: '',
  code: DEFAULT_JS_CODE,
  inputSchemaJson: DEFAULT_SCHEMA_JSON,
  testArgsJson: '{}',
};

function draftFromTool(tool: CustomTool): CustomToolDraft {
  return {
    name: tool.name,
    description: tool.description,
    kind: tool.kind,
    readOnly: tool.readOnly,
    httpMethod: tool.http?.method ?? 'GET',
    httpBaseUrl: tool.http?.baseUrl ?? '',
    httpPathTemplate: tool.http?.pathTemplate ?? '/',
    httpAuthHeader: tool.http?.authHeader ?? 'X-API-KEY',
    httpAuthValue: '',
    httpBodyTemplate: tool.http?.bodyTemplate ?? '',
    httpResponsePath: tool.http?.responsePath ?? '',
    code: tool.kind === 'python' ? (tool.python?.code ?? DEFAULT_PY_CODE) : (tool.javascript?.code ?? DEFAULT_JS_CODE),
    inputSchemaJson: JSON.stringify(tool.inputSchema ?? { type: 'object', properties: {} }, null, 2),
    testArgsJson: '{}',
  };
}

export function CustomToolCard({
  tool,
  testResult,
  busy,
  onTest,
  onEdit,
  onDelete,
  onToggleEnabled,
  onToggleMachineWrites,
}: {
  tool: CustomTool;
  testResult?: CustomToolTestResult | null;
  busy?: boolean;
  onTest?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onToggleEnabled?: (v: boolean) => void;
  onToggleMachineWrites?: (v: boolean) => void;
}) {
  const t = useT('connectors');
  const tc = useT('common');
  const kindLabel = tool.kind === 'http'
    ? t('ctoolKindHttp')
    : tool.kind === 'python'
      ? t('ctoolKindPython')
      : t('ctoolKindJs');

  return (
    <div data-custom-tool={tool.slug} className="rounded-lg border bg-card p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            {tool.kind === 'http'
              ? <Globe className="size-3.5 text-muted-foreground flex-shrink-0" aria-hidden="true" />
              : <Code2 className="size-3.5 text-muted-foreground flex-shrink-0" aria-hidden="true" />}
            <span className="text-xs font-semibold truncate">{tool.name}</span>
            <Badge variant="outline" className="text-[10px] h-5 px-1.5">{kindLabel}</Badge>
            <Badge variant="outline" className="text-[10px] h-5 px-1.5">
              {tool.readOnly ? t('mcpReadOnly') : t('mcpChangesData')}
            </Badge>
            {tool.lastTestOk === true && (
              <Badge variant="outline" className="text-[10px] h-5 px-1.5 gap-0.5 bg-success-muted text-success-strong border-ok/40">
                <CheckCircle2 className="size-2.5" aria-hidden="true" />
                {t('ctoolTestPassed')}
              </Badge>
            )}
            {tool.lastTestOk === false && (
              <Badge variant="outline" className="text-[10px] h-5 px-1.5 gap-0.5 border-destructive/40 text-destructive">
                <AlertCircle className="size-2.5" aria-hidden="true" />
                {t('ctoolTestFailedBadge')}
              </Badge>
            )}
            {tool.http?.hasAuth && (
              <Badge variant="outline" className="text-[10px] h-5 px-1.5">
                {tool.http.authCredentialRef
                  ? t('mcpVaultBadge', { envKey: tool.http.authCredentialRef.envKey })
                  : tool.http.authPreview
                    ? t('mcpTokenBadge', { preview: tool.http.authPreview })
                    : t('mcpTokenBadgeSet')}
              </Badge>
            )}
          </div>
          <p className="text-[10px] text-muted-foreground font-mono truncate">{tool.exposedName}</p>
          <p className="text-[11px] text-muted-foreground leading-relaxed">{tool.description}</p>
          {tool.http && (
            <p className="text-[10px] text-muted-foreground font-mono truncate">
              {tool.http.method} {tool.http.baseUrl}{tool.http.pathTemplate}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          <Button variant="ghost" size="sm" className="size-7 p-0" title={t('ctoolTest')} aria-label={t('ctoolTestAria', { name: tool.name })} disabled={busy} onClick={onTest}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
          </Button>
          <Button variant="ghost" size="sm" className="size-7 p-0" title={t('mcpEdit')} aria-label={t('ctoolEditAria', { name: tool.name })} disabled={busy} onClick={onEdit}>
            <Pencil className="size-3.5" aria-hidden="true" />
          </Button>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="ghost" size="sm" className="size-7 p-0 text-muted-foreground hover:text-destructive" title={t('mcpRemove')} aria-label={t('ctoolRemoveAria', { name: tool.name })} disabled={busy}>
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{t('ctoolRemoveTitle', { name: tool.name })}</AlertDialogTitle>
                <AlertDialogDescription>{t('ctoolRemoveBody', { exposedName: tool.exposedName })}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{tc('cancel')}</AlertDialogCancel>
                <AlertDialogAction onClick={onDelete}>{t('mcpRemove')}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>

      {testResult && (
        <p data-ctool-test={testResult.ok ? 'ok' : 'fail'} className={cn('text-[11px] font-mono break-words rounded px-2 py-1 bg-muted/50', testResult.ok ? 'text-success-strong' : 'text-destructive')}>
          {testResult.ok ? t('ctoolTestOkLine', { ms: testResult.latencyMs, output: testResult.output.slice(0, 180) }) : t('ctoolTestFailLine', { error: testResult.error || testResult.output.slice(0, 180) })}
        </p>
      )}

      <div className="flex items-center justify-between gap-3 pt-1 border-t border-border/50 flex-wrap">
        <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer">
          <Switch checked={tool.enabled} disabled={busy} onCheckedChange={onToggleEnabled} aria-label={t('ctoolOfferAria', { name: tool.name })} />
          <span>{t('mcpOffer')}</span>
        </label>
        {!tool.readOnly && (
          <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer">
            <Switch checked={tool.machineWrites} disabled={busy} onCheckedChange={onToggleMachineWrites} aria-label={t('mcpMachineWrites')} />
            <span>{t('mcpMachineWrites')}</span>
          </label>
        )}
      </div>
    </div>
  );
}

export default function CustomToolsSection() {
  const t = useT('connectors');
  const tc = useT('common');
  const [tools, setTools] = useState<CustomTool[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, CustomToolTestResult>>({});
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<CustomTool | null>(null);
  const [draft, setDraft] = useState<CustomToolDraft>(EMPTY_DRAFT);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogTest, setDialogTest] = useState<CustomToolTestResult | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadErr(null);
    try {
      setTools(await customToolsApi.list());
    } catch (err: any) {
      setLoadErr(errText(err, t('ctoolLoadError')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  const openAdd = () => {
    setEditing(null);
    setDraft(EMPTY_DRAFT);
    setDialogTest(null);
    setShowAdvanced(false);
    setDialogOpen(true);
  };

  const openEdit = (tool: CustomTool) => {
    setEditing(tool);
    setDraft(draftFromTool(tool));
    setDialogTest(null);
    setShowAdvanced(false);
    setDialogOpen(true);
  };

  const buildInputFromDraft = (includeTestArgs: boolean): CustomToolInput | null => {
    let inputSchema: Record<string, unknown> = { type: 'object', properties: {} };
    try {
      inputSchema = JSON.parse(draft.inputSchemaJson || '{}');
    } catch {
      toast.error(t('ctoolInvalidJson'));
      return null;
    }
    let testArgs: Record<string, unknown> | undefined;
    if (includeTestArgs) {
      try {
        testArgs = JSON.parse(draft.testArgsJson || '{}');
      } catch {
        toast.error(t('ctoolInvalidJson'));
        return null;
      }
    }
    const base: CustomToolInput = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      kind: draft.kind,
      readOnly: draft.readOnly,
      inputSchema,
      ...(testArgs !== undefined ? { testArgs } : {}),
    };
    if (draft.kind === 'http') {
      base.http = {
        method: draft.httpMethod,
        ...(draft.httpBaseUrl.trim() && (!editing || draft.httpBaseUrl.trim() !== editing.http?.baseUrl) ? { baseUrl: draft.httpBaseUrl.trim() } : !editing ? { baseUrl: draft.httpBaseUrl.trim() } : {}),
        pathTemplate: draft.httpPathTemplate.trim() || '/',
        authHeader: draft.httpAuthHeader.trim() || 'Authorization',
        ...(draft.httpAuthValue.trim() ? { authValue: draft.httpAuthValue.trim() } : {}),
        ...(draft.httpBodyTemplate.trim() ? { bodyTemplate: draft.httpBodyTemplate } : {}),
        ...(draft.httpResponsePath.trim() ? { responsePath: draft.httpResponsePath.trim() } : {}),
      };
    } else if (draft.kind === 'python') {
      base.python = { code: draft.code };
    } else {
      base.javascript = { code: draft.code };
    }
    return base;
  };

  const runDialogTest = async () => {
    const input = buildInputFromDraft(true);
    if (!input) return;
    setDialogBusy(true);
    try {
      const res = editing && !draft.httpAuthValue.trim() && draft.kind === editing.kind && draft.code === (editing.kind === 'python' ? editing.python?.code : editing.javascript?.code)
        ? (await customToolsApi.test(editing.id, input.testArgs)).testResult
        : await customToolsApi.testDraft(input);
      setDialogTest(res);
    } catch (err: any) {
      toast.error(errText(err, t('mcpTestFailed')));
    } finally {
      setDialogBusy(false);
    }
  };

  const saveDialog = async () => {
    const input = buildInputFromDraft(false);
    if (!input) return;
    setDialogBusy(true);
    try {
      if (editing) {
        const res = await customToolsApi.update(editing.id, input);
        setTools((prev) => prev.map((x) => (x.id === editing.id ? res.tool : x)));
        toast.success(t('ctoolUpdatedToast', { name: res.tool.name }));
      } else {
        const res = await customToolsApi.create(input);
        setTools((prev) => [...prev, res.tool]);
        toast.success(t('ctoolCreatedToast', { name: res.tool.name, exposedName: res.tool.exposedName }));
      }
      setDialogOpen(false);
    } catch (err: any) {
      toast.error(errText(err, t('ctoolSaveFailed')));
    } finally {
      setDialogBusy(false);
    }
  };

  const runCardTest = async (tool: CustomTool) => {
    setBusyId(tool.id);
    try {
      const res = await customToolsApi.test(tool.id);
      setTools((prev) => prev.map((x) => (x.id === tool.id ? res.tool : x)));
      setTestResults((prev) => ({ ...prev, [tool.id]: res.testResult }));
    } catch (err: any) {
      toast.error(errText(err, t('mcpTestFailed')));
    } finally {
      setBusyId(null);
    }
  };

  const toggleEnabled = async (tool: CustomTool, enabled: boolean) => {
    setBusyId(tool.id);
    try {
      const res = await customToolsApi.update(tool.id, { enabled });
      setTools((prev) => prev.map((x) => (x.id === tool.id ? res.tool : x)));
      toast.success(enabled ? t('mcpResumedToast', { name: tool.name }) : t('mcpPausedToast', { name: tool.name }));
    } catch (err: any) {
      toast.error(errText(err, t('ctoolSaveFailed')));
    } finally {
      setBusyId(null);
    }
  };

  const toggleMachineWrites = async (tool: CustomTool, machineWrites: boolean) => {
    setBusyId(tool.id);
    try {
      const res = await customToolsApi.update(tool.id, { machineWrites });
      setTools((prev) => prev.map((x) => (x.id === tool.id ? res.tool : x)));
    } catch (err: any) {
      toast.error(errText(err, t('ctoolSaveFailed')));
    } finally {
      setBusyId(null);
    }
  };

  const deleteCard = async (tool: CustomTool) => {
    setBusyId(tool.id);
    try {
      await customToolsApi.remove(tool.id);
      setTools((prev) => prev.filter((x) => x.id !== tool.id));
      toast.success(t('mcpRemovedToast', { name: tool.name }));
    } catch (err: any) {
      toast.error(errText(err, t('mcpRemoveFailed')));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <Separator />
      <section data-custom-tools-section className="space-y-3">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="space-y-0.5 min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <Wrench className="size-4 text-muted-foreground" aria-hidden="true" />
              <h3 className="text-sm font-semibold">{t('ctoolTitle')}</h3>
              {tools.length > 0 && (
                <Badge variant="secondary" className="text-[10px] h-5 px-1.5">
                  {t('mcpAddedCount', { count: tools.length })}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {t('ctoolIntro', { pattern: t('ctoolPattern') })}
            </p>
          </div>
          <Button size="sm" variant="outline" className="h-7 text-xs gap-1" onClick={openAdd}>
            <Plus className="size-3.5" aria-hidden="true" />
            {t('ctoolAdd')}
          </Button>
        </div>

        {loading && <p className="text-xs text-muted-foreground">{t('ctoolLoading')}</p>}
        {loadErr && <p className="text-xs text-destructive">{loadErr}</p>}
        {!loading && !loadErr && tools.length === 0 && (
          <p className="text-xs text-muted-foreground rounded-lg border border-dashed px-3 py-3">{t('ctoolEmpty')}</p>
        )}

        {tools.length > 0 && (
          <div className="space-y-2">
            {tools.map((tool) => (
              <CustomToolCard
                key={tool.id}
                tool={tool}
                testResult={testResults[tool.id]}
                busy={busyId === tool.id}
                onTest={() => void runCardTest(tool)}
                onEdit={() => openEdit(tool)}
                onDelete={() => void deleteCard(tool)}
                onToggleEnabled={(v) => void toggleEnabled(tool, v)}
                onToggleMachineWrites={(v) => void toggleMachineWrites(tool, v)}
              />
            ))}
          </div>
        )}
      </section>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? t('ctoolDialogEdit', { name: editing.name }) : t('ctoolDialogAdd')}</DialogTitle>
            <DialogDescription>{t('ctoolDialogIntro')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 pt-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-[11px] font-medium">{t('mcpName')}</label>
                <Input className="h-8 text-xs" value={draft.name} placeholder={t('ctoolNamePlaceholder')} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium">{t('ctoolKindLabel')}</label>
                <select
                  className="h-8 w-full rounded-md border bg-background px-2 text-xs"
                  value={draft.kind}
                  disabled={!!editing}
                  onChange={(e) => {
                    const k = e.target.value as CustomToolKind;
                    setDraft((d) => ({
                      ...d,
                      kind: k,
                      code: k === 'python' ? DEFAULT_PY_CODE : k === 'javascript' ? DEFAULT_JS_CODE : d.code,
                    }));
                  }}
                >
                  <option value="http">{t('ctoolKindHttp')}</option>
                  <option value="javascript">{t('ctoolKindJs')}</option>
                  <option value="python">{t('ctoolKindPython')}</option>
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium">{t('ctoolDescription')}</label>
              <Input className="h-8 text-xs" value={draft.description} placeholder={t('ctoolDescriptionPlaceholder')} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} />
            </div>

            {draft.kind === 'http' ? (
              <div className="space-y-2 rounded-lg border p-2.5">
                <div className="grid grid-cols-3 gap-2">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium">{t('ctoolMethod')}</label>
                    <select className="h-8 w-full rounded-md border bg-background px-2 text-xs" value={draft.httpMethod} onChange={(e) => setDraft((d) => ({ ...d, httpMethod: e.target.value as CustomHttpMethod }))}>
                      {(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as CustomHttpMethod[]).map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </div>
                  <div className="col-span-2 space-y-1">
                    <label className="text-[11px] font-medium">{t('ctoolBaseUrl')}</label>
                    <Input className="h-8 text-xs font-mono" value={draft.httpBaseUrl} placeholder={t('ctoolBaseUrlPlaceholder')} onChange={(e) => setDraft((d) => ({ ...d, httpBaseUrl: e.target.value }))} />
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium">{t('ctoolPathTemplate')}</label>
                  <Input className="h-8 text-xs font-mono" value={draft.httpPathTemplate} placeholder={t('ctoolPathPlaceholder')} onChange={(e) => setDraft((d) => ({ ...d, httpPathTemplate: e.target.value }))} />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium">{t('mcpHeaderName')}</label>
                    <Input className="h-8 text-xs font-mono" value={draft.httpAuthHeader} placeholder={t('mcpHeaderPlaceholder')} onChange={(e) => setDraft((d) => ({ ...d, httpAuthHeader: e.target.value }))} />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium">{t('mcpToken')}</label>
                    <Input className="h-8 text-xs font-mono" type="password" autoComplete="off" value={draft.httpAuthValue} placeholder={editing?.http?.hasAuth ? t('mcpTokenKeep', { preview: editing.http.authPreview ?? '••••' }) : t('mcpToken')} onChange={(e) => setDraft((d) => ({ ...d, httpAuthValue: e.target.value }))} />
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-1">
                <label className="text-[11px] font-medium">{t('ctoolCode')}</label>
                <textarea
                  className="w-full min-h-[140px] rounded-md border bg-background p-2 text-xs font-mono"
                  value={draft.code}
                  onChange={(e) => setDraft((d) => ({ ...d, code: e.target.value }))}
                />
              </div>
            )}

            <button
              type="button"
              className="text-[11px] text-muted-foreground hover:text-foreground underline"
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? t('ctoolHideAdvanced') : t('ctoolShowAdvanced')}
            </button>

            {showAdvanced && (
              <div className="space-y-2 rounded-lg border p-2.5">
                <label className="flex items-center gap-2 text-[11px] cursor-pointer">
                  <Switch checked={draft.readOnly} onCheckedChange={(v) => setDraft((d) => ({ ...d, readOnly: v }))} />
                  <span>{t('ctoolReadOnlyToggle')}</span>
                </label>
                {draft.kind === 'http' && (
                  <>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium">{t('ctoolBodyTemplate')}</label>
                      <textarea className="w-full min-h-[60px] rounded-md border bg-background p-2 text-xs font-mono" value={draft.httpBodyTemplate} onChange={(e) => setDraft((d) => ({ ...d, httpBodyTemplate: e.target.value }))} />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium">{t('ctoolResponsePath')}</label>
                      <Input className="h-8 text-xs font-mono" value={draft.httpResponsePath} placeholder={t('ctoolResponsePathPlaceholder')} onChange={(e) => setDraft((d) => ({ ...d, httpResponsePath: e.target.value }))} />
                    </div>
                  </>
                )}
                <div className="space-y-1">
                  <label className="text-[11px] font-medium">{t('ctoolInputSchema')}</label>
                  <textarea className="w-full min-h-[80px] rounded-md border bg-background p-2 text-xs font-mono" value={draft.inputSchemaJson} onChange={(e) => setDraft((d) => ({ ...d, inputSchemaJson: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium">{t('ctoolTestArgs')}</label>
                  <Input className="h-8 text-xs font-mono" value={draft.testArgsJson} onChange={(e) => setDraft((d) => ({ ...d, testArgsJson: e.target.value }))} />
                </div>
              </div>
            )}

            {dialogTest && (
              <p data-ctool-dialog-test={dialogTest.ok ? 'ok' : 'fail'} className={cn('text-[11px] font-mono break-words rounded px-2 py-1.5 bg-muted/50', dialogTest.ok ? 'text-success-strong' : 'text-destructive')}>
                {dialogTest.ok ? t('ctoolTestOkLine', { ms: dialogTest.latencyMs, output: dialogTest.output.slice(0, 240) }) : t('ctoolTestFailLine', { error: dialogTest.error || dialogTest.output.slice(0, 240) })}
              </p>
            )}

            <div className="flex items-center justify-between gap-2 pt-2">
              <Button type="button" variant="outline" size="sm" className="h-8 text-xs" disabled={dialogBusy} onClick={() => void runDialogTest()}>
                {dialogBusy ? <Loader2 className="size-3.5 animate-spin mr-1" aria-hidden="true" /> : null}
                {t('ctoolTest')}
              </Button>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" className="h-8 text-xs" onClick={() => setDialogOpen(false)}>{tc('cancel')}</Button>
                <Button type="button" size="sm" className="h-8 text-xs" disabled={dialogBusy || !draft.name.trim() || !draft.description.trim()} onClick={() => void saveDialog()}>
                  {t('mcpSave')}
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
