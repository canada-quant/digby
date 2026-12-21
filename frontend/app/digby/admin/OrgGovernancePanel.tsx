'use client';

/**
 * OrgGovernancePanel — progressive-disclosure enterprise governance controls
 * for a single workspace: Spend Budgets & Chargeback CSV export, DLP Egress
 * Policy, and API Gateways quick reference.
 *
 * Mounted on demand when an operator opens "Governance" on a workspace row in
 * OrgAdminSection (zero initial fetch overhead on mount).
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Loader2, Download, ShieldAlert, DollarSign, Globe, Plus, Trash2, Copy, Check } from 'lucide-react';
import {
  orgGovernanceApi,
  type DlpBuiltinCategory,
  type DlpCustomRule,
  type DlpMode,
  type OrgChargebackReport,
  type OrgDlpPolicy,
  type OrgSpendBudgetConfig,
  type OrgSpendBudgetResponse,
} from '@/lib/api/org-governance';

type SubTab = 'budgets' | 'dlp' | 'gateways';

const DLP_CATEGORIES: Array<{ id: DlpBuiltinCategory; label: string }> = [
  { id: 'PAYMENT_CARD', label: 'Payment cards' },
  { id: 'US_SSN', label: 'US SSN' },
  { id: 'CA_SIN', label: 'Canadian SIN' },
  { id: 'IBAN', label: 'IBAN' },
  { id: 'EMAIL', label: 'Email addresses' },
  { id: 'PHONE', label: 'Phone numbers' },
];

const DLP_MODES: Array<{ value: DlpMode; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'No organization PII/DLP scanning.' },
  { value: 'audit', label: 'Audit only', hint: 'Log category counts only without modifying content.' },
  { value: 'redact', label: 'Redact PII', hint: 'Replace matched values with [REDACTED:CATEGORY].' },
  { value: 'block', label: 'Block sensitive data', hint: 'Refuse requests and replies containing matched data.' },
];

function defaultMonthRange(): { from: string; to: string } {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return { from: `${y}-${m}-01`, to: `${y}-${m}-${d}` };
}

function parseCapInput(raw: string): number | null | 'invalid' {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) return 'invalid';
  return Math.round(n * 100) / 100;
}

export function OrgGovernancePanel({
  orgId,
  orgName,
  token,
}: {
  orgId: string;
  orgName: string;
  token: string;
}) {
  const [tab, setTab] = useState<SubTab>('budgets');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Spend budgets state
  const [budgetData, setBudgetData] = useState<OrgSpendBudgetResponse | null>(null);
  const [orgDaily, setOrgDaily] = useState('');
  const [orgMonthly, setOrgMonthly] = useState('');
  const [userDaily, setUserDaily] = useState('');
  const [userMonthly, setUserMonthly] = useState('');
  const [thresholds, setThresholds] = useState('50, 80, 90');
  const [webhookUrl, setWebhookUrl] = useState('');

  // Chargeback state
  const initRange = defaultMonthRange();
  const [cbFrom, setCbFrom] = useState(initRange.from);
  const [cbTo, setCbTo] = useState(initRange.to);
  const [cbReport, setCbReport] = useState<OrgChargebackReport | null>(null);
  const [cbBusy, setCbBusy] = useState(false);

  // DLP state
  const [dlpMode, setDlpMode] = useState<DlpMode>('off');
  const [dlpCats, setDlpCats] = useState<DlpBuiltinCategory[]>(['PAYMENT_CARD', 'US_SSN', 'CA_SIN', 'IBAN']);
  const [dlpRules, setDlpRules] = useState<DlpCustomRule[]>([]);
  const [newRuleLabel, setNewRuleLabel] = useState('');
  const [newRulePattern, setNewRulePattern] = useState('');

  // Copy state
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [b, d] = await Promise.all([
        orgGovernanceApi.getSpendBudgets(orgId, token),
        orgGovernanceApi.getDlpPolicy(orgId, token),
      ]);
      setBudgetData(b);
      setOrgDaily(b.config.orgDailyUsd != null ? String(b.config.orgDailyUsd) : '');
      setOrgMonthly(b.config.orgMonthlyUsd != null ? String(b.config.orgMonthlyUsd) : '');
      setUserDaily(b.config.defaultUserDailyUsd != null ? String(b.config.defaultUserDailyUsd) : '');
      setUserMonthly(b.config.defaultUserMonthlyUsd != null ? String(b.config.defaultUserMonthlyUsd) : '');
      setThresholds((b.config.alertThresholdsPct ?? [50, 80, 90]).join(', '));
      setWebhookUrl(b.config.alertWebhookUrl ?? '');

      setDlpMode(d.policy.mode);
      setDlpCats(d.policy.categories ?? []);
      setDlpRules(d.policy.customRules ?? []);
    } catch (e: any) {
      setError(e?.message || 'Could not load workspace governance settings.');
    } finally {
      setLoading(false);
    }
  }, [orgId, token]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const saveBudgets = async () => {
    const od = parseCapInput(orgDaily);
    const om = parseCapInput(orgMonthly);
    const ud = parseCapInput(userDaily);
    const um = parseCapInput(userMonthly);
    if (od === 'invalid' || om === 'invalid' || ud === 'invalid' || um === 'invalid') {
      toast.error('Spend caps must be blank (unlimited) or a positive USD amount.');
      return;
    }
    const parsedThresholds = thresholds
      .split(',')
      .map((s) => Math.round(Number(s.trim())))
      .filter((n) => Number.isFinite(n) && n >= 10 && n <= 100);
    const nextConfig: OrgSpendBudgetConfig = {
      orgDailyUsd: od,
      orgMonthlyUsd: om,
      defaultUserDailyUsd: ud,
      defaultUserMonthlyUsd: um,
      memberCaps: budgetData?.config.memberCaps ?? {},
      teamCaps: budgetData?.config.teamCaps ?? {},
      alertThresholdsPct: parsedThresholds.length ? parsedThresholds : [50, 80, 90],
      alertWebhookUrl: webhookUrl.trim() || null,
    };
    setSaving(true);
    try {
      const saved = await orgGovernanceApi.updateSpendBudgets(orgId, token, nextConfig);
      setBudgetData((prev) => (prev ? { ...prev, config: saved.config } : prev));
      toast.success('Spend budgets saved.');
    } catch (e: any) {
      toast.error(e?.message || 'Could not save spend budgets.');
    } finally {
      setSaving(false);
    }
  };

  const previewChargeback = async () => {
    setCbBusy(true);
    try {
      const report = await orgGovernanceApi.getChargebackJson(orgId, token, cbFrom, cbTo);
      setCbReport(report);
    } catch (e: any) {
      toast.error(e?.message || 'Could not load chargeback report.');
    } finally {
      setCbBusy(false);
    }
  };

  const downloadCsv = async () => {
    setCbBusy(true);
    try {
      const csv = await orgGovernanceApi.downloadChargebackCsv(orgId, token, cbFrom, cbTo);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `digby-chargeback-${cbFrom}-to-${cbTo}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success('Chargeback CSV downloaded.');
    } catch (e: any) {
      toast.error(e?.message || 'Could not download CSV.');
    } finally {
      setCbBusy(false);
    }
  };

  const toggleDlpCategory = (cat: DlpBuiltinCategory) => {
    setDlpCats((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]));
  };

  const addCustomRule = () => {
    if (dlpRules.length >= 16) {
      toast.error('At most 16 custom DLP rules are allowed per organization.');
      return;
    }
    const label = newRuleLabel.trim();
    const pattern = newRulePattern.trim();
    if (!label || !pattern) {
      toast.error('Provide both a rule label and a regex pattern.');
      return;
    }
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `rule_${dlpRules.length + 1}`;
    setDlpRules((prev) => [...prev, { id, label, pattern, flags: 'i' }]);
    setNewRuleLabel('');
    setNewRulePattern('');
  };

  const saveDlp = async () => {
    const policy: OrgDlpPolicy = {
      mode: dlpMode,
      categories: dlpCats,
      customRules: dlpRules,
    };
    setSaving(true);
    try {
      const res = await orgGovernanceApi.updateDlpPolicy(orgId, token, policy);
      setDlpMode(res.policy.mode);
      setDlpCats(res.policy.categories);
      setDlpRules(res.policy.customRules);
      toast.success(`DLP policy set to ${res.policy.mode}.`);
    } catch (e: any) {
      toast.error(e?.message || 'Could not save DLP policy.');
    } finally {
      setSaving(false);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const copyValue = (key: string, val: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(val);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    }
  };

  return (
    <div className="bg-muted/25 border-t px-4 py-3 space-y-3" data-testid={`org-governance-${orgId}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-ink-2">
          Governance — {orgName}
        </div>
        <div className="flex items-center gap-1" role="tablist" aria-label="Workspace governance sections">
          <Button
            type="button"
            size="sm"
            variant={tab === 'budgets' ? 'default' : 'outline'}
            className="h-6 px-2 text-[11px] gap-1"
            role="tab"
            aria-selected={tab === 'budgets'}
            onClick={() => setTab('budgets')}
          >
            <DollarSign className="size-3" />
            Budgets &amp; Chargeback
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tab === 'dlp' ? 'default' : 'outline'}
            className="h-6 px-2 text-[11px] gap-1"
            role="tab"
            aria-selected={tab === 'dlp'}
            onClick={() => setTab('dlp')}
          >
            <ShieldAlert className="size-3" />
            DLP Policy
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tab === 'gateways' ? 'default' : 'outline'}
            className="h-6 px-2 text-[11px] gap-1"
            role="tab"
            aria-selected={tab === 'gateways'}
            onClick={() => setTab('gateways')}
          >
            <Globe className="size-3" />
            API Gateways
          </Button>
        </div>
      </div>

      {loading ? (
        <div className="py-4 flex items-center justify-center">
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <p className="text-xs text-destructive">{error}</p>
      ) : tab === 'budgets' ? (
        <div className="space-y-3">
          {budgetData && (
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
              <span>
                Today: <strong className="text-foreground">${budgetData.utilization.orgDailySpentUsd.toFixed(2)}</strong>
                {budgetData.config.orgDailyUsd != null ? ` / $${budgetData.config.orgDailyUsd}` : ' (no cap)'}
              </span>
              <span>
                This month: <strong className="text-foreground">${budgetData.utilization.orgMonthlySpentUsd.toFixed(2)}</strong>
                {budgetData.config.orgMonthlyUsd != null ? ` / $${budgetData.config.orgMonthlyUsd}` : ' (no cap)'}
              </span>
              <span>Members: {budgetData.utilization.memberCount}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <label className="space-y-1">
              <span className="text-[10px] text-muted-foreground">Workspace daily cap (USD)</span>
              <Input
                value={orgDaily}
                onChange={(e) => setOrgDaily(e.target.value)}
                placeholder="Unlimited"
                aria-label="Workspace daily cap USD"
                className="h-7 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10px] text-muted-foreground">Workspace monthly cap (USD)</span>
              <Input
                value={orgMonthly}
                onChange={(e) => setOrgMonthly(e.target.value)}
                placeholder="Unlimited"
                aria-label="Workspace monthly cap USD"
                className="h-7 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10px] text-muted-foreground">Default member daily cap (USD)</span>
              <Input
                value={userDaily}
                onChange={(e) => setUserDaily(e.target.value)}
                placeholder="Unlimited"
                aria-label="Default member daily cap USD"
                className="h-7 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10px] text-muted-foreground">Default member monthly cap (USD)</span>
              <Input
                value={userMonthly}
                onChange={(e) => setUserMonthly(e.target.value)}
                placeholder="Unlimited"
                aria-label="Default member monthly cap USD"
                className="h-7 text-xs"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[10px] text-muted-foreground">Alert thresholds (% comma-separated)</span>
              <Input
                value={thresholds}
                onChange={(e) => setThresholds(e.target.value)}
                placeholder="50, 80, 90"
                aria-label="Alert thresholds percent"
                className="h-7 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10px] text-muted-foreground">Alert webhook URL (HTTPS, optional)</span>
              <Input
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://hooks.company.example/billing"
                aria-label="Alert webhook URL"
                className="h-7 text-xs"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t">
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                type="date"
                value={cbFrom}
                onChange={(e) => setCbFrom(e.target.value)}
                aria-label="Chargeback start date"
                className="h-7 text-xs w-32"
              />
              <span className="text-[11px] text-muted-foreground">to</span>
              <Input
                type="date"
                value={cbTo}
                onChange={(e) => setCbTo(e.target.value)}
                aria-label="Chargeback end date"
                className="h-7 text-xs w-32"
              />
              <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={cbBusy} onClick={() => void previewChargeback()}>
                Preview report
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs gap-1" disabled={cbBusy} onClick={() => void downloadCsv()}>
                <Download className="size-3" />
                Export CSV
              </Button>
            </div>
            <Button type="button" size="sm" className="h-7 px-3 text-xs" disabled={saving} onClick={() => void saveBudgets()}>
              {saving ? 'Saving…' : 'Save budgets'}
            </Button>
          </div>

          {cbReport && (
            <div className="rounded border bg-background p-2.5 space-y-1.5 text-[11px]">
              <div className="flex items-center justify-between font-medium">
                <span>Chargeback summary ({cbFrom} – {cbTo})</span>
                <span>Total: ${cbReport.totalUsd.toFixed(4)} ({cbReport.totalRuns} runs)</span>
              </div>
              {cbReport.byCostCenter.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {cbReport.byCostCenter.map((cc) => (
                    <Badge key={cc.costCenter} variant="outline" className="text-[10px]">
                      {cc.costCenter}: ${cc.spendUsd.toFixed(4)} ({cc.members})
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      ) : tab === 'dlp' ? (
        <div className="space-y-3">
          <p className="text-[11px] text-muted-foreground">
            Scans workspace prompts, assistant replies, API gateway requests, and external channel replies for sensitive PII.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
            {DLP_MODES.map((m) => (
              <button
                key={m.value}
                type="button"
                onClick={() => setDlpMode(m.value)}
                className={`text-left rounded border p-2 transition-colors ${
                  dlpMode === m.value ? 'border-brand-accent bg-brand-accent/10' : 'border-border bg-background hover:bg-muted/40'
                }`}
              >
                <div className="text-xs font-medium">{m.label}</div>
                <div className="text-[10px] text-muted-foreground mt-0.5">{m.hint}</div>
              </button>
            ))}
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium">Built-in detectors</div>
            <div className="flex flex-wrap gap-1.5">
              {DLP_CATEGORIES.map((c) => {
                const active = dlpCats.includes(c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => toggleDlpCategory(c.id)}
                    className={`rounded-full px-2.5 py-0.5 text-[11px] border transition-colors ${
                      active ? 'bg-foreground text-background border-foreground' : 'bg-background text-muted-foreground border-border'
                    }`}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium">Custom regex rules ({dlpRules.length}/16)</div>
            {dlpRules.map((r, i) => (
              <div key={`${r.id}-${i}`} className="flex items-center justify-between gap-2 text-xs bg-background border rounded px-2 py-1">
                <div className="truncate">
                  <span className="font-medium">{r.label}</span>{' '}
                  <code className="text-[11px] text-muted-foreground">/{r.pattern}/{r.flags || 'i'}</code>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-5 w-5 p-0"
                  aria-label={`Remove rule ${r.label}`}
                  onClick={() => setDlpRules((prev) => prev.filter((_, idx) => idx !== i))}
                >
                  <Trash2 className="size-3" />
                </Button>
              </div>
            ))}
            <div className="flex items-center gap-1.5">
              <Input
                value={newRuleLabel}
                onChange={(e) => setNewRuleLabel(e.target.value)}
                placeholder="Label (e.g. Patient MRN)"
                aria-label="Custom DLP rule label"
                className="h-7 text-xs w-40"
              />
              <Input
                value={newRulePattern}
                onChange={(e) => setNewRulePattern(e.target.value)}
                placeholder="Regex (e.g. MRN-[0-9]{6})"
                aria-label="Custom DLP rule regex"
                className="h-7 text-xs flex-1 font-mono"
              />
              <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs gap-1" disabled={dlpRules.length >= 16} onClick={addCustomRule}>
                <Plus className="size-3" />
                Add
              </Button>
            </div>
          </div>

          <div className="flex justify-end pt-1 border-t">
            <Button type="button" size="sm" className="h-7 px-3 text-xs" disabled={saving} onClick={() => void saveDlp()}>
              {saving ? 'Saving…' : 'Save DLP policy'}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2 text-xs">
          <p className="text-[11px] text-muted-foreground">
            Connect OpenAI SDK clients, IDE extensions, and external A2A agents using scoped API tokens from Settings.
          </p>
          {[
            { key: 'openai', label: 'OpenAI-compatible base URL', value: `${origin}/v1` },
            { key: 'responses', label: 'Responses & Embeddings', value: `${origin}/v1/responses · ${origin}/v1/embeddings` },
            { key: 'a2a-card', label: 'A2A Agent Card', value: `${origin}/.well-known/agent.json` },
            { key: 'a2a-rpc', label: 'A2A JSON-RPC Endpoint', value: `${origin}/a2a` },
          ].map((item) => (
            <div key={item.key} className="flex items-center justify-between gap-2 bg-background border rounded px-2.5 py-1.5">
              <div className="min-w-0">
                <div className="text-[10px] text-muted-foreground">{item.label}</div>
                <code className="text-[11px] truncate block">{item.value}</code>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px] gap-1 shrink-0"
                onClick={() => copyValue(item.key, item.value)}
              >
                {copiedKey === item.key ? <Check className="size-3" /> : <Copy className="size-3" />}
                {copiedKey === item.key ? 'Copied' : 'Copy'}
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
