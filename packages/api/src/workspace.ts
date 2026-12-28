/**
 * Chat Workspace Panel API — per-chat Files, Canvases, Worktree browser,
 * Coding Session Overview/Plan/Todos, and Cloud Browser session.
 * Mirrors frontend/lib/api/digby.ts, coding.ts, and browser-agent.ts.
 */

import type { DigbyApiClient, ApiEnvelope } from './client';

export interface ChatFileMeta {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  uploadId: string | null;
}

export interface GeneratedFileMeta {
  id: string;
  filename: string;
  title?: string | null;
  format: string;
  mimeType?: string;
  sizeBytes: number;
  createdAt: string;
  chatId?: string | null;
}

export interface CanvasDocumentSummary {
  id: string;
  title: string;
  type: string;
  language?: string | null;
  version: number;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorktreeTreeEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
  mtime?: number;
  status?: 'M' | 'A' | 'D' | '?';
  isSecret?: true;
}

export interface WorktreeTreeResponse {
  path: string;
  entries: WorktreeTreeEntry[];
  truncated?: boolean;
}

export interface WorktreeFileResponse {
  path: string;
  content: string;
  truncated: boolean;
  live?: boolean;
}

export type CodingPermissionMode = 'auto' | 'plan' | 'ask';

export interface CodingPlanTodo {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface CodingPlan {
  goal?: string | null;
  acceptanceCriteria?: string[];
  todos?: CodingPlanTodo[];
}

export interface CodingSessionOverview {
  id: string;
  title?: string;
  status?: string;
  branch?: string | null;
  model?: string | null;
  permissionMode?: CodingPermissionMode;
  project?: {
    id: string;
    name: string;
    repoUrl?: string | null;
    defaultBranch?: string | null;
  } | null;
}

export interface BrowserTabInfo {
  index: number;
  url: string;
  title: string;
  active: boolean;
}

export interface CloudBrowserFrame {
  screenshotBase64: string;
  mime: string;
  url?: string;
  tabs?: BrowserTabInfo[];
  proxyUsed?: boolean;
}

export interface CloudBrowserStatus {
  enabled: boolean;
  available: boolean;
  profileScope: 'user';
  url: string | null;
  tabs: BrowserTabInfo[];
  proxyUsed?: boolean;
}

export interface CloudBrowserPageResult {
  ok: boolean;
  url?: string | null;
  tabs?: BrowserTabInfo[];
  frame?: CloudBrowserFrame | null;
  proxyUsed?: boolean;
}

export type CloudBrowserNavAction =
  | { action: 'goto'; url: string }
  | { action: 'back' | 'forward' | 'reload' }
  | { action: 'switch_tab' | 'close_tab'; tabIndex: number }
  | { action: 'viewport'; width: number; height: number };

export type CloudBrowserInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'wheel'; x?: number; y?: number; dx: number; dy: number }
  | { type: 'key'; key: string }
  | { type: 'text'; text: string };

export interface DesktopSidebarClientEntry {
  clientId: string;
  version: string;
  platform: string;
  deviceName?: string;
  connectedAt: number;
}

export interface DesktopSidebarStatus {
  connected: boolean;
  presence: { version: string; platform: string; deviceName?: string; connectedAt: number } | null;
  clients?: DesktopSidebarClientEntry[];
  preference?: { mode: 'auto' | 'cloud' | 'client'; clientId?: string };
  activeClient?: {
    surface: 'mac_app' | 'ios' | 'ipados' | 'android' | 'web';
    browserClientId?: string;
    deviceName?: string;
  } | null;
}

export interface FleetHiddenIds {
  chatIds: string[];
  projectIds: string[];
}

export interface SessionIsolationState {
  network: 'on' | 'off';
  sandboxRuntime: string | null;
  sandboxRuntimes?: Array<{ id: string; label: string; available?: boolean }>;
}

export type AutonomyToolId =
  | 'send_chat_message'
  | 'start_coding_session'
  | 'schedule_message'
  | 'cancel_schedule'
  | 'update_schedule'
  | 'dispatch_platform_task'
  | 'send_to_instance'
  | 'create_chat_webhook';

export interface ChatAutonomyGrant {
  chatId: string;
  allowedTools: string[];
  scheduleCap: number;
  source?: 'manual' | 'agent_mode_auto';
}

