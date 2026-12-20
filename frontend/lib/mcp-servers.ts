/**
 * User-added MCP servers (ticket e294f9a4) — pure helpers behind Account →
 * Integrations → MCP servers: the add-form draft (from scratch or from a
 * quick-start template), its validation, the auth header it sends, and the
 * health / probe wording. No React, no network — pinned by mcp-servers.test.ts.
 *
 * The wording helpers take the `connectors` translator as their last argument
 * (McpServersSection passes useT('connectors')); without one they answer in
 * the en-CA source, word for word what they returned before the i18n pass.
 */

import type { McpHealthStatus, McpProbe, McpServer, McpServerInput, McpServerTemplate, McpTransportPref } from './api/mcp-servers';
import { createTranslator, type Translator } from './i18n/translate';

/** The connectors-namespace translator the wording helpers use. */
export type ConnectorsT = Translator<'connectors'>;
/** The en-CA source, for callers outside React (and the pure tests). */
const SOURCE_T: ConnectorsT = createTranslator('connectors');

/** How the user supplies credentials in the form. */
export type McpAuthMode = 'none' | 'bearer' | 'header';

export interface McpServerDraft {
  name: string;
  url: string;
  transport: McpTransportPref;
  authMode: McpAuthMode;
  /** Header name for 'header' mode (bearer always uses Authorization). */
  headerName: string;
  /** The token as the user pasted it (bearer: without the "Bearer " prefix). */
  token: string;
  templateId: string | null;
}

export const EMPTY_DRAFT: McpServerDraft = { name: '', url: '', transport: 'auto', authMode: 'none', headerName: 'Authorization', token: '', templateId: null };

/** A template → a pre-filled draft. OAuth-only vendors pre-fill the URL; the user may still paste a token where the vendor documents one. */
export function draftFromTemplate(t: McpServerTemplate): McpServerDraft {
  const kind = t.auth.kind;
  const authMode: McpAuthMode = kind === 'bearer' || kind === 'optional_bearer'
    ? 'bearer'
    : kind === 'header' ? 'header' : 'none';
  return {
    name: t.id === 'custom' ? '' : t.name,
    url: t.url ?? '',
    transport: t.transport,
    authMode,
    headerName: kind === 'header' ? (t.auth.headerName || 'Authorization') : 'Authorization',
    token: '',
    templateId: t.id,
  };
}

/** Does the template need a token before it can work? (optional_bearer / none / oauth: no) */
export function templateNeedsToken(t: McpServerTemplate): boolean {
  return t.auth.kind === 'bearer';
}

/** The badge a template card shows. */
export function templateAuthLabel(tpl: McpServerTemplate, t: ConnectorsT = SOURCE_T): string {
  if (tpl.urlRequired) return t('mcpAuthUrlRequired');
  switch (tpl.auth.kind) {
    case 'none': return t('mcpAuthNoSignIn');
    case 'optional_bearer': return t('mcpAuthTokenOptional');
    case 'bearer':
    case 'env': return t('mcpAuthToken');
    case 'header': return tpl.auth.tokenLabel?.toLowerCase().includes('optional') ? t('mcpAuthKeyOptional') : t('mcpAuthApiKey');
    case 'oauth': return t('mcpAuthOauth');
  }
}

const HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** Client-side validation (the server re-validates everything). Returns the first problem or null. */
export function validateDraft(d: McpServerDraft, opts: { requireName: boolean; editing?: boolean }, t: ConnectorsT = SOURCE_T): string | null {
  if (opts.requireName && !d.name.trim()) return t('mcpNameRequired');
  if (d.name.trim().length > 60) return t('mcpNameTooLong', { max: 60 });
  const url = d.url.trim();
  if (!opts.editing || url) {
    if (!url) return t('mcpUrlRequired');
    let parsed: URL;
    try { parsed = new URL(url); } catch { return t('mcpUrlInvalid'); }
    if (parsed.protocol !== 'https:') return t('mcpUrlHttps');
    if (parsed.username || parsed.password) return t('mcpUrlCredentials');
  }
  if (d.authMode === 'header' && !HEADER_NAME_RE.test(d.headerName.trim())) return t('mcpHeaderInvalid');
  if (/[\r\n]/.test(d.token)) return t('mcpTokenOneLine');
  return null;
}

/** The header name + value the draft sends ({} for no auth / an empty token). */
export function authFromDraft(d: McpServerDraft): { authHeader: string; authValue: string } | null {
  const token = d.token.trim();
  if (d.authMode === 'none' || !token) return null;
  if (d.authMode === 'bearer') return { authHeader: 'Authorization', authValue: /^(bearer|basic|token)\s+/i.test(token) ? token : `Bearer ${token}` };
  return { authHeader: d.headerName.trim(), authValue: token };
}

