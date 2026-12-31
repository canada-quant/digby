/**
 * DTO types for the Digby API — extracted from the web client
 * (frontend/lib/auth.ts + frontend/lib/api/ai-chat.ts) and verified against the
 * backend controllers (auth.controller.ts, ai-chat.controller.ts).
 */

// ── Auth ────────────────────────────────────────────────────────────────────

export interface User {
  id: string;
  email: string;
  firstName?: string;
  lastName?: string;
  role: string;
  avatar?: string;
  isChild?: boolean;
  childAge?: number | null;
  /** External OAuth providers linked to this account (e.g. `['apple']`, `['google']`). */
  authProviders?: string[];
}

export interface LoginCredentials {
  email: string;
  password: string;
}

export interface RegisterCredentials {
  email: string;
  password: string;
  firstName?: string;
  lastName?: string;
  acceptedTerms?: boolean;
}

export interface AppleSignInCredentials {
  identityToken: string;
  nonce?: string;
  authorizationCode?: string;
  firstName?: string;
  lastName?: string;
  acceptedTerms?: boolean;
}

export type DeleteAccountArgs =
  | { password: string }
  | {
      appleIdentityToken: string;
      appleNonce?: string;
      appleAuthorizationCode?: string;
    };

/** POST /api/auth/login → data */
export interface LoginResponse {
  user: User;
  accessToken: string;
  /**
   * The 7-day refresh token — present only when the transport exposed the
   * response's Set-Cookie header (native fetch / expo/fetch do; the backend
   * otherwise hands it out ONLY as an httpOnly cookie). Native hosts persist
   * it (expo-secure-store); web hosts ignore it in favor of the cookie jar.
   */
  refreshToken?: string;
}

/** POST /api/auth/refresh → data */
export interface RefreshResponse {
  accessToken: string;
}

/** POST /api/auth/change-password ← body */
export interface ChangePasswordArgs {
  currentPassword: string;
  newPassword: string;
}

/** POST /api/auth/change-password → data */
export interface ChangePasswordResponse {
  /** The caller's fresh access token (every older one is cut off). */
  accessToken: string;
  /** Refresh-token rows revoked: every device's, the caller's old one included. */
  refreshTokensRevoked: number;
  /** false = other devices cannot refresh, but an access token they hold works until it expires. */
  accessTokensCutOff: boolean;
  /** The rotated refresh token, when the transport exposed Set-Cookie (as LoginResponse). */
  refreshToken?: string;
}

// ── Chats (/api/ai-chats) ───────────────────────────────────────────────────

export type MessageRole = 'user' | 'assistant' | 'system';

export interface Message {
  id?: string;
  role: MessageRole;
  content: string;
  timestamp: string;
}

export interface Chat {
  id: string;
  title: string;
  messages: Message[];
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  lastMessage?: string | null;
}