export type ReachProvider = 'slack' | 'teams' | 'meetings' | 'email' | 'imessage';
export type InboxWatchSource = 'mail' | 'calendar' | 'documents';

export interface ChatCapabilityReachEntry {
  available: boolean;
  enabled: boolean;
  unavailableReason?: string;
  details: {
    channels?: Array<{ id: string; name: string; mode: 'mentions' | 'watch' }>;
    autoJoin?: boolean;
    scope?: 'account';
    manageHref?: string;
    howToSetUp?: string;
    setupHref?: string;
  };
}

export interface ChatCapabilities {
  chatId: string;
  eligible: boolean;
  reasonIfNot?: string;
  template: {
    available: boolean;
    startedFrom: { id: string; name: string; emoji: string | null } | null;
    saved: { id: string; name: string; emoji: string | null; visibility: 'private' | 'shared' | 'org' } | null;
    limit: number;
  };
  reach: Record<ReachProvider, ChatCapabilityReachEntry>;
  inboxWatch: {
    available: boolean;
    enabled: boolean;
    unavailableReason?: string;
    sources: Record<InboxWatchSource, { on: boolean; providers: string[] }>;
    connected: boolean;
    openItems: number;
  };
  team: {
    available: boolean;
    published: boolean;
    unavailableReason?: string;
    orgId?: string;
    organization?: { id: string; name: string } | null;
    targets: Array<{ id: string; name: string }>;
    everyone: boolean;
  };
  background: {
    status: 'active' | 'paused' | 'stopped';
    schedules: Array<{ id: string; prompt: string; kind: 'once' | 'recurring'; enabled: boolean; nextRunAt: string | null }>;
  };
  identity?: { name: string };
}

export interface CapabilityChangePayload {
  kind:
    | 'template.save'
    | 'template.share'
    | 'reach.connect'
    | 'reach.disconnect'
    | 'inbox_watch.enable'
    | 'inbox_watch.disable'
    | 'team.publish'
    | 'team.unpublish'
    | 'background.pause'
    | 'background.resume'
    | 'identity.rename'
    | 'meeting.join';
  name?: string;
  description?: string;
  starters?: string[];
  email?: string;
  gallery?: boolean;
  organizationId?: string;
  provider?: ReachProvider;
  workspaceId?: string;
  channelId?: string;
  channelName?: string | null;
  mode?: 'mentions' | 'watch';
  bindingId?: string;
  everyone?: boolean;
  url?: string;
}

function unwrap<T>(raw: T | ApiEnvelope<T>): T {
  if (raw && typeof raw === 'object' && 'data' in raw && 'success' in raw) {
    return (raw as ApiEnvelope<T>).data;
  }
  return raw as T;
}

