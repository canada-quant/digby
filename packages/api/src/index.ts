/**
 * @digby/api — typed Digby API client.
 *
 * Pure TypeScript (no React, no platform APIs). Extracted from the web client
 * so the mobile apps share it (roadmap §3.2 item 5). Instantiate with a
 * baseUrl + injectable fetch; hosts own token persistence (web: localStorage +
 * httpOnly cookie; mobile: expo-secure-store, sending the refresh token in
 * the refresh body since it can't read the httpOnly cookie).
 */

export {
  DigbyApiClient,
  ApiError,
  NO_REFRESH_DEFAULT,
} from './client';
export type {
  FetchLike,
  ApiEnvelope,
  DigbyApiOptions,
} from './client';
export { fetchAuth, fetchChats, fetchDigbyChats, steerCodingSession } from './endpoints';
export type {
  ChatQueuedAttachment,
  ChatQueuedItem,
  SteerCodingSessionImage,
  SteerCodingSessionOptions,
  SteerCodingSessionResult,
} from './endpoints';
export { fetchPush } from './push';
export type { RegisterPushArgs, PushTransports, MobilePushPrefs, MobilePushPrefsPatch, MobilePushCategory, AgentPushCategory } from './push';
export { fetchAgents } from './agents';
export type {
  NamedAgentStatus,
  NamedAgentColor,
  NamedAgentSummary,
  NamedAgentDetail,
  AgentActivityKind,
  AgentActivityItem,
  AgentActivityPage,
  FindingStatus,
  AgentFinding,
  AgentFindingsPage,
  WidgetSummary,
  WidgetSummaryAgent,
  HandoffResult,
} from './agents';
export { fetchInbox } from './inbox';
export type { InboxKind, InboxEntry, InboxActionResult } from './inbox';
export { fetchReports, REPORT_REASONS } from './reports';
export type { ReportContentArgs, ReportReason } from './reports';
export { parseSelfImprovementReviews, rollbackSkillRevision } from './account';
export * from './types';
export {
  SseParser,
  DEFAULT_STREAM_READ_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_POST_TIMEOUT_MS,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  openStream,
  openStreamWithToken,
  sendMessageStream,
  queueMessageBehindLive,
  attachChatStream,
  uploadAttachment,
  uploadImage,
} from './streaming';
export type {
  SseEvent,
  SseChunkEvent,
  SseProgressEvent,
  SseModelResponseEvent,
  SseChatTitleEvent,
  SseCompleteEvent,
  SseErrorEvent,
  SseInitEvent,
  SseReplayEndEvent,
  SseThinkingSummaryEvent,
  SseAgentActivityEvent,
  SseQueuedEvent,
  SseQuestionAnsweredEvent,
  SseUserMessageEvent,
  SseRoutingEvent,
  ParsedFrame,
  StreamHandlers,
  StreamHandle,
  SendMessageParams,
  SendMessageResult,
  QueueMessageResult,
  AttachChatStreamOptions,
  UploadAttachmentOptions,
  StreamReader,
} from './streaming';
