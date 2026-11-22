'use client';

/**
 * AGT-7 — the LOCAL (stdio) part of the MCP-server dialog: a local template's
 * pinned command line (read-only), its placeholders (e.g. the folder), its
 * settings (env fields; fixed ones shown, not editable) and its secret (an
 * environment variable, write-only). Only an instance admin can add a local
 * server; the note says so. Every string comes from the `connectors` catalog;
 * field labels are the template's own (server data).
 */

import { Lock, Server } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { useT } from '@/lib/i18n/client';
import type { McpServerTemplate } from '@/lib/api/mcp-servers';

export interface LocalValues {
  placeholders: Record<string, string>;
  env: Record<string, string>;
  secret: string;
}

export const EMPTY_LOCAL: LocalValues = { placeholders: {}, env: {}, secret: '' };

/** The template's command line with the placeholders shown as typed (or as {key}). */
export function localCommandLine(t: McpServerTemplate, values: LocalValues): string {
  if (!t.local) return '';
  const args = t.local.args.map((a) => {
    const m = a.match(/^\{([a-z][a-z0-9_]*)\}$/);
    return m ? (values.placeholders[m[1]]?.trim() || a) : a;
  });
  return [t.local.command, ...args].join(' ');
}

/** The first missing required field's label, or null when the form can be sent. */
export function missingLocalField(t: McpServerTemplate, values: LocalValues): string | null {
  for (const p of t.local?.placeholders ?? []) if (!values.placeholders[p.key]?.trim()) return p.label;
  for (const f of t.local?.env ?? []) if (f.required && !f.fixed && !values.env[f.name]?.trim() && !f.default) return f.label;
  return null;
}

/** The create / test body for a local template. */
export function localInput(t: McpServerTemplate, name: string, values: LocalValues) {
  const env: Record<string, string> = {};
  for (const f of t.local?.env ?? []) {
    if (f.fixed) continue;
    const v = values.env[f.name]?.trim();
    if (v) env[f.name] = v;
  }
  return {
    name: name.trim() || t.name,
    url: '',
    transport: 'stdio' as const,
    templateId: t.id,
    placeholders: Object.fromEntries(Object.entries(values.placeholders).map(([k, v]) => [k, v.trim()])),
    ...(Object.keys(env).length ? { env } : {}),
    ...(t.auth.kind === 'env' && values.secret.trim() ? { authValue: values.secret.trim() } : {}),
  };
}

export function LocalServerFields({ template, values, onChange }: { template: McpServerTemplate; values: LocalValues; onChange: (v: LocalValues) => void }) {
  const t = useT('connectors');
  const local = template.local;
  if (!local) return null;
  return (
    <div className="space-y-3" data-local-fields={template.id}>
      <p className="text-[11px] rounded-md px-2.5 py-2 border border-warn/40 bg-warn/6 dark:bg-warn/8 text-warn-ink flex items-start gap-1.5">
        <Server className="size-3.5 mt-px flex-shrink-0" aria-hidden="true" /> {t('localAdminNote')}
      </p>
      <div className="space-y-1">
        <p className="text-[11px] font-medium">{t('localCommand')}</p>
        <code data-local-command className="block rounded-md bg-muted/50 px-2 py-1.5 text-[10px] font-mono break-all">{localCommandLine(template, values)}</code>
        {template.downloadsAtRuntime && <p className="text-[10px] text-muted-foreground">{t('localDownloads')}</p>}
      </div>
      {(local.placeholders ?? []).map((p) => (
        <label key={p.key} className="block space-y-1">
          <span className="text-[11px] font-medium">{p.label}</span>
          <Input className="h-8 text-xs font-mono" data-local-placeholder={p.key} value={values.placeholders[p.key] ?? ''} placeholder={p.hint}
            onChange={(e) => onChange({ ...values, placeholders: { ...values.placeholders, [p.key]: e.target.value } })} />
        </label>
      ))}
      {(local.env ?? []).length > 0 && (
        <fieldset className="space-y-2">
          <legend className="text-[11px] font-medium">{t('localSettings')}</legend>
          {(local.env ?? []).map((f) => (
            <label key={f.name} className="block space-y-1">
              <span className="text-[11px]">{f.label} <code className="text-[10px] text-muted-foreground">{f.name}</code></span>
              <Input className="h-8 text-xs font-mono" data-local-env={f.name} disabled={f.fixed}
                value={f.fixed ? (f.default ?? '') : (values.env[f.name] ?? '')} placeholder={f.default}
                onChange={(e) => onChange({ ...values, env: { ...values.env, [f.name]: e.target.value } })} />
            </label>
          ))}
        </fieldset>
      )}
      {template.auth.kind === 'env' && template.auth.envName && (
        <label className="block space-y-1">
          <span className="text-[11px] font-medium flex items-center gap-1"><Lock className="size-3" aria-hidden="true" /> {t('localSecret')}</span>
          <Input className="h-8 text-xs font-mono" type="password" autoComplete="off" data-local-secret value={values.secret} placeholder={template.auth.tokenLabel}
            onChange={(e) => onChange({ ...values, secret: e.target.value })} />
          <span className="block text-[10px] text-muted-foreground">{t('localSecretNote', { env: template.auth.envName })}</span>
        </label>
      )}
    </div>
  );
}