/** The create / test-draft request body. */
export function inputFromDraft(d: McpServerDraft): McpServerInput {
  const auth = authFromDraft(d);
  return {
    name: d.name.trim(),
    url: d.url.trim(),
    transport: d.transport,
    ...(auth ? auth : {}),
    templateId: d.templateId,
  };
}

/**
 * The PATCH body for an edit: only what changed. A blank token keeps the
 * stored one; `clearToken` (or switching auth off) sends '' to remove it.
 */
export function patchFromDraft(d: McpServerDraft, server: McpServer, opts: { clearToken: boolean }): McpServerInput {
  const patch: McpServerInput = {};
  if (d.name.trim() && d.name.trim() !== server.name) patch.name = d.name.trim();
  if (d.url.trim()) patch.url = d.url.trim();
  if (d.transport !== server.transport) patch.transport = d.transport;
  const auth = authFromDraft(d);
  if (opts.clearToken || (d.authMode === 'none' && server.hasAuth)) {
    patch.authHeader = '';
    patch.authValue = '';
  } else if (auth) {
    patch.authHeader = auth.authHeader;
    patch.authValue = auth.authValue;
  } else if (d.authMode === 'header' && server.hasAuth && d.headerName.trim() !== server.authHeader) {
    patch.authHeader = d.headerName.trim(); // rename the header, keep the token
  }
  return patch;
}

export interface HealthBadge { label: string; tone: 'ok' | 'warn' | 'bad' | 'muted' }

export function healthBadge(status: McpHealthStatus, enabled = true, t: ConnectorsT = SOURCE_T): HealthBadge {
  if (!enabled) return { label: t('mcpHealthPaused'), tone: 'muted' };
  switch (status) {
    case 'healthy': return { label: t('mcpHealthHealthy'), tone: 'ok' };
    case 'degraded': return { label: t('mcpHealthFlaky'), tone: 'warn' };
    case 'unhealthy': return { label: t('mcpHealthUnhealthy'), tone: 'bad' };
    default: return { label: t('mcpHealthNotChecked'), tone: 'muted' };
  }
}

/** One plain line for a server's state ("12 tools · checked 4 min ago" / the last error). The server's own error text is shown as it came. */
export function healthLine(s: McpServer, now = Date.now(), t: ConnectorsT = SOURCE_T): string {
  const ago = (iso: string | null): string => {
    if (!iso) return t('mcpAgoNever');
    const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
    return m < 1 ? t('mcpAgoJustNow') : m < 60 ? t('mcpAgoMinutes', { count: m }) : m < 48 * 60 ? t('mcpAgoHours', { count: Math.round(m / 60) }) : t('mcpAgoDays', { count: Math.round(m / 1440) });
  };
  const tools = t('mcpToolCount', { count: s.tools.length });
  if (!s.enabled) return t('mcpHealthLinePaused', { tools });
  const checked = t('mcpCheckedAgo', { ago: ago(s.health.lastCheckAt) });
  if (s.health.status === 'unhealthy' || s.health.status === 'degraded') {
    const parts = [tools, s.health.lastError ?? t('mcpConnectionFailed'), checked];
    if (s.health.nextCheckAt) {
      const due = Date.parse(s.health.nextCheckAt) <= now;
      parts.push(due ? t('mcpNextCheckDue') : t('mcpNextCheckIn', { count: Math.max(1, Math.round((Date.parse(s.health.nextCheckAt) - now) / 60_000)) }));
    }
    return parts.join(' · ');
  }
  if (s.health.status === 'unknown') return t('mcpNotReached');
  return [tools, checked, ...(s.health.lastLatencyMs != null ? [t('mcpLatency', { ms: s.health.lastLatencyMs })] : [])].join(' · ');
}

/** The result line under a Test / Add. The server's own error text is shown as it came. */
export function probeSummary(p: McpProbe, t: ConnectorsT = SOURCE_T): string {
  if (p.ok) {
    const who = p.serverName ? `${p.serverName}${p.serverVersion ? ` ${p.serverVersion}` : ''}` : t('mcpTheServer');
    const params = { who, transport: p.transport === 'sse' ? 'SSE' : 'Streamable HTTP', ms: p.latencyMs, count: p.toolCount };
    return p.truncated ? t('mcpProbeOkTruncated', params) : t('mcpProbeOk', params);
  }
  const hint = p.oauth ? t('mcpProbeOauthHint') : p.errorClass === 'timeout' ? t('mcpProbeTimeoutHint') : '';
  return `${p.error ?? t('mcpConnectionFailedSentence')}${hint ? ` ${hint}` : ''}`;
}
