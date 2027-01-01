/**
 * Typed endpoint namespaces — auth + chats, matching the web client's calls
 * (frontend/lib/auth.ts, frontend/lib/api/ai-chat.ts) and the backend routes
 * (backend/src/modules/auth/auth.routes.ts, ai-chat.routes.ts):
 *
 *   POST /api/auth/login     { email, password }
 *   POST /api/auth/refresh   {} | { refreshToken }        (cookie OR body)
 *   POST /api/auth/logout
 *   GET  /api/auth/me
 *   POST /api/auth/change-password { currentPassword, newPassword }
 *   GET  /api/ai-chats       ?page&limit
 *   GET  /api/ai-chats/:id
 *   POST /api/ai-chats       { title }                    (create)
 *   POST /api/ai-chats/:id/messages { content }           (send)
 */

import { DigbyApiClient, ApiError, ApiEnvelope } from './client';
import type {
  User,
  LoginCredentials,
  RegisterCredentials,
  AppleSignInCredentials,
  DeleteAccountArgs,
  LoginResponse,
  RefreshResponse,
  ChangePasswordArgs,
  ChangePasswordResponse,
  ChatsListResponse,
  ListChatsParams,
  Chat,
  Message,
  AddMessageData,
  CrossModelChat,
  CrossModelChatDetail,
  ChatReadCursor,
  CrossModelMessage,
  CrossModelChatsPage,
  ListCrossModelChatsParams,
  ChatSearchResult,
  ChatScheduleRow,
} from './types';