export function fetchWorkspace(client: DigbyApiClient) {
  return {
    // ── Files (uploads + generated + canvases) ──────────────────────────────
    listChatUploads: async (chatId: string): Promise<ChatFileMeta[]> => {
      const raw = await client.request<ApiEnvelope<{ files?: ChatFileMeta[] }>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/files`
      );
      const data = unwrap(raw);
      return Array.isArray(data?.files) ? data.files : [];
    },

    deleteChatUpload: async (fileId: string): Promise<void> => {
      await client.request<unknown>(`/api/digby/files/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
      });
    },

    previewUploadText: async (fileId: string): Promise<{ text: string; truncated: boolean }> => {
      const raw = await client.request<ApiEnvelope<{ text?: string; truncated?: boolean }>>(
        `/api/digby/files/${encodeURIComponent(fileId)}/preview-text`
      );
      const data = unwrap(raw);
      return { text: data?.text ?? '', truncated: !!data?.truncated };
    },

    listGeneratedFiles: async (chatId: string): Promise<GeneratedFileMeta[]> => {
      const raw = await client.request<GeneratedFileMeta[] | ApiEnvelope<GeneratedFileMeta[]>>(
        `/api/digby/generated-files?chatId=${encodeURIComponent(chatId)}`
      );
      const data = unwrap(raw);
      return Array.isArray(data) ? data : [];
    },

    deleteGeneratedFile: async (fileId: string): Promise<void> => {
      await client.request<unknown>(`/api/digby/generated-files/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
      });
    },

    listCanvases: async (chatId: string): Promise<CanvasDocumentSummary[]> => {
      const raw = await client.request<ApiEnvelope<CanvasDocumentSummary[]>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/canvases`
      );
      const data = unwrap(raw);
      return Array.isArray(data) ? data : [];
    },

    deleteCanvas: async (canvasId: string): Promise<void> => {
      await client.request<unknown>(`/api/digby/canvases/${encodeURIComponent(canvasId)}`, {
        method: 'DELETE',
      });
    },

    // ── Worktree (lazy directory tree + read-only file viewer) ──────────────
    getWorktreeTree: async (chatId: string, path = '', showIgnored = false): Promise<WorktreeTreeResponse> => {
      const qs = `path=${encodeURIComponent(path)}&showIgnored=${showIgnored ? '1' : '0'}`;
      const raw = await client.request<WorktreeTreeResponse>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/worktree/tree?${qs}`
      );
      return {
        path: raw?.path ?? path,
        entries: Array.isArray(raw?.entries) ? raw.entries : [],
        truncated: !!raw?.truncated,
      };
    },

    getWorktreeFile: async (chatId: string, path: string): Promise<WorktreeFileResponse> => {
      const raw = await client.request<WorktreeFileResponse>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/worktree/file?path=${encodeURIComponent(path)}`
      );
      return {
        path: raw?.path ?? path,
        content: typeof raw?.content === 'string' ? raw.content : '',
        truncated: !!raw?.truncated,
        live: raw?.live,
      };
    },

    // ── Coding session overview & plan ──────────────────────────────────────
    getCodingSession: async (chatId: string): Promise<CodingSessionOverview> => {
      const raw = await client.request<ApiEnvelope<CodingSessionOverview>>(
        `/api/digby/coding/sessions/${encodeURIComponent(chatId)}?messageLimit=1`
      );
      return unwrap(raw);
    },

    updateCodingSession: async (chatId: string, patch: { permissionMode?: CodingPermissionMode }): Promise<void> => {
      await client.request<unknown>(`/api/digby/coding/sessions/${encodeURIComponent(chatId)}`, {
        method: 'PUT',
        body: patch,
      });
    },

    pushCodingBranch: async (chatId: string): Promise<void> => {
      await client.request<unknown>(`/api/digby/coding/sessions/${encodeURIComponent(chatId)}/push`, {
        method: 'POST',
      });
    },

    getCodingPlan: async (chatId: string): Promise<CodingPlan | null> => {
      const raw = await client.request<ApiEnvelope<CodingPlan | null>>(
        `/api/digby/coding/sessions/${encodeURIComponent(chatId)}/plan`
      );
      return unwrap(raw) ?? null;
    },

    addPlanTodo: async (chatId: string, text: string): Promise<void> => {
      await client.request<unknown>(`/api/digby/coding/sessions/${encodeURIComponent(chatId)}/plan/todos`, {
        method: 'POST',
        body: { text },
      });
    },

    updatePlanTodo: async (chatId: string, stepId: string, status: CodingPlanTodo['status']): Promise<void> => {
      await client.request<unknown>(
        `/api/digby/coding/sessions/${encodeURIComponent(chatId)}/plan/todos/${encodeURIComponent(stepId)}`,
        {
          method: 'PATCH',
          body: { status },
        }
      );
    },

    deletePlanTodo: async (chatId: string, stepId: string): Promise<void> => {
      await client.request<unknown>(
        `/api/digby/coding/sessions/${encodeURIComponent(chatId)}/plan/todos/${encodeURIComponent(stepId)}`,
        {
          method: 'DELETE',
        }
      );
    },

    // ── Interactive Cloud Browser session ───────────────────────────────────
    getBrowserStatus: async (): Promise<CloudBrowserStatus> => {
      const raw = await client.request<ApiEnvelope<CloudBrowserStatus>>(
        '/api/digby/browser-agent/session/status'
      );
      const data = unwrap(raw);
      return {
        enabled: !!data?.enabled,
        available: !!data?.available,
        profileScope: 'user',
        url: data?.url ?? null,
        tabs: Array.isArray(data?.tabs) ? data.tabs : [],
        proxyUsed: data?.proxyUsed,
      };
    },

    openBrowser: async (
      url?: string,
      opts?: { viewport?: { width: number; height: number } }
    ): Promise<CloudBrowserPageResult> => {
      const body: Record<string, unknown> = {};
      if (url) body.url = url;
      if (opts?.viewport) body.viewport = opts.viewport;
      const raw = await client.request<ApiEnvelope<CloudBrowserPageResult>>(
        '/api/digby/browser-agent/session/open',
        { method: 'POST', body }
      );
      return unwrap(raw);
    },

    navigateBrowser: async (nav: CloudBrowserNavAction): Promise<CloudBrowserPageResult> => {
      const raw = await client.request<ApiEnvelope<CloudBrowserPageResult>>(
        '/api/digby/browser-agent/session/navigate',
        { method: 'POST', body: nav }
      );
      return unwrap(raw);
    },

    getBrowserFrame: async (): Promise<CloudBrowserFrame | null> => {
      const raw = await client.request<ApiEnvelope<{ frame?: CloudBrowserFrame | null }>>(
        '/api/digby/browser-agent/session/frame'
      );
      const data = unwrap(raw);
      return data?.frame ?? null;
    },

    sendBrowserInput: async (input: CloudBrowserInput): Promise<CloudBrowserPageResult> => {
      const raw = await client.request<ApiEnvelope<CloudBrowserPageResult>>(
        '/api/digby/browser-agent/session/input',
        { method: 'POST', body: input }
      );
      return unwrap(raw);
    },

    getDesktopSidebarStatus: async (): Promise<DesktopSidebarStatus> => {
      const raw = await client.request<ApiEnvelope<DesktopSidebarStatus>>(
        '/api/digby/browser-agent/desktop-sidebar/status'
      );
      const data = unwrap(raw);
      return {
        connected: !!data?.connected,
        presence: data?.presence ?? null,
        clients: Array.isArray(data?.clients) ? data.clients : undefined,
      };
    },

    resetBrowser: async (): Promise<void> => {
      await client.request<unknown>('/api/digby/browser-agent/session/reset', {
        method: 'POST',
      });
    },

    // ── Fleet/framework sidebar hiding (mirrors frontend/app/digby/page.tsx) ──
    getFleetHidden: async (): Promise<FleetHiddenIds> => {
      const raw = await client.request<{
        hidden?: { chatIds?: string[]; projectIds?: string[] };
        supervisor?: { id?: string } | null;
        data?: {
          hidden?: { chatIds?: string[]; projectIds?: string[] };
          supervisor?: { id?: string } | null;
        };
      }>('/api/digby/fleet/supervisor');
      const body = raw?.data ?? raw;
      const chatIds = Array.isArray(body?.hidden?.chatIds)
        ? body.hidden.chatIds
        : body?.supervisor?.id
          ? [body.supervisor.id]
          : [];
      const projectIds = Array.isArray(body?.hidden?.projectIds) ? body.hidden.projectIds : [];
      return { chatIds, projectIds };
    },

    // ── Attach workspace / PR / Isolation / Autonomy / Capabilities ──────────
    attachWorkspace: async (chatId: string): Promise<void> => {
      await client.request<unknown>(`/api/digby/chats/${encodeURIComponent(chatId)}/coding`, {
        method: 'POST',
        body: {},
      });
    },

    openPullRequest: async (
      chatId: string,
      body: { title?: string; body?: string }
    ): Promise<{ url?: string; number?: number }> => {
      const raw = await client.request<ApiEnvelope<{ url?: string; number?: number }>>(
        `/api/digby/coding/sessions/${encodeURIComponent(chatId)}/pr`,
        { method: 'POST', body }
      );
      return unwrap(raw) ?? {};
    },

    getIsolation: async (chatId: string): Promise<SessionIsolationState> => {
      const raw = await client.request<ApiEnvelope<SessionIsolationState>>(
        `/api/digby/coding/sessions/${encodeURIComponent(chatId)}/isolation`
      );
      return unwrap(raw);
    },

    saveIsolation: async (
      chatId: string,
      body: { network?: 'on' | 'off'; sandboxRuntime?: string | null }
    ): Promise<SessionIsolationState> => {
      const raw = await client.request<ApiEnvelope<SessionIsolationState>>(
        `/api/digby/coding/sessions/${encodeURIComponent(chatId)}/isolation`,
        { method: 'PUT', body }
      );
      return unwrap(raw);
    },

    getAutonomy: async (chatId: string): Promise<ChatAutonomyGrant | null> => {
      const raw = await client.request<ChatAutonomyGrant | ApiEnvelope<ChatAutonomyGrant>>(
        `/api/digby/platform/chats/${encodeURIComponent(chatId)}/autonomy`
      );
      return unwrap(raw) ?? null;
    },

    putAutonomy: async (
      chatId: string,
      body: { allowedTools: string[]; scheduleCap?: number }
    ): Promise<{ granted: boolean; allowedTools: string[]; scheduleCap: number | null }> => {
      const raw = await client.request<
        | { granted: boolean; allowedTools: string[]; scheduleCap: number | null }
        | ApiEnvelope<{ granted: boolean; allowedTools: string[]; scheduleCap: number | null }>
      >(`/api/digby/platform/chats/${encodeURIComponent(chatId)}/autonomy`, {
        method: 'PUT',
        body,
      });
      return unwrap(raw);
    },

    getCapabilities: async (chatId: string): Promise<ChatCapabilities> => {
      const raw = await client.request<ApiEnvelope<ChatCapabilities>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/capabilities`
      );
      return unwrap(raw);
    },

    applyCapability: async (chatId: string, change: CapabilityChangePayload): Promise<ChatCapabilities> => {
      const raw = await client.request<ApiEnvelope<ChatCapabilities>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/capabilities`,
        { method: 'POST', body: change }
      );
      return unwrap(raw);
    },

    // ── Global Files library (native twin of https://digby.ai/files) ─────────
    listAllDocuments: async (): Promise<GlobalDocumentItem[]> => {
      const raw = await client.request<GlobalDocumentItem[] | ApiEnvelope<GlobalDocumentItem[]>>(
        '/api/digby/files'
      );
      const list = Array.isArray(raw) ? raw : unwrap(raw);
      return Array.isArray(list) ? list : [];
    },

    listAllChatUploads: async (): Promise<GlobalChatUploadItem[]> => {
      const raw = await client.request<ApiEnvelope<{ files?: GlobalChatUploadItem[] } | GlobalChatUploadItem[]>>(
        '/api/digby/chat-uploads'
      );
      const d = unwrap(raw);
      if (Array.isArray(d)) return d;
      return Array.isArray(d?.files) ? d.files : [];
    },

    listAllGeneratedFiles: async (): Promise<GeneratedFileMeta[]> => {
      const raw = await client.request<ApiEnvelope<{ files?: GeneratedFileMeta[] } | GeneratedFileMeta[]>>(
        '/api/digby/generated-files'
      );
      const d = unwrap(raw);
      if (Array.isArray(d)) return d;
      return Array.isArray(d?.files) ? d.files : [];
    },

    listAllCanvases: async (): Promise<GlobalCanvasItem[]> => {
      const raw = await client.request<ApiEnvelope<GlobalCanvasItem[] | { canvases?: GlobalCanvasItem[] }>>(
        '/api/digby/canvases'
      );
      const d = unwrap(raw);
      if (Array.isArray(d)) return d;
      return Array.isArray(d?.canvases) ? d.canvases : [];
    },

    getCanvas: async (canvasId: string): Promise<CanvasDocumentSummary> => {
      const raw = await client.request<ApiEnvelope<CanvasDocumentSummary>>(
        `/api/digby/canvases/${encodeURIComponent(canvasId)}`
      );
      return unwrap(raw);
    },
  };
}

export interface GlobalDocumentItem {
  id: string;
  name: string;
  mimeType?: string | null;
  sourceUrl?: string | null;
  source?: string;
  charCount?: number;
  chunkCount?: number;
  status?: string;
  createdAt?: string;
  project?: { id: string; name: string } | null;
}

export interface GlobalChatUploadItem extends ChatFileMeta {
  chatId: string;
}

export interface GlobalCanvasItem extends CanvasDocumentSummary {
  chatId?: string | null;
  chat?: { id: string; title: string } | null;
}