export interface ChatsPagination {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

export interface ChatsListResponse {
  chats: Chat[];
  pagination: ChatsPagination;
}

export interface ListChatsParams {
  page?: number;
  limit?: number;
}

export interface AddMessageData {
  content: string;
}

// ── Crossmodel chats (/api/digby/chats) — the SSE stream's surface ─────
// The unified stream endpoint (GET /api/digby/chats/:id/stream) and the
// register body's chatId target the crossModelChat table — the SAME surface
// the web sidebar lists (/api/digby/chats), NOT the legacy /api/ai-chats.
// Sending an ai-chats id to the stream 404s ("Chat not found").

/** Attachment chip metadata carried on user messages and queued pending messages. */
export interface CrossModelAttachmentMeta {
  filename?: string;
  type?: string;
  uploadId?: string;
  fileId?: string;
  mimeType?: string;
}

/** Server-listed queued user message waiting behind a live chat run. */
export interface CrossModelPendingMessage {
  id: string;
  role: 'user';
  content: string;
  timestamp: string;
  pending: true;
  metadata?: {
    attachments?: CrossModelAttachmentMeta[];
    authorId?: string;
    [key: string]: unknown;
  };
}

/** A crossmodel chat row (list + detail share the shape; detail adds access). */
export interface CrossModelChat {
  id: string;
  title: string;
  mode: string;
  projectId?: string | null;
  parentChatId?: string | null;
  displayParentChatId?: string | null;
  messages: CrossModelMessage[];
  pendingMessages?: CrossModelPendingMessage[];
  messageCount?: number;
  lastMessage?: string | null;
  lastMessageAt?: string | null;
  lastMessageRole?: string | null;
  running?: boolean;
  awaitingInput?: boolean;
  hasActiveSchedule?: boolean;
  isSupervisor?: boolean;
  isProjectSupervisor?: boolean;
  codeCapable?: boolean;
  hasWorkspaceState?: boolean;
  ghostMode?: boolean;
  systemPrompt?: string | null;
  followUpsEnabled?: boolean | null;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatScheduleRow {
  id: string;
  prompt: string;
  cronExpr?: string | null;
  kind?: string;
  enabled: boolean;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastStatus?: string | null;
}

export interface ChatReadCursor {
  /** ID of the newest message the user has read in this chat/session. */
  lastReadMessageId: string;
  /** Canonical ISO timestamp of that message. */
  lastReadAt: string;
  /** ISO timestamp when the cursor was saved. */
  updatedAt: string;
}

export interface CrossModelChatDetail extends CrossModelChat {
  access?: 'none' | 'read' | 'write' | 'owner';
  /** Paged fetch only: older messages exist beyond this page. */
  hasMoreMessages?: boolean;
  /** Paged fetch only: cursor for the next OLDER page. */
  nextMessagesBefore?: string;
  /** Cross-client per-user read cursor (absent when never recorded or older backend). */
  readCursor?: ChatReadCursor | null;
}

export interface EmailSentMeta {
  at: string;
  to?: string;
  label?: string;
  gmailMessageId?: string;
}

export interface TaskArtifact {
  kind: 'file' | 'canvas' | 'link' | 'pr';
  label: string;
  url?: string;
  fileId?: string;
  canvasId?: string;
  mimeType?: string;
}

export interface TaskUpdateEntry {
  at: string;
  text: string;
  summary?: string;
}

export interface TaskEventPayload {
  taskId: string;
  kind?: 'continuation' | 'session' | 'schedule' | string;
  title: string;
  status: 'running' | 'done' | 'failed' | 'waiting_user' | 'pending' | 'queued' | 'in_progress' | 'working' | 'completed' | 'cancelled' | string;
  summary?: string;
  note?: string;
  stage?: string;
  etaText?: string;
  startedAt?: string;
  completedAt?: string;
  chatId?: string;
  childChatId?: string;
  sessionId?: string;
  resultMessageId?: string;
  updates?: TaskUpdateEntry[];
  artifacts?: TaskArtifact[];
  error?: string;
  [key: string]: unknown;
}

/** Seeded card-chat context metadata carried on `metadata.findingContext`. */
export interface FindingContextMeta {
  findingId: string;
  kind: 'open_loop' | 'deadline' | 'meeting' | 'decision';
  source: string;
  status: string;
  title: string;
  dueAt: string | null;
  link: string | null;
  isDraft: boolean;
  draftSubject: string | null;
  hydrated: boolean;
}

export interface CrossModelMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  createdAt?: string;
  parts?: Array<Record<string, unknown>>;
  metadata?: {
    mode?: string;
    webSearch?: boolean;
    models?: Record<string, unknown>;
    modelLabels?: Record<string, string>;
    check?: CheckState;
    summary?: string;
    totalTime?: number;
    origin?: string;
    kind?: string;
    findingContext?: FindingContextMeta;
    emailSent?: EmailSentMeta;
    credentialPaste?: boolean;
    /** Attachment chips on USER rows: filename + type + staged uploadId. */
    attachments?: Array<{ filename?: string; type?: string; uploadId?: string; fileId?: string; mimeType?: string }>;
    /** Post-turn self-improvement review receipts persisted on assistant turns. */
    selfImprovementReviews?: SelfImprovementReviewEntry[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ListCrossModelChatsParams {
  page?: number;
  limit?: number;
  /** true = the Archived browse view. */
  archived?: boolean;
}

/**
 * The pagination envelope GET /api/digby/chats carries on its data
 * (backend platformService.listChats: `{ chats, pagination }`). `pages` is
 * `Math.ceil(total / limit)` — the honest total, so a paged client knows
 * exactly when to stop.
 */
export interface CrossModelChatsPagination {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

/**
 * One page of crossmodel chats + the envelope when the backend sends one.
 * `pagination` is undefined only for older/unknown backends that answered a
 * bare array — callers then fall back to the page-full heuristic
 * (rows === limit ⇒ maybe one more page; it over-asks once, never hides rows).
 */
export interface CrossModelChatsPage {
  chats: CrossModelChat[];
  pagination?: CrossModelChatsPagination;
}

/** One deep-search hit from GET /api/digby/chats/search?q=... */
export interface ChatSearchResult {
  chatId: string;
  chatTitle: string;
  snippet: string;
  messageRole: 'user' | 'assistant' | null;
  matchedAt: string;
  projectId: string | null;
}

/** Check-state pill payload (SSE `check_state` + persisted `metadata.check`). */
export type CheckStateName = 'checking' | 'checked' | 'consulted' | 'updated' | 'disagreed' | 'interrupted' | 'skipped';

export interface CheckState {
  state: CheckStateName;
  changed?: string[];
  revisionId?: string;
}

/** Server-provided depth/escalation chip ("Dig deeper"). */
export interface DepthChip {
  kind: 'escalate' | 'signin_deeper';
  label: string;
  escalationOf?: string;
  nextRung?: string;
  etaText?: string;
}

/** Post-turn self-improvement review receipt kinds persisted on assistant turns. */
export type SelfImprovementActionKind =
  | 'user_profile'
  | 'memory'
  | 'procedural_learning'
  | 'skill_created'
  | 'skill_patched'
  | 'skill_reference_patched';

export interface SelfImprovementActionReceipt {
  kind: SelfImprovementActionKind;
  label: string;
  skillName?: string;
  skillId?: string;
  referencePath?: string;
  revId?: string;
  reason?: string;
}

export interface SelfImprovementReviewEntry {
  id: string;
  at: string;
  actions: SelfImprovementActionReceipt[];
}

export type SkillRollbackMode = 'undo' | 'restore_next';

export interface SkillRollbackResult {
  restored?: unknown;
  preRollbackRevId?: string;
  safetyRevId?: string;
  rolledBackRevId?: string;
  rollbackRevId: string;
}

// Backwards-compatible OSS canonical aliases for `/api/digby/chats` DTOs.
export type DigbyChat = CrossModelChat;
export type DigbyChatDetail = CrossModelChatDetail;
export type DigbyMessage = CrossModelMessage;
export type DigbyChatsPage = CrossModelChatsPage;
export type ListDigbyChatsParams = ListCrossModelChatsParams;