export function fetchAuth(client: DigbyApiClient) {
  return {
    /** POST /api/auth/login — sets the client's access token. */
    async login(credentials: LoginCredentials): Promise<LoginResponse> {
      const res = await client.request<ApiEnvelope<LoginResponse>>(
        '/api/auth/login',
        { method: 'POST', body: credentials, skipRefresh: true }
      );
      // The client owns the in-memory access token (the web client instead
      // parks it in localStorage for its axios interceptor to read).
      client.setAccessToken(res.data.accessToken);
      // The backend ALSO sets the 7-day refresh token as an httpOnly cookie —
      // web reads it via the cookie jar; native clients can't rely on the
      // cookie jar surviving process death (Android's CookieManager syncs
      // lazily), so surfaces it here for SecureStore persistence. Rotation:
      // every refresh deletes the presented token, so persist the LATEST.
      const fromCookie = client.lastSetCookieRefreshToken;
      if (fromCookie) client.onRefreshToken?.(fromCookie);
      return fromCookie ? { ...res.data, refreshToken: fromCookie } : res.data;
    },

    /** POST /api/auth/register — creates an account and sets the client's access token. */
    async register(credentials: RegisterCredentials): Promise<LoginResponse> {
      const res = await client.request<ApiEnvelope<LoginResponse>>(
        '/api/auth/register',
        { method: 'POST', body: credentials, skipRefresh: true }
      );
      client.setAccessToken(res.data.accessToken);
      const fromCookie = client.lastSetCookieRefreshToken;
      if (fromCookie) client.onRefreshToken?.(fromCookie);
      return fromCookie ? { ...res.data, refreshToken: fromCookie } : res.data;
    },

    /** GET /api/auth/apple/status — check whether native Sign in with Apple is enabled. */
    async appleStatus(): Promise<{ enabled: boolean }> {
      const res = await client.request<ApiEnvelope<{ enabled: boolean }> & { enabled?: boolean }>(
        '/api/auth/apple/status',
        { skipRefresh: true }
      );
      return { enabled: Boolean(res.data?.enabled ?? res.enabled) };
    },

    /** POST /api/auth/apple — native Sign in with Apple (RS256 identityToken + nonce). */
    async appleSignIn(credentials: AppleSignInCredentials): Promise<LoginResponse> {
      const res = await client.request<ApiEnvelope<LoginResponse>>(
        '/api/auth/apple',
        { method: 'POST', body: credentials, skipRefresh: true }
      );
      client.setAccessToken(res.data.accessToken);
      const fromCookie = client.lastSetCookieRefreshToken;
      if (fromCookie) client.onRefreshToken?.(fromCookie);
      return fromCookie ? { ...res.data, refreshToken: fromCookie } : res.data;
    },

    /** POST /api/auth/refresh — single-flight refresh (see DigbyApiClient.refresh). */
    async refresh(): Promise<RefreshResponse> {
      const token = await client.refresh();
      return { accessToken: token };
    },

    /** GET /api/auth/me — the current user (Bearer-authenticated). */
    async me(): Promise<User> {
      // Backend shape: { success, data: User } — data IS the user (the web
      // client's getCurrentUser returns response.data.data directly).
      const res = await client.request<ApiEnvelope<User>>('/api/auth/me');
      return res.data;
    },

    /** POST /api/auth/logout — best-effort; never throws. */
    async logout(): Promise<void> {
      try {
        await client.request<ApiEnvelope<unknown>>('/api/auth/logout', {
          method: 'POST',
          skipRefresh: true,
        });
      } catch {
        // Logout is fire-and-forget (web client does the same — the local
        // session is cleared regardless of the server's answer).
      }
    },

    /**
     * DELETE /api/auth/account — permanent account deletion (App Store
     * 5.1.1(v) / Play Data-deletion; the mobile Settings screen's destructive
     * action). Requires the account password (re-auth). THROWS on failure —
     * unlike logout, a failed deletion must surface to the user (they must
     * know their data was NOT deleted). The host clears local session state
     * (SecureStore refresh token + in-memory access token + user state) only
     * on success.
     */
    async deleteAccount(args: DeleteAccountArgs): Promise<{ deleted: boolean }> {
      const res = await client.request<ApiEnvelope<{ deleted: boolean }>>(
        '/api/auth/account',
        { method: 'DELETE', body: args }
      );
      // The account is gone server-side; drop the client's token so nothing
      // retries with it (the backend clears cookies for the web session).
      client.setAccessToken(undefined);
      return res.data;
    },

    /**
     * POST /api/auth/change-password — THROWS on failure (wrong current
     * password → 400, child account → 403) so the host can show the reason.
     * On success the backend revokes every refresh token of the user and
     * cuts off older access tokens, then hands THIS caller a fresh pair: the
     * new access token replaces the client's, and the rotated refresh token
     * (Set-Cookie) goes to the host's onRefreshToken exactly like login.
     */
    async changePassword(args: ChangePasswordArgs): Promise<ChangePasswordResponse> {
      const res = await client.request<ApiEnvelope<ChangePasswordResponse>>(
        '/api/auth/change-password',
        { method: 'POST', body: args }
      );
      client.setAccessToken(res.data.accessToken);
      const fromCookie = client.lastSetCookieRefreshToken;
      if (fromCookie) client.onRefreshToken?.(fromCookie);
      return fromCookie ? { ...res.data, refreshToken: fromCookie } : res.data;
    },
  };
}

export function fetchChats(client: DigbyApiClient) {
  return {
    /** GET /api/ai-chats — paginated chat list, newest first. */
    async list(params?: ListChatsParams): Promise<ChatsListResponse> {
      // Manual query string (no URLSearchParams — keeps the package DOM-free).
      const parts: string[] = [];
      if (params?.page != null) parts.push(`page=${params.page}`);
      if (params?.limit != null) parts.push(`limit=${params.limit}`);
      const query = parts.join('&');
      const res = await client.request<ApiEnvelope<ChatsListResponse>>(
        query ? `/api/ai-chats?${query}` : '/api/ai-chats'
      );
      return res.data;
    },

    /** GET /api/ai-chats/:id — a chat with its full transcript. */
    async get(id: string): Promise<Chat> {
      const res = await client.request<ApiEnvelope<Chat>>(
        `/api/ai-chats/${encodeURIComponent(id)}`
      );
      return res.data;
    },

    /** POST /api/ai-chats — create a chat. */
    async create(title: string): Promise<Chat> {
      const res = await client.request<ApiEnvelope<Chat>>('/api/ai-chats', {
        method: 'POST',
        body: { title },
      });
      return res.data;
    },

    /** POST /api/ai-chats/:id/messages — send a message (NO SSE here; M1). */
    async send(chatId: string, data: AddMessageData): Promise<Chat> {
      const res = await client.request<ApiEnvelope<Chat>>(
        `/api/ai-chats/${encodeURIComponent(chatId)}/messages`,
        { method: 'POST', body: data }
      );
      return res.data;
    },
  };
}

