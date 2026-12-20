'use client';

/**
 * AGT-7 — "Add an automation bridge" (docs/AUTOMATION_BRIDGE.md): connect the
 * n8n or Node-RED the operator already runs. The user picks the tool, types
 * its address, the n8n MCP path (or the Node-RED path prefix) and the token;
 * Test probes it without saving; Add saves it (the backend probes at once and
 * lists the flows as tools). The token is write-only. Every string comes from
 * the `connectors` catalog. `BridgeForm` is exported for the tests.
 */

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, ExternalLink, Loader2, Workflow, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import { mcpServersApi, type AutomationProvider, type AutomationProviderId, type McpProbe, type McpServer } from '@/lib/api/mcp-servers';

export interface BridgeDraft {
  provider: AutomationProviderId;
  name: string;
  baseUrl: string;
  path: string;
  token: string;
}

export function emptyBridgeDraft(provider: AutomationProviderId, providers: AutomationProvider[]): BridgeDraft {
  return { provider, name: providers.find((p) => p.id === provider)?.name ?? '', baseUrl: '', path: '', token: '' };
}

/** The create / test body for a draft. Node-RED's path field is its prefix. */
export function bridgeInput(d: BridgeDraft) {
  const path = d.path.trim();
  return {
    name: d.name.trim() || d.provider,
    url: '',
    bridge: { provider: d.provider, baseUrl: d.baseUrl.trim(), ...(d.provider === 'node_red' ? { prefix: path || null } : { path: path || null }) },
    ...(d.token.trim() ? { authHeader: 'Authorization', authValue: d.token.trim() } : {}),
  };
}

const errText = (err: any): string | null => err?.response?.data?.error || err?.response?.data?.message || null;

