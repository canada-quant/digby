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
  isJwtExpiringSoon,
} from './client';
export type {
  FetchLike,
  ApiEnvelope,
  DigbyApiOptions,
} from './client';
export { fetchAuth, fetchChats, fetchCrossModelChats, fetchDigbyChats, fetchJobs, steerCodingSession } from './endpoints';
export type {
  ChatShareStatus,
  ChatQueuedAttachment,
  ChatQueuedItem,
  SteerCodingSessionImage,
  SteerCodingSessionOptions,
  SteerCodingSessionResult,
  ScheduledJobItem,
  CreateJobInput,
  UpdateJobPatch,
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
export type { InboxKind, InboxEntry, InboxActionResult, OwnerQuestionSecretMeta } from './inbox';
export {
  fetchGoogle,
  fetchImessage,
  fetchFeedback,
  fetchFeatureRequests,
  fetchBrowserRunCards,
  fetchEntityRefs,
} from './chat-actions';
export type {
  GoogleAccount,
  GmailDraftAttachment,
  GmailDraftView,
  GmailDraftResult,
  SendEmailPayload,
  SendEmailResult,
  UpdateGmailDraftPayload,
  SendGmailDraftPayload,
  ImessageSendResult,
  FeedbackType,
  FeedbackReason,
  FeedbackPayload,
  FeatureRequest,
  FeatureRequestType,
  FeatureRequestStatus,
  FeatureRequestCounts,
  FeatureRequestListResult,
  SavedLoginDecision,
  BrowserCredentialField,
  ResolvedEntityRef,
} from './chat-actions';
export { fetchProjects } from './projects';
export type { Project, SharedProject, ProjectListResponse, ProjectDetail } from './projects';
export { fetchNotes } from './notes';
export type { NoteSummary, NoteDetail, NotesList, NoteInput, AttachedNoteItem, ChatNotesList } from './notes';
export { fetchTemplates } from './templates';
export type { TemplateItem, TemplateLists, StartedFromTemplate } from './templates';
export {
  fetchPreferences,
  fetchMemory,
  fetchPrompts,
  fetchChildren,
  parseSelfImprovementReviews,
  rollbackSkillRevision,
} from './account';
export type {
  UserPreferences,
  SavedPrompt,
  SavedPromptList,
  SavedPromptInput,
  StudioGraphScopeType,
  StudioGraphEntity,
  StudioGraphEdge,
  StudioKnowledgeGraphData,
  StudioLearningStatus,
  StudioProceduralLearning,
  StudioLearningsData,
  PatchStudioLearningBody,
  WritingStyleTone,
  WritingStyleConciseness,
  WritingStyleSignalKind,
  WritingStyleSignal,
  WritingStyleProfile,
  SaveWritingStyleBody,
  StudioFactVersion,
  StudioFactHistoryData,
} from './account';
export { fetchHome } from './home';
export type {
  SuggestedQuestionsResponse,
  CalendarEvent,
  CalendarAppleHalf,
  CalendarEventsResponse,
  HomeWeather,
} from './home';
export {
  taskBoardApi,
  fetchTaskBoard,
  normalizeTaskBoardResponse,
} from './task-board';
export type {
  ApprovalPreview,
  ExternalReceipt,
  TaskBoardFindingKind,
  TaskBoardRunningItem,
  TaskBoardConfirmationItem,
  TaskBoardFindingDraft,
  TaskBoardFindingAction,
  TaskBoardFindingItem,
  TaskBoardWaitingItem,
  TaskBoardScheduledItem,
  TaskBoardDoneItem,
  TaskBoardCounts,
  TaskBoardResponse,
  TaskBoardFindingActionName,
  TaskBoardFindingActionResult,
  TaskBoardConfirmResult,
  OpenFindingChatResult,
  FindingChatStatusDto,
} from './task-board';
export {
  ambientWatchApi,
  fetchAmbientWatch,
} from './ambient-watch';
export type {
  AmbientWatchSource,
  AmbientWatchProvider,
  AmbientWatchSettings,
  AmbientWatchStatus,
  AmbientWatchSettingsPatch,
} from './ambient-watch';
export {
  homePanelsApi,
  fetchHomePanels,
  normalizeHomePanel,
  normalizeHomePanelsResponse,
  HOME_PANEL_KINDS,
  MAX_HOME_PANELS,
} from './home-panels';
export type {
  HomePanelKind,
  HomePanelItem,
  HomePanel,
  PinHomePanelInput,
} from './home-panels';
export { fetchVoice, TTS_VOICES, DEFAULT_TTS_VOICE_ID } from './voice';
export type {
  SpeechScope,
  GhostSpeechStatus,
  TranscribeOptions,
  TtsResponse,
  TtsStreamChunk,
  TtsStreamResult,
  TtsStreamOptions,
  TtsVoiceOption,
} from './voice';
export { fetchWorkspace } from './workspace';
export type {
  ChatFileMeta,
  GeneratedFileMeta,
  CanvasDocumentSummary,
  WorktreeTreeEntry,
  WorktreeTreeResponse,
  WorktreeFileResponse,
  CodingPermissionMode,
  CodingPlanTodo,
  CodingPlan,
  CodingSessionOverview,
  BrowserTabInfo,
  CloudBrowserFrame,
  CloudBrowserStatus,
  CloudBrowserPageResult,
  CloudBrowserNavAction,
  CloudBrowserInput,
  DesktopSidebarClientEntry,
  DesktopSidebarStatus,
  FleetHiddenIds,
  SessionIsolationState,
  AutonomyToolId,
  ChatAutonomyGrant,
  ReachProvider,
  InboxWatchSource,
  ChatCapabilityReachEntry,
  ChatCapabilities,
  CapabilityChangePayload,
  GlobalDocumentItem,
  GlobalChatUploadItem,
  GlobalCanvasItem,
} from './workspace';
export {
  subscribeClientBrowserCommands,
  submitClientBrowserResult,
  requestBrowserTakeover,
  handBackBrowserTakeover,
  registerBrowserLiveActivity,
  setBrowserRoutingPreference,
  streamCloudBrowserFrames,
} from './client-browser';
export type {
  BrowserRoutingPreference,
  ClientBrowserCommandPayload,
  ClientBrowserResultPayload,
  ClientBrowserSubscribeOptions,
  ClientBrowserStreamHandlers,
} from './client-browser';
export { fetchReports, REPORT_REASONS } from './reports';
export type { ReportContentArgs, ReportReason } from './reports';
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
  SseTextEvent,
  SseInterimTextEvent,
  SseInterimEvent,
  SseReasoningEvent,
  SseToolCallEvent,
  SseToolResultEvent,
  SseTaskCardEvent,
  SseAskUserEvent,
  SseAskUserResolvedEvent,
  SseImessageDraftEvent,
  SseCanvasEvent,
  SseImageEvent,
  SseVideoEvent,
  SsePermissionRequestEvent,
  SsePermissionResolvedEvent,
  SseBrowserObservationEvent,
  SseThinkingSummaryEvent,
  SseSubagentEvent,
  SseAgentActivityEvent,
  SseCheckStateEvent,
  SseFollowUpsEvent,
  SseRevisionEvent,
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