/**
 * Crossmodel chats (/api/digby/chats) — the surface the SSE stream
 * targets. The web sidebar lists THIS (not /api/ai-chats): the unified stream
 * endpoint + register chatId + attach all resolve crossModelChat rows. The
 * mobile chat list/detail must use these, or streaming sends 404.
 */
export function fetchCrossModelChats(client: DigbyApiClient) {
  return {
    /** GET /api/digby/chats — paginated, newest first; ?archived=true = Archived view. */
    async list(params?: ListCrossModelChatsParams): Promise<CrossModelChat[]> {
      const parts: string[] = [];
      if (params?.page != null) parts.push(`page=${params.page}`);
      if (params?.limit != null) parts.push(`limit=${params.limit}`);
      if (params?.archived) parts.push('archived=true');
      const query = parts.join('&');
      const res = await client.request<ApiEnvelope<{ chats: CrossModelChat[] }>>(
        query ? `/api/digby/chats?${query}` : '/api/digby/chats'
      );
      // The backend returns the list directly (platformService.listChats shape);
      // tolerate both {chats:[…]} and a bare array.
      const data = res.data as unknown as CrossModelChat[] | { chats: CrossModelChat[] };
      return Array.isArray(data) ? data : (data.chats ?? []);
    },

    /**
     * GET /api/digby/chats — the same rows as list(), plus the backend's
     * pagination envelope (`{ page, limit, total, pages }`), so a paged client
     * (the mobile chat list — ticket d63ac05c: older chats were unreachable
     * past the one hard-coded first page) knows whether more pages exist.
     * Older backends that answer a bare array get `pagination: undefined`;
     * callers fall back to the page-full heuristic then.
     */
    async listPage(params?: ListCrossModelChatsParams): Promise<CrossModelChatsPage> {
      const parts: string[] = [];
      if (params?.page != null) parts.push(`page=${params.page}`);
      if (params?.limit != null) parts.push(`limit=${params.limit}`);
      if (params?.archived) parts.push('archived=true');
      const query = parts.join('&');
      const res = await client.request<ApiEnvelope<CrossModelChatsPage>>(
        query ? `/api/digby/chats?${query}` : '/api/digby/chats'
      );
      const data = res.data as unknown as CrossModelChatsPage | CrossModelChat[];
      if (Array.isArray(data)) return { chats: data };
      return { chats: data.chats ?? [], pagination: data.pagination };
    },

    /** GET /api/digby/chats/:id — chat + transcript (owner or project member). */
    async get(id: string, opts?: { messageLimit?: number; messagesBefore?: string }): Promise<CrossModelChatDetail> {
      const parts: string[] = [];
      if (opts?.messageLimit != null) parts.push(`messageLimit=${opts.messageLimit}`);
      if (opts?.messagesBefore) parts.push(`messagesBefore=${encodeURIComponent(opts.messagesBefore)}`);
      const query = parts.join('&');
      const res = await client.request<ApiEnvelope<CrossModelChatDetail>>(
        `/api/digby/chats/${encodeURIComponent(id)}${query ? `?${query}` : ''}`
      );
      return res.data;
    },

    /** POST /api/digby/chats — create a chat (mode defaults server-side). */
    async create(data: { title: string; mode?: string; projectId?: string; ghostMode?: boolean }): Promise<CrossModelChat> {
      const res = await client.request<ApiEnvelope<CrossModelChat>>('/api/digby/chats', {
        method: 'POST',
        body: data,
      });
      return res.data;
    },

    /** PUT /api/digby/chats/:id — rename or update chat metadata (folder, instructions, ghostMode, followUps). */
    async update(
      id: string,
      data: {
        title?: string;
        mode?: string;
        projectId?: string | null;
        systemPrompt?: string | null;
        ghostMode?: boolean;
        followUpsEnabled?: boolean | null;
      }
    ): Promise<CrossModelChat> {
      const res = await client.request<ApiEnvelope<CrossModelChat>>(
        `/api/digby/chats/${encodeURIComponent(id)}`,
        { method: 'PUT', body: data }
      );
      return res.data;
    },

    /** PUT /api/digby/chats/:id/read — monotonic per-user read cursor synced across clients. */
    async markRead(
      id: string,
      cursor: { lastReadMessageId?: string; lastReadAt?: string }
    ): Promise<ChatReadCursor | null> {
      const res = await client.request<ApiEnvelope<{ readCursor?: ChatReadCursor | null }>>(
        `/api/digby/chats/${encodeURIComponent(id)}/read`,
        { method: 'PUT', body: cursor }
      );
      return res.data?.readCursor ?? null;
    },

    /** GET /api/digby/chats/:id/schedules — schedules attached to this chat. */
    async schedules(id: string): Promise<ChatScheduleRow[]> {
      const res = await client.request<ApiEnvelope<{ schedules?: ChatScheduleRow[] }>>(
        `/api/digby/chats/${encodeURIComponent(id)}/schedules`
      );
      return Array.isArray(res.data?.schedules) ? res.data.schedules : [];
    },

    /** PATCH /api/digby/chats/:id/schedules/:scheduleId — pause/resume schedule. */
    async setScheduleEnabled(id: string, scheduleId: string, enabled: boolean): Promise<void> {
      await client.request<ApiEnvelope<unknown>>(
        `/api/digby/chats/${encodeURIComponent(id)}/schedules/${encodeURIComponent(scheduleId)}`,
        { method: 'PATCH', body: { enabled } }
      );
    },

    /** DELETE /api/digby/chats/:id/schedules/:scheduleId — cancel schedule. */
    async cancelSchedule(id: string, scheduleId: string): Promise<void> {
      await client.request<ApiEnvelope<unknown>>(
        `/api/digby/chats/${encodeURIComponent(id)}/schedules/${encodeURIComponent(scheduleId)}`,
        { method: 'DELETE' }
      );
    },

    /** POST /api/digby/chats/:id/archive — archive a chat (owner-only). */
    async archive(id: string): Promise<{ id: string; archived: boolean }> {
      const res = await client.request<ApiEnvelope<{ id: string; archived: boolean }>>(
        `/api/digby/chats/${encodeURIComponent(id)}/archive`,
        { method: 'POST' }
      );
      return res.data;
    },

    /** POST /api/digby/chats/:id/restore — restore an archived chat. */
    async restore(id: string): Promise<{ id: string; archived: boolean }> {
      const res = await client.request<ApiEnvelope<{ id: string; archived: boolean }>>(
        `/api/digby/chats/${encodeURIComponent(id)}/restore`,
        { method: 'POST' }
      );
      return res.data;
    },

    /** DELETE /api/digby/chats/:id — permanently delete a chat (owner-only). */
    async remove(id: string): Promise<void> {
      await client.request<ApiEnvelope<unknown>>(
        `/api/digby/chats/${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
    },

    /** GET /api/digby/chats/search?q=... — deep search across chat titles & messages. */
    async search(q: string): Promise<ChatSearchResult[]> {
      const query = (q || '').trim();
      if (query.length < 2) return [];
      const res = await client.request<ApiEnvelope<{ results?: ChatSearchResult[] }>>(
        `/api/digby/chats/search?q=${encodeURIComponent(query)}`
      );
      return Array.isArray(res.data?.results) ? res.data.results : [];
    },

    /** POST /api/digby/agent/stop — cancel a live run server-side. */
    async stop(chatId: string): Promise<{ stopping: boolean }> {
      const res = await client.request<ApiEnvelope<{ stopping: boolean }>>(
        '/api/digby/agent/stop',
        { method: 'POST', body: { chatId } }
      );
      return res.data;
    },

    /** POST /api/digby/chats/:chatId/messages/:messageId/regenerate — mint a rerun streamToken. */
    async regenerate(chatId: string, messageId: string): Promise<{ streamToken: string }> {
      const res = await client.request<{ streamToken?: string; data?: { streamToken?: string } }>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/regenerate`,
        { method: 'POST', body: {} }
      );
      const token = res.streamToken ?? res.data?.streamToken;
      if (!token) throw new ApiError(500, 'Regenerate response missing streamToken', '/api/digby/chats/regenerate');
      return { streamToken: token };
    },

    /** POST /api/digby/chats/:chatId/messages/:messageId/branch — fork a new chat from this point. */
    async branch(chatId: string, messageId: string): Promise<{ chatId: string; title?: string }> {
      const res = await client.request<ApiEnvelope<{ id?: string; chatId?: string; title?: string }>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/branch`,
        { method: 'POST', body: {} }
      );
      const id = res.data?.chatId ?? res.data?.id;
      if (!id) throw new ApiError(500, 'Branch response missing chatId', '/api/digby/chats/branch');
      return { chatId: id, title: res.data?.title };
    },

    /** POST /api/digby/chats/:chatId/messages/:messageId/edit — edit user message & mint rerun streamToken (CHAT-2). */
    async editMessage(chatId: string, messageId: string, content: string): Promise<{ streamToken: string }> {
      const res = await client.request<{ streamToken?: string; data?: { streamToken?: string } }>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/edit`,
        { method: 'POST', body: { content } }
      );
      const token = res.streamToken ?? res.data?.streamToken;
      if (!token) throw new ApiError(500, 'Edit message response missing streamToken', '/api/digby/chats/edit');
      return { streamToken: token };
    },

    /** POST /api/digby/chats/:chatId/messages/:messageId/vault — move a pasted secret into the vault. */
    async vaultMessage(chatId: string, messageId: string): Promise<{ success: boolean; label?: string; error?: string }> {
      return client.request<{ success: boolean; label?: string; error?: string }>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/vault`,
        { method: 'POST', body: {} }
      );
    },

    /** GET /api/digby/chats/:chatId/share — public share link status. */
    async getShareStatus(chatId: string): Promise<ChatShareStatus> {
      const res = await client.request<ChatShareStatus | ApiEnvelope<ChatShareStatus>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/share`
      );
      const d = (res as ApiEnvelope<ChatShareStatus>).data ?? (res as ChatShareStatus);
      return {
        hasShareLink: !!d?.hasShareLink,
        shareToken: d?.shareToken,
        shareUrl: d?.shareUrl,
        expiresAt: d?.expiresAt ?? null,
        createdAt: d?.createdAt,
      };
    },

    /** POST /api/digby/chats/:chatId/share — create or reactivate a public share link. */
    async createShareLink(chatId: string, expiresInDays?: number | null): Promise<ChatShareStatus> {
      const res = await client.request<ChatShareStatus | ApiEnvelope<ChatShareStatus>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/share`,
        {
          method: 'POST',
          body: expiresInDays !== undefined ? { expiresInDays } : {},
        }
      );
      const d = (res as ApiEnvelope<ChatShareStatus>).data ?? (res as ChatShareStatus);
      return {
        hasShareLink: !!(d?.shareToken || d?.shareUrl),
        shareToken: d?.shareToken,
        shareUrl: d?.shareUrl,
        expiresAt: d?.expiresAt ?? null,
        createdAt: d?.createdAt,
      };
    },

    /** DELETE /api/digby/chats/:chatId/share — revoke the public share link. */
    async revokeShareLink(chatId: string): Promise<void> {
      await client.request<unknown>(`/api/digby/chats/${encodeURIComponent(chatId)}/share`, {
        method: 'DELETE',
      });
    },

    /** GET /api/digby/chats/:chatId/export?format=md|json — export chat content (CHAT-5). */
    async exportChat(chatId: string, format: 'md' | 'json' = 'md'): Promise<{ content: string; filename: string; mimeType: string }> {
      const { baseUrl, doFetch } = client.transport;
      const url = `${baseUrl}/api/digby/chats/${encodeURIComponent(chatId)}/export?format=${format}`;
      const doCall = async (token: string | undefined) =>
        doFetch(url, {
          method: 'GET',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
      let token = await client.freshAccessToken();
      let res = await doCall(token);
      if (res.status === 401) {
        token = await client.refresh();
        res = await doCall(token);
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new ApiError(res.status, errText || `Export failed (${res.status})`, url, res.status === 401);
      }
      const content = await res.text();
      const disp = res.headers?.get?.('content-disposition') ?? '';
      const fnMatch = /filename="([^"]+)"/i.exec(disp);
      const filename = fnMatch?.[1] || `digby-chat.${format}`;
      const mimeType = format === 'json' ? 'application/json' : 'text/markdown';
      return { content, filename, mimeType };
    },

    /** GET /api/digby/chats/:chatId/queue — pending queued user messages while a run is live. */
    async listQueue(chatId: string): Promise<ChatQueuedItem[]> {
      const res = await client.request<ApiEnvelope<{ queue?: ChatQueuedItem[] }>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/queue`
      );
      return Array.isArray(res.data?.queue) ? res.data.queue : [];
    },

    /** POST /api/digby/chats/:chatId/queue/:pendingId/cancel — drop a queued message. */
    async cancelQueueItem(chatId: string, pendingId: string): Promise<ChatQueuedItem[]> {
      const res = await client.request<ApiEnvelope<{ queue?: ChatQueuedItem[] }>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/queue/${encodeURIComponent(pendingId)}/cancel`,
        { method: 'POST', body: {} }
      );
      return Array.isArray(res.data?.queue) ? res.data.queue : [];
    },

    /** POST /api/digby/chats/:chatId/queue/:pendingId/promote — promote a queued message to run next (and optionally interrupt the active run atomically). */
    async promoteQueueItem(
      chatId: string,
      pendingId: string,
      opts?: { interrupt?: boolean }
    ): Promise<ChatQueuedItem[]> {
      const res = await client.request<ApiEnvelope<{ queue?: ChatQueuedItem[] }>>(
        `/api/digby/chats/${encodeURIComponent(chatId)}/queue/${encodeURIComponent(pendingId)}/promote`,
        { method: 'POST', body: opts?.interrupt ? { interrupt: true } : {} }
      );
      return Array.isArray(res.data?.queue) ? res.data.queue : [];
    },

    /** Alias of `promoteQueueItem` matching web `promoteChatQueueItem` naming. */
    async promoteChatQueueItem(
      chatId: string,
      pendingId: string,
      opts?: { interrupt?: boolean }
    ): Promise<ChatQueuedItem[]> {
      return this.promoteQueueItem(chatId, pendingId, opts);
    },
  };
}

/** OSS canonical alias of `fetchCrossModelChats` for `/api/digby/chats`. */
export const fetchDigbyChats = fetchCrossModelChats;

export interface ChatShareStatus {
  hasShareLink: boolean;
  shareToken?: string;
  shareUrl?: string;
  expiresAt?: string | null;
  createdAt?: string;
}

export interface ChatQueuedAttachment {
  type?: string;
  filename: string;
  mimeType?: string;
  uploadId?: string;
  fileId?: string;
}

export interface ChatQueuedItem {
  id: string;
  position: number;
  content: string;
  createdAt: string;
  attachmentCount: number;
  attachments?: ChatQueuedAttachment[];
}

export interface SteerCodingSessionImage {
  mediaType: string;
  data: string;
  name?: string;
}

export interface SteerCodingSessionOptions {
  images?: SteerCodingSessionImage[];
  uploadIds?: string[];
}

export interface SteerCodingSessionResult {
  steered: boolean;
}

/** POST /api/digby/coding/sessions/:sessionId/steer — steer a live workspace-backed coding run. */
export async function steerCodingSession(
  client: DigbyApiClient,
  sessionId: string,
  message: string,
  opts?: SteerCodingSessionOptions
): Promise<SteerCodingSessionResult> {
  const body: Record<string, unknown> = { message };
  if (opts?.images?.length) body.images = opts.images;
  if (opts?.uploadIds?.length) body.uploadIds = opts.uploadIds;
  const raw = await client.request<ApiEnvelope<{ steered?: boolean }> | { steered?: boolean }>(
    `/api/digby/coding/sessions/${encodeURIComponent(sessionId)}/steer`,
    { method: 'POST', body }
  );
  const data = raw && typeof raw === 'object' && 'data' in raw ? raw.data : raw;
  return { steered: Boolean((data as { steered?: boolean } | undefined)?.steered ?? true) };
}

export interface ScheduledJobItem {
  id: string;
  chatId: string;
  chatTitle?: string | null;
  name?: string | null;
  prompt: string;
  kind: 'once' | 'recurring';
  intervalSec: number | null;
  cronExpr?: string | null;
  timezone?: string | null;
  enabled: boolean;
  runsCount: number;
  maxRuns: number | null;
  renewOnExhaustion?: boolean | null;
  promptSetBy?: string | null;
  /** One-line human title for a STOCK supervisor sweep; null otherwise. */
  sweepTitle?: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  createdAt?: string;
}

export interface CreateJobInput {
  chatId?: string;
  name?: string;
  prompt: string;
  kind?: 'once' | 'recurring';
  intervalSec?: number;
  cronExpr?: string;
  timezone?: string;
  maxRuns?: number;
}

export interface UpdateJobPatch {
  enabled?: boolean;
  name?: string | null;
  prompt?: string;
  intervalSec?: number;
  cronExpr?: string | null;
  timezone?: string | null;
}

/** Global scheduled automations (/api/digby/jobs). */
export function fetchJobs(client: DigbyApiClient) {
  return {
    async list(): Promise<ScheduledJobItem[]> {
      const res = await client.request<ApiEnvelope<{ jobs?: ScheduledJobItem[]; schedules?: ScheduledJobItem[] }>>(
        '/api/digby/jobs'
      );
      const list = res.data?.jobs ?? res.data?.schedules;
      return Array.isArray(list) ? list : [];
    },

    async create(input: CreateJobInput): Promise<ScheduledJobItem> {
      const res = await client.request<ApiEnvelope<{ job?: ScheduledJobItem; schedule?: ScheduledJobItem } | ScheduledJobItem>>(
        '/api/digby/jobs',
        { method: 'POST', body: input }
      );
      const d = res.data as { job?: ScheduledJobItem; schedule?: ScheduledJobItem } & ScheduledJobItem;
      return d.job ?? d.schedule ?? d;
    },

    async update(id: string, patch: UpdateJobPatch): Promise<ScheduledJobItem> {
      const res = await client.request<ApiEnvelope<{ job?: ScheduledJobItem; schedule?: ScheduledJobItem } | ScheduledJobItem>>(
        `/api/digby/jobs/${encodeURIComponent(id)}`,
        { method: 'PATCH', body: patch }
      );
      const d = res.data as { job?: ScheduledJobItem; schedule?: ScheduledJobItem } & ScheduledJobItem;
      return d.job ?? d.schedule ?? d;
    },

    async remove(id: string): Promise<void> {
      await client.request<unknown>(`/api/digby/jobs/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },

    async runNow(id: string): Promise<{ ok?: boolean; chatId?: string }> {
      const res = await client.request<ApiEnvelope<{ ok?: boolean; chatId?: string }>>(
        `/api/digby/jobs/${encodeURIComponent(id)}/run`,
        { method: 'POST', body: {} }
      );
      return res.data ?? { ok: true };
    },
  };
}

export { ApiError };
export type { Message };