export function BridgeForm({ providers, draft, onChange, probe }: { providers: AutomationProvider[]; draft: BridgeDraft; onChange: (d: BridgeDraft) => void; probe?: McpProbe | null }) {
  const t = useT('connectors');
  const provider = providers.find((p) => p.id === draft.provider);
  const set = (patch: Partial<BridgeDraft>) => onChange({ ...draft, ...patch });
  const isNodeRed = draft.provider === 'node_red';
  return (
    <div className="space-y-3" data-bridge-form={draft.provider}>
      <div className="space-y-1">
        <p className="text-[11px] font-medium" id="bridge-tool-label">{t('bridgeToolLabel')}</p>
        <div role="radiogroup" aria-labelledby="bridge-tool-label" className="flex flex-wrap gap-1">
          {providers.map((p) => (
            <button key={p.id} type="button" role="radio" aria-checked={draft.provider === p.id} data-bridge-provider={p.id}
              onClick={() => onChange({ ...draft, provider: p.id, name: draft.name && draft.name !== provider?.name ? draft.name : p.name })}
              className={cn('h-7 px-2.5 rounded-md border text-[11px]', draft.provider === p.id ? 'bg-primary text-primary-foreground border-primary' : 'bg-muted/40 hover:bg-muted')}>
              {p.name}
            </button>
          ))}
        </div>
        {provider && <p className="text-[11px] text-muted-foreground">{provider.description}</p>}
      </div>
      {provider && !provider.supported ? (
        <p data-bridge-unsupported className="text-[11px] rounded-md px-2.5 py-2 border border-warn/40 bg-warn/6 text-warn-ink">{t('bridgeUnsupported')}</p>
      ) : (
        <>
          <label className="block space-y-1">
            <span className="text-[11px] font-medium">{t('bridgeName')}</span>
            <Input className="h-8 text-xs" value={draft.name} onChange={(e) => set({ name: e.target.value })} />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-medium">{t('bridgeBaseUrl')}</span>
            <Input className="h-8 text-xs font-mono" data-bridge-base-url value={draft.baseUrl} placeholder={provider?.baseUrlHint} onChange={(e) => set({ baseUrl: e.target.value })} />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-medium">{isNodeRed ? t('bridgeNodeRedPrefix') : t('bridgeN8nPath')}</span>
            <Input className="h-8 text-xs font-mono" data-bridge-path value={draft.path} placeholder={isNodeRed ? '/digby/' : 'digby'} onChange={(e) => set({ path: e.target.value })} />
            <span className="block text-[10px] text-muted-foreground">{isNodeRed ? t('bridgeNodeRedPrefixHint') : t('bridgeN8nPathHint')}</span>
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-medium">{t('bridgeToken')}</span>
            <Input className="h-8 text-xs font-mono" type="password" autoComplete="off" data-bridge-token value={draft.token} onChange={(e) => set({ token: e.target.value })} />
            <span className="block text-[10px] text-muted-foreground">{isNodeRed ? t('bridgeTokenHint_node_red') : t('bridgeTokenHint_n8n')} {t('bridgeEncrypted')}</span>
          </label>
          <p className="text-[10px] text-muted-foreground">{t('bridgeReadOnlyHint')}</p>
          <p className="text-[10px] text-muted-foreground">{t('bridgePrivateHint')}</p>
        </>
      )}
      {probe && (
        <p data-bridge-probe={probe.ok ? 'ok' : 'fail'} className={cn('text-[11px] break-words', probe.ok ? 'text-success-strong' : 'text-destructive')}>
          {probe.ok ? t('bridgeTestOk', { count: probe.toolCount }) : t('bridgeTestFailed', { error: probe.error ?? '' })}
        </p>
      )}
      {probe?.ok && probe.tools.length > 0 && (
        <p className="text-[10px] text-muted-foreground break-words">{probe.tools.slice(0, 12).map((x) => x.name).join(', ')}</p>
      )}
      {provider && (
        <a href={provider.docsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground">
          {t('bridgeDocs')} <ExternalLink className="size-2.5" aria-hidden="true" />
        </a>
      )}
    </div>
  );
}

export default function AutomationBridgeDialog({ open, providers, initialProvider, onClose, onSaved }: {
  open: boolean;
  providers: AutomationProvider[];
  initialProvider?: AutomationProviderId;
  onClose: () => void;
  onSaved: (server: McpServer, probe: McpProbe | null) => void;
}) {
  const t = useT('connectors');
  const first = initialProvider ?? providers.find((p) => p.supported)?.id ?? 'n8n';
  const [draft, setDraft] = useState<BridgeDraft>(() => emptyBridgeDraft(first, providers));
  const [probe, setProbe] = useState<McpProbe | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => { if (open) { setDraft(emptyBridgeDraft(first, providers)); setProbe(null); } }, [open, first, providers]);
  const provider = providers.find((p) => p.id === draft.provider);
  const ready = !!provider?.supported && !!draft.baseUrl.trim();

  const change = (d: BridgeDraft) => { setDraft(d); setProbe(null); };
  const test = async () => {
    if (!draft.baseUrl.trim()) { toast.error(t('bridgeUrlRequired')); return; }
    setTesting(true);
    try {
      const { name: _n, ...body } = bridgeInput(draft);
      setProbe(await mcpServersApi.testDraft(body));
    } catch (err) {
      setProbe({ ok: false, latencyMs: 0, transport: null, serverName: null, serverVersion: null, protocolVersion: null, toolCount: 0, tools: [], truncated: false, error: errText(err) ?? t('bridgeSaveFailed') });
    } finally { setTesting(false); }
  };
  const save = async () => {
    if (!draft.baseUrl.trim()) { toast.error(t('bridgeUrlRequired')); return; }
    setSaving(true);
    try {
      const out = await mcpServersApi.create(bridgeInput(draft));
      onSaved(out.server, out.probe);
      toast.success(out.probe?.ok ? t('bridgeSaved', { name: out.server.name, count: out.probe.toolCount }) : t('bridgeSavedNoProbe', { name: out.server.name }));
    } catch (err) {
      toast.error(errText(err) ?? t('bridgeSaveFailed'));
    } finally { setSaving(false); }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Workflow className="size-4" aria-hidden="true" />{t('bridgeTitle')}</DialogTitle>
          <DialogDescription>{t('bridgeIntro')}</DialogDescription>
        </DialogHeader>
        <BridgeForm providers={providers} draft={draft} onChange={change} probe={probe} />
        <div className="flex flex-col-reverse sm:flex-row gap-2">
          <Button variant="outline" className="sm:flex-1" onClick={onClose}>{t('bridgeCancel')}</Button>
          <Button variant="outline" className="sm:flex-1 gap-1.5" data-bridge-test onClick={() => void test()} disabled={!ready || testing || saving}>
            {testing ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Zap className="size-3.5" aria-hidden="true" />} {t('bridgeTest')}
          </Button>
          <Button className="sm:flex-1 gap-1.5" data-bridge-save onClick={() => void save()} disabled={!ready || saving || testing}>
            {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <CheckCircle2 className="size-3.5" aria-hidden="true" />} {t('bridgeSave')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
