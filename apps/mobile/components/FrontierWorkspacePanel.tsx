/**
 * FrontierWorkspacePanel — native twin of frontend/app/digby/components/WorkspacePanel.tsx
 * (right-hand slide-over drawer opened by PanelRight in the chat header).
 *
 * Canonical tab order (frontend/lib/workspace-sections.ts):
 *   1. Overview  (workspace/coding chats: branch, model, goal, interactive todos, push)
 *   2. Files     (Files | Worktree sub-tabs matching CodingFilesTabs.tsx:
 *                 unified uploads + generated files + canvases with inline reader,
 *                 plus lazy Worktree directory tree with sort/ignored/badges & code viewer)
 *   3. Schedules (dedicated chat schedules tab with pause/resume & delete)
 *   4. Browser   (URL bar chrome + interactive Cloud Browser live frame, navigation & tabs)
 *   5. Settings  (title, folder, ghost mode, follow-ups, standing instructions, agent mode,
 *                 report, archive, delete)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Easing,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  Archive,
  ArrowDownAZ,
  ArrowLeft,
  ArrowRight,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderOpen,
  Ghost,
  GitBranch,
  Globe,
  Image as ImageIcon,
  LayoutDashboard,
  Link2,
  Lock,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
  Volume2,
  WifiOff,
  X,
} from 'lucide-react-native';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import {
  ApiError,
  streamCloudBrowserFrames,
  type AutonomyToolId,
  type CanvasDocumentSummary,
  type ChatAutonomyGrant,
  type ChatFileMeta,
  type ChatScheduleRow,
  type ChatShareStatus,
  type CloudBrowserFrame,
  type CloudBrowserStatus,
  type DesktopSidebarStatus,
  type CodingPermissionMode,
  type CodingPlan,
  type CodingPlanTodo,
  type CodingSessionOverview,
  type GeneratedFileMeta,
  type Project,
  type SessionIsolationState,
  type StreamHandle,
  type WorktreeTreeEntry,
} from '@digby/api';
import { recommendedCloudViewport } from '../lib/mobile-browser-bridge';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useAppearance } from '../lib/appearance';
import { useT } from '../lib/i18n';
import { openExternalLink } from '../lib/external-links';
import {
  classifyMediaMime,
  downloadAndPreviewFile,
  ensureFileExtension,
} from '../lib/file-download';
import { buildMarkdownStyle } from '../lib/markdown-style';
import {
  formatBytes,
  mergeChatFiles,
  nextTodoStatus,
  sortWorktreeEntries,
  workspaceTabsForChat,
  type UnifiedChatFile,
  type WorkspaceTabId,
  type WorktreeSortMode,
} from '../lib/workspace-helpers';
import { DigbySpinner } from './DigbySpinner';
import { FrontierChatCapabilities } from './FrontierChatCapabilities';

const AUTONOMY_TOOLS: readonly { id: AutonomyToolId; label: string }[] = [
  { id: 'send_chat_message', label: 'Send chat messages' },
  { id: 'start_coding_session', label: 'Start coding sessions' },
  { id: 'schedule_message', label: 'Create schedules' },
  { id: 'update_schedule', label: 'Update schedules' },
  { id: 'cancel_schedule', label: 'Cancel schedules' },
  { id: 'dispatch_platform_task', label: 'Dispatch platform tasks' },
  { id: 'send_to_instance', label: 'Send to connected instances' },
  { id: 'create_chat_webhook', label: 'Create chat webhooks' },
];
const STANDARD_AUTONOMY_TOOLS: readonly AutonomyToolId[] = [
  'send_chat_message',
  'start_coding_session',
  'schedule_message',
  'update_schedule',
  'cancel_schedule',
  'dispatch_platform_task',
  'send_to_instance',
];

interface DirCacheEntry {
  status: 'loading' | 'ready' | 'error';
  entries: WorktreeTreeEntry[];
  truncated?: boolean;
  statusCode?: number;
}

interface InlinePreview {
  title: string;
  subtitle?: string;
  content: string;
  isMarkdown?: boolean;
  truncated?: boolean;
}

export interface FrontierWorkspacePanelProps {
  visible: boolean;
  onClose: () => void;
  chatId: string;
  hasWorkspace: boolean;
  filesRefreshKey: number;
  title: string;
  projectId: string | null;
  ghostMode: boolean;
  followUpsEnabled: boolean;
  systemPrompt: string;
  visibleProjects: Project[];
  onUpdated: (patch: {
    title?: string;
    projectId?: string | null;
    ghostMode?: boolean;
    followUpsEnabled?: boolean;
    systemPrompt?: string;
  }) => void;
  onArchive: () => Promise<void>;
  onDelete: () => Promise<void>;
  onReportLatest: () => void;
  onWorkspaceAttached?: () => void;
  onOpenLiveBrowser?: (url?: string) => void;
}

export function FrontierWorkspacePanel({
  visible,
  onClose,
  chatId,
  hasWorkspace,
  filesRefreshKey,
  title,
  projectId,
  ghostMode,
  followUpsEnabled,
  systemPrompt,
  visibleProjects,
  onUpdated,
  onArchive,
  onDelete,
  onReportLatest,
  onWorkspaceAttached,
  onOpenLiveBrowser,
}: FrontierWorkspacePanelProps) {
  const { api, crossChats, workspace, serverUrl } = useAuth();
  const { colors, dark } = useTheme();
  const { textScale } = useAppearance();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const drawerWidth = Math.min(392, Math.round(windowWidth * 0.88));
  const tw = useT('workspace');
  const t = useT('chatSettings');
  const tChat = useT('chat');
  const tc = useT('common');
  const ts = useT('sidebar');

  const tabs = useMemo(() => workspaceTabsForChat({ hasWorkspace }), [hasWorkspace]);
  const [activeTab, setActiveTab] = useState<WorkspaceTabId>(tabs[0] ?? 'files');

  // Slide-over animation
  const [rendered, setRendered] = useState(visible);
  const renderedRef = useRef(visible);
  const slideAnim = useRef(new Animated.Value(visible ? 0 : drawerWidth)).current;
  const fadeAnim = useRef(new Animated.Value(visible ? 1 : 0)).current;

  useEffect(() => {
    if (!tabs.includes(activeTab)) setActiveTab(tabs[0] ?? 'files');
  }, [tabs, activeTab]);

  useEffect(() => {
    if (visible) {
      renderedRef.current = true;
      setRendered(true);
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: 0,
          duration: 230,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(fadeAnim, { toValue: 1, duration: 200, useNativeDriver: true }),
      ]).start();
    } else if (renderedRef.current) {
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: drawerWidth,
          duration: 190,
          easing: Easing.in(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(fadeAnim, { toValue: 0, duration: 180, useNativeDriver: true }),
      ]).start(({ finished }) => {
        if (finished) {
          renderedRef.current = false;
          setRendered(false);
        }
      });
    }
  }, [visible, drawerWidth, slideAnim, fadeAnim]);

  const markdownStyle = useMemo(
    () => buildMarkdownStyle(colors, dark, textScale),
    [colors, dark, textScale]
  );

  // ── Shared inline file/doc viewer state ─────────────────────────────────────
  const [preview, setPreview] = useState<InlinePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewCopied, setPreviewCopied] = useState(false);

  // ── Public Share Link & Chat Export state ───────────────────────────────────
  const [shareStatus, setShareStatus] = useState<ChatShareStatus | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'md' | 'json' | null>(null);

  useEffect(() => {
    if (!visible || activeTab !== 'settings' || !chatId || hasWorkspace || ghostMode) {
      return;
    }
    let alive = true;
    void crossChats
      .getShareStatus(chatId)
      .then((st) => {
        if (alive) setShareStatus(st);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeTab, chatId, crossChats, ghostMode, hasWorkspace, visible]);

  const handleCreateOrShareLink = useCallback(async () => {
    if (!chatId || shareBusy) return;
    setShareBusy(true);
    try {
      const st = shareStatus?.hasShareLink && shareStatus.shareUrl
        ? shareStatus
        : await crossChats.createShareLink(chatId);
      setShareStatus(st);
      const url = st.shareUrl || (st.shareToken ? `${serverUrl.replace(/\/+$/, '')}/shared/chat/${st.shareToken}` : '');
      if (url) {
        await Clipboard.setStringAsync(url);
        void Share.share({ message: url, url }).catch(() => {});
      }
    } catch {
      Alert.alert(t('errorTitle'), t('shareLinkFailed'));
    } finally {
      setShareBusy(false);
    }
  }, [chatId, crossChats, serverUrl, shareBusy, shareStatus, t]);

  const handleRevokeShareLink = useCallback(() => {
    if (!chatId || shareBusy) return;
    Alert.alert(t('revokeShareTitle'), t('revokeShareBody'), [
      { text: t('cancel'), style: 'cancel' },
      {
        text: t('revokeShareConfirm'),
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setShareBusy(true);
            try {
              await crossChats.revokeShareLink(chatId);
              setShareStatus({ hasShareLink: false });
            } catch {
              Alert.alert(t('errorTitle'), t('shareLinkFailed'));
            } finally {
              setShareBusy(false);
            }
          })();
        },
      },
    ]);
  }, [chatId, crossChats, shareBusy, t]);

  const handleExportChat = useCallback(
    async (format: 'md' | 'json') => {
      if (!chatId || exportingFormat) return;
      setExportingFormat(format);
      try {
        const res = await crossChats.exportChat(chatId, format);
        void Share.share({ title: res.filename, message: res.content }).catch(() => {});
      } catch {
        Alert.alert(t('errorTitle'), t('exportFailed'));
      } finally {
        setExportingFormat(null);
      }
    },
    [chatId, crossChats, exportingFormat, t]
  );

  // ── Files sub-tabs state (Files | Worktree) ─────────────────────────────────
  const [workspaceSectionOpen, setWorkspaceSectionOpen] = useState(true);
  const [uploads, setUploads] = useState<ChatFileMeta[]>([]);
  const [generatedFiles, setGeneratedFiles] = useState<GeneratedFileMeta[]>([]);
  const [canvases, setCanvases] = useState<CanvasDocumentSummary[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState(false);

  const loadFiles = useCallback(async () => {
    if (!chatId) return;
    setFilesLoading(true);
    setFilesError(false);
    try {
      const [u, g, c] = await Promise.all([
        workspace.listChatUploads(chatId).catch(() => []),
        workspace.listGeneratedFiles(chatId).catch(() => []),
        workspace.listCanvases(chatId).catch(() => []),
      ]);
      setUploads(u);
      setGeneratedFiles(g);
      setCanvases(c);
    } catch {
      setFilesError(true);
    } finally {
      setFilesLoading(false);
    }
  }, [chatId, workspace]);

  const unifiedFiles = useMemo(
    () => mergeChatFiles({ uploads, generated: generatedFiles, canvases }),
    [uploads, generatedFiles, canvases]
  );

  // ── Worktree lazy tree state ────────────────────────────────────────────────
  const [wtDirs, setWtDirs] = useState<Record<string, DirCacheEntry>>({});
  const [wtExpanded, setWtExpanded] = useState<Record<string, boolean>>({});
  const [wtSort, setWtSort] = useState<WorktreeSortMode>('recent');
  const [wtShowIgnored, setWtShowIgnored] = useState(false);
  const wtGenRef = useRef(0);

  const loadWorktreeDir = useCallback(
    async (dirPath: string, showIgnoredOverride?: boolean) => {
      if (!chatId) return;
      const gen = wtGenRef.current;
      const ignored = showIgnoredOverride ?? wtShowIgnored;
      setWtDirs((prev) => ({
        ...prev,
        [dirPath]: { status: 'loading', entries: prev[dirPath]?.entries ?? [] },
      }));
      try {
        const res = await workspace.getWorktreeTree(chatId, dirPath, ignored);
        if (wtGenRef.current !== gen) return;
        setWtDirs((prev) => ({
          ...prev,
          [dirPath]: { status: 'ready', entries: res.entries, truncated: res.truncated },
        }));
      } catch (err) {
        if (wtGenRef.current !== gen) return;
        const code = err instanceof ApiError ? err.status : 0;
        setWtDirs((prev) => ({
          ...prev,
          [dirPath]: { status: 'error', entries: [], statusCode: code },
        }));
      }
    },
    [chatId, workspace, wtShowIgnored]
  );

  const refreshWorktree = useCallback(
    (nextIgnored?: boolean) => {
      wtGenRef.current += 1;
      setWtDirs({});
      setWtExpanded({});
      void loadWorktreeDir('', nextIgnored);
    },
    [loadWorktreeDir]
  );

  // ── Overview (coding session + plan/todos) state ────────────────────────────
  const [overview, setOverview] = useState<CodingSessionOverview | null>(null);
  const [plan, setPlan] = useState<CodingPlan | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [newTodoText, setNewTodoText] = useState('');
  const [pushingBranch, setPushingBranch] = useState(false);

  const loadOverview = useCallback(async () => {
    if (!chatId || !hasWorkspace) return;
    setOverviewLoading(true);
    try {
      const [sess, pl] = await Promise.all([
        workspace.getCodingSession(chatId).catch(() => null),
        workspace.getCodingPlan(chatId).catch(() => null),
      ]);
      setOverview(sess);
      setPlan(pl);
    } finally {
      setOverviewLoading(false);
    }
  }, [chatId, hasWorkspace, workspace]);

  // ── Schedules state ─────────────────────────────────────────────────────────
  const [schedules, setSchedules] = useState<ChatScheduleRow[] | null>(null);

  const loadSchedules = useCallback(async () => {
    if (!chatId) return;
    setSchedules(null);
    try {
      setSchedules(await crossChats.schedules(chatId));
    } catch {
      setSchedules([]);
    }
  }, [chatId, crossChats]);

  // ── Browser (Cloud Browser + Native Sheet + Mac Desktop status) state ───────
  const [browserStatus, setBrowserStatus] = useState<CloudBrowserStatus | null>(null);
  const [desktopBrowserStatus, setDesktopBrowserStatus] = useState<DesktopSidebarStatus | null>(null);
  const [browserFrame, setBrowserFrame] = useState<CloudBrowserFrame | null>(null);
  const [browserUrlDraft, setBrowserUrlDraft] = useState('');
  const [browserTypeDraft, setBrowserTypeDraft] = useState('');
  const [browserHideType, setBrowserHideType] = useState(true);
  const [frameBoxSize, setFrameBoxSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [frameNaturalSize, setFrameNaturalSize] = useState<{ width: number; height: number }>({ width: 1280, height: 800 });
  const [browserBusy, setBrowserBusy] = useState(false);
  const [browserLoading, setBrowserLoading] = useState(false);

  const loadBrowser = useCallback(async () => {
    setBrowserLoading(true);
    try {
      const [st, dSt] = await Promise.all([
        workspace.getBrowserStatus().catch(() => null),
        workspace.getDesktopSidebarStatus().catch(() => null),
      ]);
      setBrowserStatus(st);
      setDesktopBrowserStatus(dSt);
      if (st?.url) setBrowserUrlDraft(st.url);
      if (st?.available && st.url) {
        const frame = await workspace.getBrowserFrame().catch(() => null);
        if (frame) setBrowserFrame(frame);
      }
    } catch {
      setBrowserStatus(null);
    } finally {
      setBrowserLoading(false);
    }
  }, [workspace]);

  // ── Settings state ──────────────────────────────────────────────────────────
  const [titleDraft, setTitleDraft] = useState(title);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(projectId);
  const [ghostDraft, setGhostDraft] = useState(ghostMode);
  const [followUpsDraft, setFollowUpsDraft] = useState(followUpsEnabled);
  const [promptDraft, setPromptDraft] = useState(systemPrompt);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingMode, setSavingMode] = useState(false);
  const [attachingWorkspace, setAttachingWorkspace] = useState(false);

  // Autonomy grant editor
  const [autonomyOpen, setAutonomyOpen] = useState(false);
  const [autonomyGrant, setAutonomyGrant] = useState<ChatAutonomyGrant | null>(null);
  const [autonomyToolsDraft, setAutonomyToolsDraft] = useState<string[]>([]);
  const [autonomySaving, setAutonomySaving] = useState(false);

  // Open PR form & Isolation (coding/workspace sessions)
  const [prFormOpen, setPrFormOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [creatingPr, setCreatingPr] = useState(false);
  const [isolation, setIsolation] = useState<SessionIsolationState | null>(null);
  const [isolationSaving, setIsolationSaving] = useState(false);

  const loadSettingsExtras = useCallback(async () => {
    if (!chatId) return;
    try {
      const grant = await workspace.getAutonomy(chatId).catch(() => null);
      const safeGrant =
        grant && typeof grant === 'object'
          ? { ...grant, allowedTools: Array.isArray(grant.allowedTools) ? grant.allowedTools : [] }
          : null;
      setAutonomyGrant(safeGrant);
      setAutonomyToolsDraft(safeGrant?.allowedTools ?? []);
    } catch {
      setAutonomyGrant(null);
      setAutonomyToolsDraft([]);
    }
    if (hasWorkspace) {
      const iso = await workspace.getIsolation(chatId).catch(() => null);
      setIsolation(iso);
      if (!overview) void loadOverview();
    } else {
      setIsolation(null);
    }
  }, [chatId, hasWorkspace, loadOverview, overview, workspace]);

  useEffect(() => {
    setTitleDraft(title);
    setSelectedFolder(projectId);
    setGhostDraft(ghostMode);
    setFollowUpsDraft(followUpsEnabled);
    setPromptDraft(systemPrompt);
  }, [title, projectId, ghostMode, followUpsEnabled, systemPrompt, visible]);

  // Reset per-chat caches on chatId change
  useEffect(() => {
    setPreview(null);
    wtGenRef.current += 1;
    setWtDirs({});
    setWtExpanded({});
    setOverview(null);
    setPlan(null);
    setSchedules(null);
    setAutonomyOpen(false);
    setAutonomyGrant(null);
    setAutonomyToolsDraft([]);
    setPrFormOpen(false);
    setIsolation(null);
  }, [chatId]);

  // Lazy load active tab data when drawer opens or tab switches
  useEffect(() => {
    if (!visible) return;
    if (activeTab === 'overview') void loadOverview();
    if (activeTab === 'files') {
      void loadFiles();
      if (hasWorkspace && !wtDirs['']) void loadWorktreeDir('');
    }
    if (activeTab === 'schedules') void loadSchedules();
    if (activeTab === 'browser') void loadBrowser();
    if (activeTab === 'settings') void loadSettingsExtras();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, activeTab, hasWorkspace, chatId, filesRefreshKey]);

  // Live CDP screencast SSE when the Browser tab is open and Cloud Browser is active.
  useEffect(() => {
    if (!visible || activeTab !== 'browser' || !browserStatus?.available || !browserFrame?.screenshotBase64) return;
    let disposed = false;
    let handle: StreamHandle | null = null;
    void streamCloudBrowserFrames(
      api,
      {
        onFrame: (fr) => {
          if (disposed) return;
          setBrowserFrame(fr);
          if (fr.url) setBrowserUrlDraft(fr.url);
        },
      },
      { quality: 68 },
    )
      .then((h) => {
        if (disposed) h.dispose();
        else handle = h;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      handle?.dispose();
    };
  }, [activeTab, api, browserFrame?.screenshotBase64, browserStatus?.available, visible]);

  // ── Handlers ────────────────────────────────────────────────────────────────
  const openUnifiedFile = async (item: UnifiedChatFile) => {
    if (item.kind === 'canvas') {
      setPreview({
        title: item.title,
        subtitle: item.subtitle,
        content: item.canvas.content ?? '',
        isMarkdown: item.canvas.type === 'markdown' || item.canvas.type === 'document',
      });
      return;
    }
    if (item.kind === 'upload') {
      const mime = item.file.mimeType || '';
      const mediaKind = classifyMediaMime(mime);
      const isBinaryNonText =
        mediaKind !== 'file' ||
        /\.(?:pdf|docx?|xlsx?|pptx?|zip|png|jpe?g|webp|gif|heic|mp4|mov|m4v|webm|mp3|wav|m4a|aac|ogg|flac)$/i.test(
          item.title
        );
      setPreviewLoading(true);
      try {
        if (!isBinaryNonText) {
          try {
            const res = await workspace.previewUploadText(item.id);
            setPreview({
              title: item.title,
              subtitle: item.subtitle,
              content: res.text,
              truncated: res.truncated,
            });
            return;
          } catch {
            // Fall through to native Quick Look / Share
          }
        }
        await downloadAndPreviewFile({
          api,
          serverUrl,
          pathOrUrl: `/api/digby/files/${encodeURIComponent(item.id)}/download`,
          filename: ensureFileExtension(item.file.filename || item.title, { mimeType: mime }),
          mimeType: mime || undefined,
          cacheKey: item.id,
        });
      } catch {
        Alert.alert(item.title, tw('previewUnavailable'));
      } finally {
        setPreviewLoading(false);
      }
      return;
    }
    // Generated file (PDF, image, spreadsheet, slide deck, video, audio, etc.):
    // download with Bearer auth and open natively via iOS Quick Look / Share.
    setPreviewLoading(true);
    try {
      const genExt = item.file.format || undefined;
      await downloadAndPreviewFile({
        api,
        serverUrl,
        pathOrUrl: `/api/digby/generated-files/${encodeURIComponent(item.id)}/download`,
        filename: ensureFileExtension(item.file.filename || item.title, { fallbackExt: genExt }),
        fallbackExt: genExt,
        cacheKey: item.id,
      });
    } catch {
      Alert.alert(item.title, tw('previewUnavailable'));
    } finally {
      setPreviewLoading(false);
    }
  };

  const deleteUnifiedFile = (item: UnifiedChatFile) => {
    Alert.alert(ts('deleteChat'), item.title, [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: ts('deleteChat'),
        style: 'destructive',
        onPress: async () => {
          try {
            if (item.kind === 'canvas') await workspace.deleteCanvas(item.id);
            else if (item.kind === 'upload') await workspace.deleteChatUpload(item.id);
            else await workspace.deleteGeneratedFile(item.id);
            void loadFiles();
          } catch {
            Alert.alert(tc('errorTitle'), tc('errorGeneric'));
          }
        },
      },
    ]);
  };

  const openWorktreeFile = async (entry: WorktreeTreeEntry) => {
    if (entry.status === 'D') return;
    if (entry.isSecret) {
      Alert.alert(entry.name, tw('worktreeSecretBlocked'));
      return;
    }
    setPreviewLoading(true);
    try {
      const res = await workspace.getWorktreeFile(chatId, entry.path);
      setPreview({
        title: entry.name,
        subtitle: res.path,
        content: res.content,
        isMarkdown: /\.md$/i.test(entry.name),
        truncated: res.truncated,
      });
    } catch (err) {
      Alert.alert(entry.name, err instanceof ApiError ? err.message : tw('worktreeFileFailed'));
    } finally {
      setPreviewLoading(false);
    }
  };

  const toggleWorktreeDir = (dirPath: string) => {
    const nextOpen = !wtExpanded[dirPath];
    setWtExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen && !wtDirs[dirPath]) {
      void loadWorktreeDir(dirPath);
    }
  };

  const handleToggleSchedule = async (row: ChatScheduleRow, enabled: boolean) => {
    setSchedules((prev) => (prev ? prev.map((s) => (s.id === row.id ? { ...s, enabled } : s)) : prev));
    try {
      await crossChats.setScheduleEnabled(chatId, row.id, enabled);
    } catch {
      setSchedules((prev) => (prev ? prev.map((s) => (s.id === row.id ? { ...s, enabled: !enabled } : s)) : prev));
    }
  };

  const handleDeleteSchedule = (row: ChatScheduleRow) => {
    Alert.alert(tw('deleteScheduleTitle'), tw('deleteScheduleBody'), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: ts('deleteChat'),
        style: 'destructive',
        onPress: async () => {
          try {
            await crossChats.cancelSchedule(chatId, row.id);
            setSchedules((prev) => (prev ? prev.filter((s) => s.id !== row.id) : prev));
          } catch {
            Alert.alert(tc('errorTitle'), tc('errorGeneric'));
          }
        },
      },
    ]);
  };

  const handleOpenCloudBrowser = async (url?: string) => {
    setBrowserBusy(true);
    try {
      const vp = recommendedCloudViewport(windowWidth, windowHeight);
      const res = await workspace.openBrowser(url, { viewport: vp });
      if (res.frame) setBrowserFrame(res.frame);
      if (res.url) setBrowserUrlDraft(res.url);
      setBrowserStatus((prev) => ({
        enabled: true,
        available: true,
        profileScope: 'user',
        url: res.url ?? prev?.url ?? null,
        tabs: res.tabs ?? prev?.tabs ?? [],
        proxyUsed: res.proxyUsed,
      }));
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tc('errorGeneric'));
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleNavigateBrowser = async (action: 'goto' | 'back' | 'forward' | 'reload', url?: string) => {
    setBrowserBusy(true);
    try {
      const res =
        action === 'goto' && url
          ? await workspace.navigateBrowser({ action: 'goto', url })
          : await workspace.navigateBrowser({ action: action === 'goto' ? 'reload' : action });
      if (res.frame) setBrowserFrame(res.frame);
      if (res.url) setBrowserUrlDraft(res.url);
      setBrowserStatus((prev) =>
        prev
          ? { ...prev, url: res.url ?? prev.url, tabs: res.tabs ?? prev.tabs }
          : {
              enabled: true,
              available: true,
              profileScope: 'user',
              url: res.url ?? null,
              tabs: res.tabs ?? [],
            }
      );
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tc('errorGeneric'));
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleRefreshBrowserFrame = async () => {
    setBrowserBusy(true);
    try {
      const frame = await workspace.getBrowserFrame();
      if (frame) {
        setBrowserFrame(frame);
        if (frame.url) setBrowserUrlDraft(frame.url);
      }
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleBrowserFrameTap = async (locationX: number, locationY: number) => {
    if (browserBusy || !frameBoxSize.width || !frameBoxSize.height || !frameNaturalSize.width || !frameNaturalSize.height) return;
    const scale = Math.min(frameBoxSize.width / frameNaturalSize.width, frameBoxSize.height / frameNaturalSize.height);
    const shownW = frameNaturalSize.width * scale;
    const shownH = frameNaturalSize.height * scale;
    const offX = (frameBoxSize.width - shownW) / 2;
    const offY = (frameBoxSize.height - shownH) / 2;
    const x = Math.round((locationX - offX) / scale);
    const y = Math.round((locationY - offY) / scale);
    if (x < 0 || y < 0 || x > frameNaturalSize.width || y > frameNaturalSize.height) return;
    setBrowserBusy(true);
    try {
      const res = await workspace.sendBrowserInput({ type: 'click', x, y });
      if (res.frame) setBrowserFrame(res.frame);
      if (res.url) setBrowserUrlDraft(res.url);
      if (res.tabs) setBrowserStatus((prev) => (prev ? { ...prev, tabs: res.tabs ?? prev.tabs, url: res.url ?? prev.url } : prev));
    } catch {
      /* ignore transient frame tap failure */
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleSendBrowserText = async () => {
    const val = browserTypeDraft;
    if (!val || browserBusy) return;
    setBrowserBusy(true);
    try {
      const res = await workspace.sendBrowserInput({ type: 'text', text: val });
      setBrowserTypeDraft('');
      if (res.frame) setBrowserFrame(res.frame);
      if (res.url) setBrowserUrlDraft(res.url);
    } catch {
      /* ignore */
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleSendBrowserEnter = async () => {
    if (browserBusy) return;
    setBrowserBusy(true);
    try {
      const res = await workspace.sendBrowserInput({ type: 'key', key: 'Enter' });
      if (res.frame) setBrowserFrame(res.frame);
      if (res.url) setBrowserUrlDraft(res.url);
    } catch {
      /* ignore */
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleCloseBrowserTab = async (tabIndex: number) => {
    if (browserBusy) return;
    setBrowserBusy(true);
    try {
      const res = await workspace.navigateBrowser({ action: 'close_tab', tabIndex });
      if (res.frame) setBrowserFrame(res.frame);
      if (res.url) setBrowserUrlDraft(res.url);
      setBrowserStatus((prev) => (prev ? { ...prev, url: res.url ?? prev.url, tabs: res.tabs ?? prev.tabs } : prev));
    } catch {
      /* ignore */
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleResetBrowser = async () => {
    setBrowserBusy(true);
    try {
      await workspace.resetBrowser();
      setBrowserFrame(null);
      setBrowserUrlDraft('');
      Alert.alert(tw('tabBrowser'), tw('browserResetDone'));
      void loadBrowser();
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tc('errorGeneric'));
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleAddTodo = async () => {
    const text = newTodoText.trim();
    if (!text) return;
    setNewTodoText('');
    try {
      await workspace.addPlanTodo(chatId, text);
      void loadOverview();
    } catch {
      Alert.alert(tc('errorTitle'), tc('errorGeneric'));
    }
  };

  const handleCycleTodo = async (todo: CodingPlanTodo) => {
    const next = nextTodoStatus(todo.status);
    setPlan((prev) =>
      prev
        ? { ...prev, todos: (prev.todos ?? []).map((item) => (item.id === todo.id ? { ...item, status: next } : item)) }
        : prev
    );
    try {
      await workspace.updatePlanTodo(chatId, todo.id, next);
    } catch {
      void loadOverview();
    }
  };

  const handleDeleteTodo = async (todoId: string) => {
    setPlan((prev) =>
      prev ? { ...prev, todos: (prev.todos ?? []).filter((item) => item.id !== todoId) } : prev
    );
    try {
      await workspace.deletePlanTodo(chatId, todoId);
    } catch {
      void loadOverview();
    }
  };

  const handlePushBranch = async () => {
    setPushingBranch(true);
    try {
      await workspace.pushCodingBranch(chatId);
      Alert.alert(tw('overviewPushBranch'), tw('overviewPushDone'));
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tw('overviewPushFailed'));
    } finally {
      setPushingBranch(false);
    }
  };

  const handleChangeAgentMode = async (mode: CodingPermissionMode) => {
    if (savingMode) return;
    setSavingMode(true);
    setOverview((prev) => (prev ? { ...prev, permissionMode: mode } : prev));
    try {
      await workspace.updateCodingSession(chatId, { permissionMode: mode });
    } catch {
      void loadOverview();
    } finally {
      setSavingMode(false);
    }
  };

  const handleSaveSettings = async () => {
    if (savingSettings) return;
    setSavingSettings(true);
    try {
      const patch = {
        title: titleDraft.trim() || title,
        projectId: selectedFolder,
        ghostMode: ghostDraft,
        followUpsEnabled: followUpsDraft,
        systemPrompt: promptDraft.trim(),
      };
      await crossChats.update(chatId, patch);
      onUpdated(patch);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch {
      Alert.alert(tc('errorTitle'), t('updateFailed'));
    } finally {
      setSavingSettings(false);
    }
  };

  const handleAttachWorkspace = async () => {
    if (attachingWorkspace) return;
    setAttachingWorkspace(true);
    try {
      await workspace.attachWorkspace(chatId);
      onWorkspaceAttached?.();
      Alert.alert(tw('attachWorkspace'), tw('attachWorkspaceDone'));
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tc('errorGeneric'));
    } finally {
      setAttachingWorkspace(false);
    }
  };

  const handleSaveAutonomy = async (tools: string[]) => {
    if (autonomySaving) return;
    setAutonomySaving(true);
    try {
      const res = await workspace.putAutonomy(chatId, { allowedTools: tools });
      const savedTools = Array.isArray(res?.allowedTools) ? res.allowedTools : tools;
      setAutonomyToolsDraft(savedTools);
      setAutonomyGrant(
        res?.granted
          ? { chatId, allowedTools: savedTools, scheduleCap: res.scheduleCap ?? 20, source: 'manual' }
          : null
      );
      Alert.alert(tw('autonomyTitle'), tw('autonomySaved'));
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tc('errorGeneric'));
    } finally {
      setAutonomySaving(false);
    }
  };

  const handleCreatePr = async () => {
    if (creatingPr) return;
    setCreatingPr(true);
    try {
      const res = await workspace.openPullRequest(chatId, {
        ...(prTitle.trim() ? { title: prTitle.trim() } : {}),
        ...(prBody.trim() ? { body: prBody.trim() } : {}),
      });
      setPrFormOpen(false);
      setPrTitle('');
      setPrBody('');
      if (res.url) {
        Alert.alert(tw('prCreated'), res.url, [
          { text: tc('close'), style: 'cancel' },
          { text: tc('open'), onPress: () => void openExternalLink(res.url!) },
        ]);
      } else {
        Alert.alert(tw('openPr'), tw('prCreated'));
      }
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tc('errorGeneric'));
    } finally {
      setCreatingPr(false);
    }
  };

  const handleSaveIsolation = async (patch: { network?: 'on' | 'off'; sandboxRuntime?: string | null }) => {
    if (isolationSaving || !isolation) return;
    setIsolationSaving(true);
    try {
      const saved = await workspace.saveIsolation(chatId, patch);
      setIsolation((prev) => ({ ...(prev ?? saved), ...saved }));
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tc('errorGeneric'));
    } finally {
      setIsolationSaving(false);
    }
  };

  // ── Recursive Worktree renderer ─────────────────────────────────────────────
  const renderWorktreeLevel = (dirPath: string, depth: number): React.ReactNode => {
    const state = wtDirs[dirPath];
    if (!state || state.status === 'loading') {
      return (
        <View style={[styles.centerPad, depth > 0 && { paddingVertical: 8 }]}>
          <DigbySpinner size={depth === 0 ? 28 : 18} />
        </View>
      );
    }
    if (state.status === 'error') {
      if (dirPath === '' && state.statusCode === 404) {
        return (
          <View style={{ paddingHorizontal: 12, paddingVertical: 10 }}>
            <Text style={[styles.emptyHint, { color: colors.textFaint, textAlign: 'left' }]}>{tw('worktreeEmptyHint')}</Text>
          </View>
        );
      }
      return (
        <View style={styles.emptyBlock}>
          <Text style={[styles.emptyHint, { color: colors.danger }]}>{tw('worktreeLoadFailed')}</Text>
          <Pressable
            onPress={() => void loadWorktreeDir(dirPath)}
            style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
          >
            <Text style={[styles.smallOutlineText, { color: colors.text }]}>{tc('retry')}</Text>
          </Pressable>
        </View>
      );
    }

    const sorted = sortWorktreeEntries(state.entries, wtSort);
    if (sorted.length === 0 && dirPath === '') {
      return (
        <View style={{ paddingHorizontal: 12, paddingVertical: 10 }}>
          <Text style={[styles.emptyHint, { color: colors.textFaint, textAlign: 'left' }]}>{tw('worktreeEmpty')}</Text>
        </View>
      );
    }

    return sorted.map((entry) => {
      const indent = depth * 14;
      const isDir = entry.type === 'dir';
      const isOpen = !!wtExpanded[entry.path];
      const badgeColor =
        entry.status === 'M'
          ? colors.warning
          : entry.status === 'A'
            ? colors.success
            : entry.status === 'D'
              ? colors.danger
              : colors.textFaint;

      return (
        <View key={entry.path}>
          <Pressable
            onPress={() => {
              if (isDir) toggleWorktreeDir(entry.path);
              else void openWorktreeFile(entry);
            }}
            disabled={!isDir && entry.status === 'D'}
            style={({ pressed }) => [
              styles.treeRow,
              { paddingLeft: 10 + indent, backgroundColor: pressed ? colors.hover : 'transparent' },
              entry.status === 'D' && { opacity: 0.45 },
            ]}
            accessibilityRole="button"
          >
            {isDir ? (
              <>
                {isOpen ? (
                  <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
                ) : (
                  <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
                )}
                {isOpen ? (
                  <FolderOpen size={15} color={colors.textMuted} strokeWidth={1.75} />
                ) : (
                  <Folder size={15} color={colors.textMuted} strokeWidth={1.75} />
                )}
              </>
            ) : (
              <>
                <View style={{ width: 13 }} />
                {entry.isSecret ? (
                  <Lock size={14} color={colors.textFaint} strokeWidth={1.75} />
                ) : (
                  <FileCode2 size={14.5} color={colors.textFaint} strokeWidth={1.75} />
                )}
              </>
            )}
            <Text style={[styles.treeName, { color: colors.text }]} numberOfLines={1}>
              {entry.name}
            </Text>
            {!isDir && typeof entry.size === 'number' ? (
              <Text style={[styles.treeSize, { color: colors.textFaint }]}>{formatBytes(entry.size)}</Text>
            ) : null}
            {entry.status ? (
              <View style={[styles.gitBadge, { borderColor: badgeColor }]}>
                <Text style={[styles.gitBadgeText, { color: badgeColor }]}>{entry.status}</Text>
              </View>
            ) : null}
          </Pressable>
          {isDir && isOpen ? renderWorktreeLevel(entry.path, depth + 1) : null}
        </View>
      );
    });
  };

  const tabMeta = (id: WorkspaceTabId) => {
    const color = activeTab === id ? colors.text : colors.textFaint;
    switch (id) {
      case 'overview':
        return { label: tw('tabOverview'), icon: <LayoutDashboard size={15} color={color} strokeWidth={1.75} /> };
      case 'files':
        return { label: tw('tabFiles'), icon: <Paperclip size={15} color={color} strokeWidth={1.75} /> };
      case 'schedules':
        return { label: tw('tabSchedules'), icon: <CalendarClock size={15} color={color} strokeWidth={1.75} /> };
      case 'browser':
        return { label: tw('tabBrowser'), icon: <Globe size={15} color={color} strokeWidth={1.75} /> };
      case 'settings':
        return { label: tw('tabSettings'), icon: <SlidersHorizontal size={15} color={color} strokeWidth={1.75} /> };
    }
  };

  if (!rendered) return null;

  return (
    <Modal
      visible={rendered}
      transparent
      animationType="none"
      onRequestClose={() => {
        if (preview) setPreview(null);
        else onClose();
      }}
      statusBarTranslucent
    >
      <View style={styles.root}>
        <Animated.View style={[styles.backdrop, { backgroundColor: colors.backdrop, opacity: fadeAnim }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel={tw('closePanel')} />
        </Animated.View>

        <Animated.View
          style={[
            styles.drawer,
            Platform.OS === 'ios' && {
              shadowColor: '#000000',
              shadowOpacity: dark ? 0.45 : 0.16,
              shadowRadius: 22,
              shadowOffset: { width: -6, height: 0 },
            },
            {
              width: drawerWidth,
              backgroundColor: colors.bg,
              borderLeftColor: colors.border,
              paddingTop: Math.max(insets.top, 12),
              paddingBottom: Math.max(insets.bottom, 12),
              paddingRight: insets.right,
              transform: [{ translateX: slideAnim }],
            },
          ]}
        >
          <KeyboardAvoidingView style={styles.flex} behavior="padding">
          {/* ── Top segmented icon-tab strip + close X (exact WorkspacePanel.tsx twin) ── */}
          <View style={[styles.topStrip, { borderBottomColor: colors.border }]}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={[styles.tabTrack, { backgroundColor: colors.hover }]}
            >
              {tabs.map((tabId) => {
                const selected = activeTab === tabId;
                const { label, icon } = tabMeta(tabId);
                return (
                  <Pressable
                    key={tabId}
                    onPress={() => {
                      setPreview(null);
                      setActiveTab(tabId);
                    }}
                    style={[
                      styles.tabPill,
                      selected && [styles.tabPillActive, { backgroundColor: colors.raised }],
                    ]}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    accessibilityLabel={label}
                  >
                    {icon}
                    {selected ? (
                      <Text style={[styles.tabLabel, { color: colors.text }]} numberOfLines={1}>
                        {label}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>

            <Pressable
              onPress={onClose}
              style={({ pressed }) => [styles.closeBtn, pressed && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              accessibilityLabel={tw('closePanel')}
              hitSlop={8}
            >
              <X size={18} color={colors.textFaint} strokeWidth={1.75} />
            </Pressable>
          </View>

          {/* ── Inline File / Canvas / Worktree Viewer overlay ── */}
          {preview || previewLoading ? (
            <View style={styles.flex}>
              <View style={[styles.previewHeader, { borderBottomColor: colors.border }]}>
                <Pressable
                  onPress={() => setPreview(null)}
                  style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                  accessibilityRole="button"
                >
                  <ChevronLeft size={18} color={colors.text} strokeWidth={2} />
                </Pressable>
                <View style={styles.previewTitleWrap}>
                  <Text style={[styles.previewTitle, { color: colors.text }]} numberOfLines={1}>
                    {preview?.title || tc('loading')}
                  </Text>
                  {preview?.subtitle ? (
                    <Text style={[styles.previewSub, { color: colors.textFaint }]} numberOfLines={1}>
                      {preview.subtitle}
                    </Text>
                  ) : null}
                </View>
                {preview ? (
                  <Pressable
                    onPress={async () => {
                      await Clipboard.setStringAsync(preview.content).catch(() => {});
                      void Haptics.selectionAsync().catch(() => {});
                      setPreviewCopied(true);
                      setTimeout(() => setPreviewCopied(false), 1600);
                    }}
                    style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                    accessibilityRole="button"
                  >
                    {previewCopied ? (
                      <Check size={16} color={colors.success} strokeWidth={2} />
                    ) : (
                      <Copy size={16} color={colors.textMuted} strokeWidth={1.75} />
                    )}
                  </Pressable>
                ) : null}
              </View>

              {previewLoading ? (
                <View style={styles.centerPad}>
                  <DigbySpinner size={36} />
                </View>
              ) : preview ? (
                <ScrollView contentContainerStyle={styles.previewScroll}>
                  {preview.truncated ? (
                    <Text style={[styles.truncatedBanner, { color: colors.warning, borderColor: colors.border }]}>
                      {tw('previewTruncated')}
                    </Text>
                  ) : null}
                  {preview.isMarkdown ? (
                    <EnrichedMarkdownText
                      key={dark ? 'pv-dark' : 'pv-light'}
                      markdown={preview.content}
                      flavor="github"
                      markdownStyle={markdownStyle}
                    />
                  ) : (
                    <Text selectable style={[styles.codeText, { color: colors.text }]}>
                      {preview.content}
                    </Text>
                  )}
                </ScrollView>
              ) : null}
            </View>
          ) : activeTab === 'overview' ? (
            /* ── OVERVIEW TAB (workspace / coding sessions) ── */
            <ScrollView contentContainerStyle={styles.tabScroll} keyboardShouldPersistTaps="handled">
              {overviewLoading && !overview ? (
                <View style={styles.centerPad}>
                  <DigbySpinner size={34} />
                </View>
              ) : (
                <>
                  <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                    {overview?.project?.name ? (
                      <Text style={[styles.overviewProject, { color: colors.text }]}>{overview.project.name}</Text>
                    ) : null}
                    <View style={styles.metaChipsRow}>
                      {overview?.branch ? (
                        <View style={[styles.metaChip, { backgroundColor: colors.hover }]}>
                          <GitBranch size={12.5} color={colors.textMuted} strokeWidth={1.75} />
                          <Text style={[styles.metaChipText, { color: colors.text }]} numberOfLines={1}>
                            {overview.branch}
                          </Text>
                        </View>
                      ) : null}
                      {overview?.model ? (
                        <View style={[styles.metaChip, { backgroundColor: colors.hover }]}>
                          <Text style={[styles.metaChipText, { color: colors.textMuted }]}>{overview.model}</Text>
                        </View>
                      ) : null}
                      {overview?.status ? (
                        <View style={[styles.metaChip, { backgroundColor: colors.hover }]}>
                          <Text style={[styles.metaChipText, { color: colors.textMuted }]}>{overview.status}</Text>
                        </View>
                      ) : null}
                    </View>
                    <Pressable
                      onPress={() => void handlePushBranch()}
                      disabled={pushingBranch}
                      style={({ pressed }) => [
                        styles.smallOutlineBtn,
                        { borderColor: colors.border, backgroundColor: pressed ? colors.hover : 'transparent', marginTop: 4 },
                      ]}
                    >
                      {pushingBranch ? (
                        <ActivityIndicator size="small" color={colors.textMuted} />
                      ) : (
                        <>
                          <Upload size={13.5} color={colors.textMuted} strokeWidth={1.75} />
                          <Text style={[styles.smallOutlineText, { color: colors.text }]}>{tw('overviewPushBranch')}</Text>
                        </>
                      )}
                    </Pressable>
                  </View>

                  {/* Goal */}
                  <View style={styles.sectionBlock}>
                    <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('overviewGoal')}</Text>
                    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                      <Text style={[styles.bodyText, { color: plan?.goal ? colors.text : colors.textFaint }]}>
                        {plan?.goal || tw('overviewNoGoal')}
                      </Text>
                    </View>
                  </View>

                  {/* Todos */}
                  <View style={styles.sectionBlock}>
                    <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('overviewTodos')}</Text>
                    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                      {(plan?.todos ?? []).map((todo) => (
                        <View key={todo.id} style={styles.todoRow}>
                          <Pressable onPress={() => void handleCycleTodo(todo)} hitSlop={6}>
                            {todo.status === 'done' ? (
                              <CheckCircle2 size={17} color={colors.success} strokeWidth={2} />
                            ) : todo.status === 'in_progress' ? (
                              <Clock size={17} color={colors.warning} strokeWidth={2} />
                            ) : (
                              <Circle size={17} color={colors.textFaint} strokeWidth={1.75} />
                            )}
                          </Pressable>
                          <Text
                            style={[
                              styles.todoText,
                              { color: todo.status === 'done' ? colors.textFaint : colors.text },
                              todo.status === 'done' && styles.strike,
                            ]}
                          >
                            {todo.text}
                          </Text>
                          <Pressable onPress={() => void handleDeleteTodo(todo.id)} hitSlop={6}>
                            <Trash2 size={14} color={colors.textFaint} strokeWidth={1.75} />
                          </Pressable>
                        </View>
                      ))}
                      <View style={styles.addTodoRow}>
                        <TextInput
                          value={newTodoText}
                          onChangeText={setNewTodoText}
                          placeholder={tw('overviewAddTodo')}
                          placeholderTextColor={colors.textFaint}
                          style={[styles.inlineInput, { color: colors.text, borderColor: colors.border }]}
                          returnKeyType="done"
                          onSubmitEditing={() => void handleAddTodo()}
                        />
                        <Pressable
                          onPress={() => void handleAddTodo()}
                          style={[styles.addTodoBtn, { backgroundColor: colors.send }]}
                        >
                          <Plus size={15} color={colors.sendInk} strokeWidth={2.2} />
                        </Pressable>
                      </View>
                    </View>
                  </View>
                </>
              )}
            </ScrollView>
          ) : activeTab === 'files' ? (
            /* ── UNIFIED FILES TAB (Phase 3: Chat files + collapsible Workspace files in one scroll) ── */
            <ScrollView style={styles.flex} contentContainerStyle={styles.tabScroll}>
              <View style={styles.tabHeadingRow}>
                <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('subtabFiles')}</Text>
                <Pressable
                  onPress={() => void loadFiles()}
                  style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                  hitSlop={4}
                >
                  <RefreshCw size={14} color={colors.textFaint} strokeWidth={1.75} />
                </Pressable>
              </View>

              {filesLoading && unifiedFiles.length === 0 ? (
                <View style={styles.centerPad}>
                  <DigbySpinner size={24} />
                </View>
              ) : filesError ? (
                <View style={styles.emptyBlock}>
                  <Text style={[styles.emptyHint, { color: colors.danger }]}>{tw('filesLoadFailed')}</Text>
                  <Pressable
                    onPress={() => void loadFiles()}
                    style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
                  >
                    <Text style={[styles.smallOutlineText, { color: colors.text }]}>{tc('retry')}</Text>
                  </Pressable>
                </View>
              ) : unifiedFiles.length === 0 ? (
                hasWorkspace ? (
                  <Text style={[styles.emptyHint, { color: colors.textFaint, textAlign: 'left', marginBottom: 8 }]}>
                    {tw('filesEmpty')}
                  </Text>
                ) : (
                  <View style={styles.emptyBlock}>
                    <Paperclip size={26} color={colors.textFaint} strokeWidth={1.5} />
                    <Text style={[styles.emptyTitle, { color: colors.text }]}>{tw('filesEmpty')}</Text>
                    <Text style={[styles.emptyHint, { color: colors.textFaint }]}>{tw('filesEmptyHint')}</Text>
                  </View>
                )
              ) : (
                <View style={{ gap: 4 }}>
                  {unifiedFiles.map((item) => {
                    // Guarded: mergeChatFiles falls back to 'Untitled' for a
                    // malformed upload/generated row; never call toLowerCase()
                    // on a non-string during render (ticket 441c71f6).
                    const lower = (typeof item.title === 'string' ? item.title : '').toLowerCase();
                    const mime = item.kind === 'upload' ? item.file.mimeType || '' : '';
                    const fmt = item.kind === 'generated' ? (item.file.format || '').toLowerCase() : '';
                    const kind = classifyMediaMime(mime);
                    const fileIcon =
                      kind === 'image' || /^(png|jpe?g|webp|gif|avif|heic)$/.test(fmt) || /\.(png|jpe?g|webp|gif|heic)$/.test(lower) ? (
                        <ImageIcon size={16} color="#0284C7" strokeWidth={1.75} />
                      ) : kind === 'video' || /^(mp4|mov|m4v|webm)$/.test(fmt) || /\.(mp4|mov|m4v|webm)$/.test(lower) ? (
                        <Film size={16} color="#7C3AED" strokeWidth={1.75} />
                      ) : kind === 'audio' || /^(mp3|wav|m4a|aac|ogg|opus|flac)$/.test(fmt) || /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/.test(lower) ? (
                        <Volume2 size={16} color="#0D9488" strokeWidth={1.75} />
                      ) : /^(csv|xlsx|xls)$/.test(fmt) || /\.(csv|xlsx|xls)$/.test(lower) ? (
                        <FileSpreadsheet size={16} color="#16A34A" strokeWidth={1.75} />
                      ) : item.kind === 'canvas' && item.canvas.type === 'code' ? (
                        <FileCode2 size={16} color="#2563EB" strokeWidth={1.75} />
                      ) : (
                        <FileText size={16} color={colors.textMuted} strokeWidth={1.75} />
                      );
                    return (
                      <Pressable
                        key={item.key}
                        onPress={() => void openUnifiedFile(item)}
                        style={({ pressed }) => [
                          styles.fileRow,
                          { backgroundColor: pressed ? colors.hover : colors.raised, borderColor: colors.border },
                        ]}
                        accessibilityRole="button"
                      >
                        {fileIcon}
                        <View style={styles.fileBody}>
                          <Text style={[styles.fileName, { color: colors.text }]} numberOfLines={1}>
                            {item.title}
                          </Text>
                          <Text style={[styles.fileMeta, { color: colors.textFaint }]} numberOfLines={1}>
                            {item.subtitle}
                          </Text>
                        </View>
                        <Pressable
                          onPress={() => deleteUnifiedFile(item)}
                          style={styles.iconBtn}
                          hitSlop={6}
                          accessibilityLabel={ts('deleteChat')}
                        >
                          <Trash2 size={14.5} color={colors.textFaint} strokeWidth={1.75} />
                        </Pressable>
                      </Pressable>
                    );
                  })}
                </View>
              )}

              {hasWorkspace ? (
                <View style={{ marginTop: 14, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: 10 }}>
                  <View style={[styles.tabHeadingRow, { marginBottom: 6 }]}>
                    <Pressable
                      onPress={() => setWorkspaceSectionOpen((v) => !v)}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: workspaceSectionOpen }}
                    >
                      {workspaceSectionOpen ? (
                        <ChevronDown size={14} color={colors.textFaint} strokeWidth={2} />
                      ) : (
                        <ChevronRight size={14} color={colors.textFaint} strokeWidth={2} />
                      )}
                      <Folder size={14} color={colors.textMuted} strokeWidth={1.75} />
                      <Text style={[styles.sectionLabel, { color: colors.text }]}>{tw('subtabWorktree')}</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => setWtSort((s) => (s === 'recent' ? 'name' : 'recent'))}
                      style={({ pressed }) => [styles.toolPill, pressed && { backgroundColor: colors.hover }]}
                      hitSlop={4}
                    >
                      {wtSort === 'recent' ? (
                        <Clock size={13} color={colors.textFaint} strokeWidth={1.75} />
                      ) : (
                        <ArrowDownAZ size={13} color={colors.textFaint} strokeWidth={1.75} />
                      )}
                      <Text style={[styles.toolPillText, { color: colors.textFaint }]}>
                        {wtSort === 'recent' ? tw('worktreeSortRecent') : tw('worktreeSortName')}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        const next = !wtShowIgnored;
                        setWtShowIgnored(next);
                        refreshWorktree(next);
                      }}
                      style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                      hitSlop={4}
                      accessibilityLabel={tw('worktreeShowIgnored')}
                    >
                      {wtShowIgnored ? (
                        <Eye size={14.5} color={colors.text} strokeWidth={1.75} />
                      ) : (
                        <EyeOff size={14.5} color={colors.textFaint} strokeWidth={1.75} />
                      )}
                    </Pressable>
                    <Pressable
                      onPress={() => refreshWorktree()}
                      style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                      hitSlop={4}
                    >
                      <RefreshCw size={14} color={colors.textFaint} strokeWidth={1.75} />
                    </Pressable>
                  </View>
                  {workspaceSectionOpen ? (
                    <View style={{ marginHorizontal: -10 }}>
                      {renderWorktreeLevel('', 0)}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </ScrollView>
          ) : activeTab === 'schedules' ? (
            /* ── SCHEDULES TAB ── */
            <ScrollView contentContainerStyle={styles.tabScroll}>
              <View style={styles.tabHeadingRow}>
                <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('tabSchedules')}</Text>
                <Pressable
                  onPress={() => void loadSchedules()}
                  style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                >
                  <RefreshCw size={14} color={colors.textFaint} strokeWidth={1.75} />
                </Pressable>
              </View>

              {schedules === null ? (
                <View style={styles.centerPad}>
                  <DigbySpinner size={30} />
                </View>
              ) : schedules.length === 0 ? (
                <View style={styles.emptyBlock}>
                  <CalendarClock size={26} color={colors.textFaint} strokeWidth={1.5} />
                  <Text style={[styles.emptyTitle, { color: colors.text }]}>{t('schedulesEmpty')}</Text>
                  <Text style={[styles.emptyHint, { color: colors.textFaint }]}>{tw('schedulesEmptyHint')}</Text>
                </View>
              ) : (
                <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                  {schedules.map((s, idx) => (
                    <View key={s.id}>
                      {idx > 0 ? <View style={[styles.divider, { backgroundColor: colors.border }]} /> : null}
                      <View style={styles.scheduleRow}>
                        <View style={styles.scheduleBody}>
                          <Text style={[styles.schedulePrompt, { color: colors.text }]} numberOfLines={3}>
                            {s.prompt}
                          </Text>
                          <Text style={[styles.scheduleMeta, { color: colors.textFaint }]}>
                            {s.enabled ? t('scheduleActive') : t('schedulePaused')}
                            {s.cronExpr ? ` · ${s.cronExpr}` : ''}
                          </Text>
                        </View>
                        <Switch
                          value={s.enabled}
                          onValueChange={(v) => void handleToggleSchedule(s, v)}
                          trackColor={{ true: colors.accent, false: colors.border }}
                        />
                        <Pressable onPress={() => handleDeleteSchedule(s)} style={styles.iconBtn} hitSlop={6}>
                          <Trash2 size={14.5} color={colors.textFaint} strokeWidth={1.75} />
                        </Pressable>
                      </View>
                    </View>
                  ))}
                </View>
              )}
            </ScrollView>
          ) : activeTab === 'browser' ? (
            /* ── BROWSER TAB (URL bar + interactive Cloud Browser frame & controls) ── */
            <View style={styles.flex}>
              <View style={[styles.browserBar, { borderBottomColor: colors.border }]}>
                <Globe size={14.5} color={colors.textFaint} strokeWidth={1.75} />
                <TextInput
                  value={browserUrlDraft}
                  onChangeText={setBrowserUrlDraft}
                  placeholder={tw('browserUrlPlaceholder')}
                  placeholderTextColor={colors.textFaint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  returnKeyType="go"
                  onSubmitEditing={() => {
                    const u = browserUrlDraft.trim();
                    if (!u) return;
                    const normalized = /^https?:\/\//i.test(u) ? u : `https://${u}`;
                    if (browserFrame || browserStatus?.url) void handleNavigateBrowser('goto', normalized);
                    else void handleOpenCloudBrowser(normalized);
                  }}
                  style={[styles.browserInput, { color: colors.text, backgroundColor: colors.hover }]}
                />
                {browserUrlDraft.trim() ? (
                  <Pressable
                    onPress={() => {
                      const u = browserUrlDraft.trim();
                      void openExternalLink(/^https?:\/\//i.test(u) ? u : `https://${u}`);
                    }}
                    style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                    hitSlop={4}
                  >
                    <ExternalLink size={14.5} color={colors.textFaint} strokeWidth={1.75} />
                  </Pressable>
                ) : null}
              </View>

              {browserStatus?.available ? (
                <View style={[styles.browserControls, { borderBottomColor: colors.border }]}>
                  <Pressable
                    onPress={() => void handleNavigateBrowser('back')}
                    disabled={browserBusy}
                    style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                  >
                    <ArrowLeft size={15} color={colors.textMuted} strokeWidth={1.75} />
                  </Pressable>
                  <Pressable
                    onPress={() => void handleNavigateBrowser('forward')}
                    disabled={browserBusy}
                    style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                  >
                    <ArrowRight size={15} color={colors.textMuted} strokeWidth={1.75} />
                  </Pressable>
                  <Pressable
                    onPress={() => void handleNavigateBrowser('reload')}
                    disabled={browserBusy}
                    style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                  >
                    <RefreshCw size={14} color={colors.textMuted} strokeWidth={1.75} />
                  </Pressable>
                  <View style={{ flex: 1 }} />
                  <Pressable
                    onPress={() => void handleRefreshBrowserFrame()}
                    disabled={browserBusy}
                    style={({ pressed }) => [styles.toolPill, pressed && { backgroundColor: colors.hover }]}
                  >
                    <Text style={[styles.toolPillText, { color: colors.textMuted }]}>{tw('browserRefreshFrame')}</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void handleResetBrowser()}
                    disabled={browserBusy}
                    style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                    accessibilityLabel={tw('browserReset')}
                  >
                    <RotateCcw size={14} color={colors.textFaint} strokeWidth={1.75} />
                  </Pressable>
                </View>
              ) : null}

              <ScrollView contentContainerStyle={styles.tabScroll}>
                {browserLoading ? (
                  <View style={styles.centerPad}>
                    <DigbySpinner size={30} />
                  </View>
                ) : browserFrame?.screenshotBase64 ? (
                  <View style={{ gap: 10 }}>
                    {browserStatus?.tabs && browserStatus.tabs.length > 1 ? (
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                        {browserStatus.tabs.map((tb) => (
                          <View
                            key={tb.index}
                            style={[
                              styles.browserTabPill,
                              {
                                borderColor: colors.border,
                                backgroundColor: tb.active ? colors.send : colors.raised,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 4,
                              },
                            ]}
                          >
                            <Pressable
                              onPress={() =>
                                void workspace
                                  .navigateBrowser({ action: 'switch_tab', tabIndex: tb.index })
                                  .then((r) => {
                                    if (r.frame) setBrowserFrame(r.frame);
                                    if (r.url) setBrowserUrlDraft(r.url);
                                    setBrowserStatus((prev) => (prev ? { ...prev, tabs: r.tabs ?? prev.tabs, url: r.url ?? prev.url } : prev));
                                  })
                                  .catch(() => {})
                              }
                              style={{ maxWidth: 126 }}
                            >
                              <Text
                                style={[styles.browserTabText, { color: tb.active ? colors.sendInk : colors.textMuted }]}
                                numberOfLines={1}
                              >
                                {tb.title || tb.url || `Tab ${tb.index + 1}`}
                              </Text>
                            </Pressable>
                            <Pressable
                              onPress={() => void handleCloseBrowserTab(tb.index)}
                              accessibilityLabel={tw('browserCloseTab')}
                              hitSlop={4}
                            >
                              <X size={11.5} color={tb.active ? colors.sendInk : colors.textFaint} strokeWidth={2} />
                            </Pressable>
                          </View>
                        ))}
                      </ScrollView>
                    ) : null}

                    <Pressable
                      onLayout={(e) => {
                        const { width, height } = e.nativeEvent.layout;
                        if (width > 0 && height > 0) setFrameBoxSize({ width, height });
                      }}
                      onPress={(e) => void handleBrowserFrameTap(e.nativeEvent.locationX, e.nativeEvent.locationY)}
                      disabled={browserBusy}
                      style={[styles.frameWrap, { borderColor: colors.border, backgroundColor: colors.surface }]}
                    >
                      <Image
                        source={{ uri: `data:${browserFrame.mime || 'image/jpeg'};base64,${browserFrame.screenshotBase64}` }}
                        style={styles.frameImage}
                        resizeMode="contain"
                        onLoad={(e) => {
                          const src = e.nativeEvent?.source;
                          if (src?.width && src?.height) setFrameNaturalSize({ width: src.width, height: src.height });
                        }}
                      />
                    </Pressable>

                    <Text style={[styles.browserTapHint, { color: colors.textFaint }]}>{tw('browserTapHint')}</Text>

                    <View style={styles.browserTypeRow}>
                      <TextInput
                        value={browserTypeDraft}
                        onChangeText={setBrowserTypeDraft}
                        placeholder={tw('browserTypePlaceholder')}
                        placeholderTextColor={colors.textFaint}
                        secureTextEntry={browserHideType}
                        autoCapitalize="none"
                        autoCorrect={false}
                        returnKeyType="send"
                        onSubmitEditing={() => void handleSendBrowserText()}
                        style={[styles.inlineInput, { borderColor: colors.border, color: colors.text, backgroundColor: colors.raised }]}
                      />
                      <Pressable
                        onPress={() => setBrowserHideType((v) => !v)}
                        style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                      >
                        {browserHideType ? (
                          <Eye size={15} color={colors.textMuted} strokeWidth={1.75} />
                        ) : (
                          <EyeOff size={15} color={colors.textMuted} strokeWidth={1.75} />
                        )}
                      </Pressable>
                      <Pressable
                        onPress={() => void handleSendBrowserText()}
                        disabled={browserBusy || !browserTypeDraft}
                        style={[styles.toolPill, { backgroundColor: colors.send, opacity: browserBusy || !browserTypeDraft ? 0.5 : 1 }]}
                      >
                        <Text style={[styles.toolPillText, { color: colors.sendInk }]}>{tw('browserSendText')}</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => void handleSendBrowserEnter()}
                        disabled={browserBusy}
                        style={[styles.toolPill, { borderWidth: 1, borderColor: colors.border }]}
                      >
                        <Text style={[styles.toolPillText, { color: colors.textMuted }]}>{tw('browserEnterKey')}</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : (
                  <View style={{ gap: 10 }}>
                    <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('browserOptionsTitle')}</Text>

                    {/* 1. Live In-App Agentic Browser (on-device WebKit/WebView) */}
                    {onOpenLiveBrowser ? (
                      <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                        <View style={styles.toggleRow}>
                          <Globe size={16} color={colors.text} strokeWidth={1.75} />
                          <View style={styles.toggleText}>
                            <Text style={[styles.toggleLabel, { color: colors.text }]}>{tw('browserLiveOpenNative')}</Text>
                            <Text style={[styles.toggleHint, { color: colors.textFaint }]}>{tw('browserNativeEmptyHint')}</Text>
                          </View>
                        </View>
                        <Pressable
                          onPress={() => {
                            const raw = browserUrlDraft.trim();
                            const target = raw ? (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`) : undefined;
                            onOpenLiveBrowser(target);
                          }}
                          style={[styles.primaryBtn, { backgroundColor: colors.send }]}
                        >
                          <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>
                            {tw('browserLiveOpenNative')}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                    {/* 2. Native System Browser Sheet (Face ID / Passkeys / Safari cookies) */}
                    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                      <View style={styles.toggleRow}>
                        <ExternalLink size={16} color={colors.text} strokeWidth={1.75} />
                        <View style={styles.toggleText}>
                          <Text style={[styles.toggleLabel, { color: colors.text }]}>{tw('browserNativeTitle')}</Text>
                          <Text style={[styles.toggleHint, { color: colors.textFaint }]}>{tw('browserNativeHint')}</Text>
                        </View>
                      </View>
                      <Pressable
                        onPress={() => {
                          const raw = browserUrlDraft.trim();
                          const target = raw
                            ? (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
                            : 'https://duckduckgo.com';
                          void openExternalLink(target);
                        }}
                        style={[styles.primaryBtn, { backgroundColor: colors.send }]}
                      >
                        <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>
                          {tw('browserNativeOpen')}
                        </Text>
                      </Pressable>
                    </View>

                    {/* 2. Persistent Cloud Browser */}
                    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                      <View style={styles.toggleRow}>
                        <Globe size={16} color={colors.text} strokeWidth={1.75} />
                        <View style={styles.toggleText}>
                          <Text style={[styles.toggleLabel, { color: colors.text }]}>{tw('browserCloudTitle')}</Text>
                          <Text style={[styles.toggleHint, { color: colors.textFaint }]}>
                            {browserStatus && !browserStatus.available ? tw('browserUnavailable') : tw('browserCloudHint')}
                          </Text>
                        </View>
                      </View>
                      {browserStatus?.available ? (
                        <Pressable
                          onPress={() => void handleOpenCloudBrowser(browserUrlDraft.trim() ? (/^https?:\/\//i.test(browserUrlDraft.trim()) ? browserUrlDraft.trim() : `https://${browserUrlDraft.trim()}`) : undefined)}
                          disabled={browserBusy}
                          style={[styles.primaryBtn, { backgroundColor: colors.hover, borderWidth: 1, borderColor: colors.border }]}
                        >
                          {browserBusy ? (
                            <ActivityIndicator size="small" color={colors.text} />
                          ) : (
                            <Text style={[styles.primaryBtnText, { color: colors.text }]}>
                              {tw('browserOpenCloud')}
                            </Text>
                          )}
                        </Pressable>
                      ) : null}
                    </View>

                    {/* 3. Digby for Mac Desktop Browser live presence */}
                    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                      <View style={styles.toggleRow}>
                        <View
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: 4,
                            backgroundColor: desktopBrowserStatus?.connected ? colors.success : colors.border,
                          }}
                        />
                        <View style={styles.toggleText}>
                          <Text style={[styles.toggleLabel, { color: colors.text }]}>{tw('browserMacDesktopTitle')}</Text>
                          <Text style={[styles.toggleHint, { color: colors.textFaint }]}>
                            {desktopBrowserStatus?.connected && desktopBrowserStatus.presence
                              ? tw('browserMacDesktopConnected', { version: desktopBrowserStatus.presence.version })
                              : tw('browserMacDesktopOffline')}
                          </Text>
                        </View>
                      </View>
                    </View>
                  </View>
                )}
              </ScrollView>
            </View>
          ) : (
            /* ── SETTINGS TAB (SessionSettingsSection + ChatCapabilitiesSection twin) ── */
            <ScrollView contentContainerStyle={styles.tabScroll} keyboardShouldPersistTaps="handled">
              {/* Chat actions: Attach a workspace (plain chats) + Autonomy grant editor */}
              <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                {!hasWorkspace ? (
                  <>
                    <Pressable
                      onPress={() => void handleAttachWorkspace()}
                      disabled={attachingWorkspace}
                      style={({ pressed }) => [styles.actionRow, pressed && { backgroundColor: colors.hover }]}
                    >
                      {attachingWorkspace ? (
                        <ActivityIndicator size="small" color={colors.textMuted} />
                      ) : (
                        <GitBranch size={15} color={colors.textMuted} strokeWidth={1.75} />
                      )}
                      <Text style={[styles.actionLabel, { color: colors.text }]}>{tw('attachWorkspace')}</Text>
                    </Pressable>
                    <View style={[styles.divider, { backgroundColor: colors.border }]} />
                  </>
                ) : null}

                <Pressable
                  onPress={() => setAutonomyOpen((v) => !v)}
                  style={({ pressed }) => [styles.actionRow, pressed && { backgroundColor: colors.hover }]}
                >
                  <ShieldCheck size={15} color={colors.textMuted} strokeWidth={1.75} />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.actionLabel, { color: colors.text }]}>{tw('autonomyTitle')}</Text>
                    <Text style={[styles.toggleHint, { color: colors.textFaint }]}>
                      {autonomyGrant && Array.isArray(autonomyGrant.allowedTools) && autonomyGrant.allowedTools.length > 0
                        ? tw('autonomyActiveCount', { count: autonomyGrant.allowedTools.length })
                        : tw('autonomyNone')}
                    </Text>
                  </View>
                  {autonomyOpen ? (
                    <ChevronDown size={15} color={colors.textFaint} />
                  ) : (
                    <ChevronRight size={15} color={colors.textFaint} />
                  )}
                </Pressable>

                {autonomyOpen ? (
                  <View style={{ gap: 8, paddingTop: 4 }}>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                      <Pressable
                        disabled={autonomySaving}
                        onPress={() => void handleSaveAutonomy([...STANDARD_AUTONOMY_TOOLS])}
                        style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
                      >
                        <Text style={[styles.smallOutlineText, { color: colors.text }]}>
                          {tw('autonomyGrantStandard')}
                        </Text>
                      </Pressable>
                      <Pressable
                        disabled={autonomySaving}
                        onPress={() => void handleSaveAutonomy([])}
                        style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
                      >
                        <Text style={[styles.smallOutlineText, { color: colors.danger }]}>
                          {tw('autonomyRevokeAll')}
                        </Text>
                      </Pressable>
                    </View>
                    {AUTONOMY_TOOLS.map((tool) => {
                      const on = autonomyToolsDraft.includes(tool.id);
                      return (
                        <View key={tool.id} style={styles.toggleRow}>
                          <Text style={[styles.bodyText, { flex: 1, color: colors.text }]}>{tool.label}</Text>
                          <Switch
                            value={on}
                            disabled={autonomySaving}
                            onValueChange={(v) => {
                              const next = v
                                ? [...new Set([...autonomyToolsDraft, tool.id])]
                                : autonomyToolsDraft.filter((x) => x !== tool.id);
                              setAutonomyToolsDraft(next);
                              void handleSaveAutonomy(next);
                            }}
                            trackColor={{ true: colors.accent, false: colors.border }}
                          />
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>

              {/* Title */}
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{t('chatTitleLabel')}</Text>
                <TextInput
                  value={titleDraft}
                  onChangeText={setTitleDraft}
                  style={[
                    styles.input,
                    { color: colors.text, borderColor: colors.border, backgroundColor: colors.raised },
                  ]}
                  placeholder={ts('newChat')}
                  placeholderTextColor={colors.textFaint}
                />
              </View>

              {/* Folder picker */}
              {visibleProjects.length > 0 ? (
                <View style={styles.sectionBlock}>
                  <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{t('folderLabel')}</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
                    <Pressable
                      onPress={() => setSelectedFolder(null)}
                      style={[
                        styles.folderChip,
                        {
                          borderColor: selectedFolder === null ? colors.accent : colors.border,
                          backgroundColor: selectedFolder === null ? colors.active : colors.raised,
                        },
                      ]}
                    >
                      <Text style={[styles.folderChipText, { color: colors.text }]}>{ts('noFolder')}</Text>
                    </Pressable>
                    {visibleProjects.map((p) => {
                      const active = selectedFolder === p.id;
                      return (
                        <Pressable
                          key={p.id}
                          onPress={() => setSelectedFolder(p.id)}
                          style={[
                            styles.folderChip,
                            {
                              borderColor: active ? colors.accent : colors.border,
                              backgroundColor: active ? colors.active : colors.raised,
                            },
                          ]}
                        >
                          <Folder size={13} color={colors.textMuted} strokeWidth={1.75} />
                          <Text style={[styles.folderChipText, { color: colors.text }]} numberOfLines={1}>
                            {p.name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                </View>
              ) : null}

              {/* Standing instructions */}
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{t('instructions')}</Text>
                <TextInput
                  value={promptDraft}
                  onChangeText={setPromptDraft}
                  placeholder={t('instructionsPlaceholder')}
                  placeholderTextColor={colors.textFaint}
                  multiline
                  style={[
                    styles.input,
                    styles.textarea,
                    { color: colors.text, borderColor: colors.border, backgroundColor: colors.raised },
                  ]}
                />
              </View>

              <Pressable
                onPress={() => void handleSaveSettings()}
                disabled={savingSettings}
                style={[styles.primaryBtn, { backgroundColor: colors.send, opacity: savingSettings ? 0.6 : 1 }]}
              >
                {savingSettings ? (
                  <ActivityIndicator size="small" color={colors.sendInk} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('saveChanges')}</Text>
                )}
              </Pressable>

              {/* F1 Chat Capabilities: Template · Let others reach · Watch inbox · Share with team · Background */}
              <FrontierChatCapabilities
                chatId={chatId}
                onOpenSchedules={() => setActiveTab('schedules')}
              />

              {/* Follow-up suggestions & Ghost mode */}
              <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                {!hasWorkspace ? (
                  <>
                    <View style={styles.toggleRow}>
                      <View style={styles.toggleText}>
                        <View style={styles.toggleTitleRow}>
                          <Ghost size={14.5} color={colors.textMuted} strokeWidth={1.75} />
                          <Text style={[styles.toggleLabel, { color: colors.text }]}>{t('ghostMode')}</Text>
                        </View>
                        <Text style={[styles.toggleHint, { color: colors.textFaint }]}>{t('ghostModeHint')}</Text>
                      </View>
                      <Switch
                        value={ghostDraft}
                        onValueChange={setGhostDraft}
                        trackColor={{ true: colors.accent, false: colors.border }}
                      />
                    </View>
                    <View style={[styles.divider, { backgroundColor: colors.border }]} />
                  </>
                ) : null}

                <View style={styles.toggleRow}>
                  <View style={styles.toggleText}>
                    <Text style={[styles.toggleLabel, { color: colors.text }]}>{t('followUps')}</Text>
                    <Text style={[styles.toggleHint, { color: colors.textFaint }]}>{t('followUpsHint')}</Text>
                  </View>
                  <Switch
                    value={followUpsDraft}
                    onValueChange={setFollowUpsDraft}
                    trackColor={{ true: colors.accent, false: colors.border }}
                  />
                </View>
              </View>

              {/* Workspace controls (coding / workspace-backed chats): Push · Open PR · Agent mode · Isolation */}
              {hasWorkspace ? (
                <>
                  <View style={styles.sectionBlock}>
                    <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('overviewBranch')}</Text>
                    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                      {overview?.branch ? (
                        <View style={styles.metaChipsRow}>
                          <View style={[styles.metaChip, { backgroundColor: colors.hover }]}>
                            <GitBranch size={12.5} color={colors.textMuted} strokeWidth={1.75} />
                            <Text style={[styles.metaChipText, { color: colors.text }]} numberOfLines={1}>
                              {overview.branch}
                            </Text>
                          </View>
                          {overview.model ? (
                            <View style={[styles.metaChip, { backgroundColor: colors.hover }]}>
                              <Text style={[styles.metaChipText, { color: colors.textMuted }]}>{overview.model}</Text>
                            </View>
                          ) : null}
                        </View>
                      ) : null}

                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                        <Pressable
                          onPress={() => void handlePushBranch()}
                          disabled={pushingBranch}
                          style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
                        >
                          {pushingBranch ? (
                            <ActivityIndicator size="small" color={colors.textMuted} />
                          ) : (
                            <>
                              <Upload size={13.5} color={colors.textMuted} strokeWidth={1.75} />
                              <Text style={[styles.smallOutlineText, { color: colors.text }]}>
                                {tw('overviewPushBranch')}
                              </Text>
                            </>
                          )}
                        </Pressable>

                        <Pressable
                          onPress={() => setPrFormOpen((v) => !v)}
                          style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
                        >
                          <GitBranch size={13.5} color={colors.textMuted} strokeWidth={1.75} />
                          <Text style={[styles.smallOutlineText, { color: colors.text }]}>{tw('openPr')}</Text>
                        </Pressable>
                      </View>

                      {prFormOpen ? (
                        <View style={{ gap: 6, marginTop: 4 }}>
                          <TextInput
                            value={prTitle}
                            onChangeText={setPrTitle}
                            placeholder={tw('prTitlePlaceholder')}
                            placeholderTextColor={colors.textFaint}
                            style={[styles.input, { color: colors.text, borderColor: colors.border }]}
                          />
                          <TextInput
                            value={prBody}
                            onChangeText={setPrBody}
                            placeholder={tw('prBodyPlaceholder')}
                            placeholderTextColor={colors.textFaint}
                            multiline
                            style={[
                              styles.input,
                              { minHeight: 60, textAlignVertical: 'top', color: colors.text, borderColor: colors.border },
                            ]}
                          />
                          <Pressable
                            onPress={() => void handleCreatePr()}
                            disabled={creatingPr}
                            style={[styles.primaryBtn, { backgroundColor: colors.send, opacity: creatingPr ? 0.6 : 1 }]}
                          >
                            {creatingPr ? (
                              <ActivityIndicator size="small" color={colors.sendInk} />
                            ) : (
                              <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{tw('prCreate')}</Text>
                            )}
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  </View>

                  <View style={styles.sectionBlock}>
                    <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('overviewAgentMode')}</Text>
                    <View style={[styles.segmentRow, { backgroundColor: colors.hover }]}>
                      {(['auto', 'plan', 'ask'] as CodingPermissionMode[]).map((m) => {
                        const active = (overview?.permissionMode ?? 'auto') === m;
                        return (
                          <Pressable
                            key={m}
                            onPress={() => void handleChangeAgentMode(m)}
                            style={[styles.segmentBtn, active && { backgroundColor: colors.raised }]}
                          >
                            <Text style={[styles.segmentText, { color: active ? colors.text : colors.textFaint }]}>
                              {m === 'auto'
                                ? tw('agentModeAuto')
                                : m === 'plan'
                                  ? tw('agentModePlan')
                                  : tw('agentModeAsk')}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    <Text style={[styles.toggleHint, { color: colors.textFaint }]}>
                      {(overview?.permissionMode ?? 'auto') === 'auto'
                        ? tw('agentModeAutoHint')
                        : overview?.permissionMode === 'plan'
                          ? tw('agentModePlanHint')
                          : tw('agentModeAskHint')}
                    </Text>
                  </View>

                  {isolation ? (
                    <View style={styles.sectionBlock}>
                      <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('isolationTitle')}</Text>
                      <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                        <View style={styles.toggleRow}>
                          <View style={styles.toggleText}>
                            <View style={styles.toggleTitleRow}>
                              <WifiOff size={14} color={colors.textMuted} strokeWidth={1.75} />
                              <Text style={[styles.toggleLabel, { color: colors.text }]}>
                                {isolation.network === 'off' ? tw('isolationNetworkOff') : tw('isolationNetworkOn')}
                              </Text>
                            </View>
                            <Text style={[styles.toggleHint, { color: colors.textFaint }]}>{tw('isolationHint')}</Text>
                          </View>
                          <Switch
                            value={isolation.network === 'off'}
                            disabled={isolationSaving}
                            onValueChange={(v) => void handleSaveIsolation({ network: v ? 'off' : 'on' })}
                            trackColor={{ true: colors.accent, false: colors.border }}
                          />
                        </View>
                        <View style={[styles.divider, { backgroundColor: colors.border }]} />
                        <View style={styles.toggleRow}>
                          <View style={styles.toggleText}>
                            <Text style={[styles.toggleLabel, { color: colors.text }]}>{tw('isolationSandbox')}</Text>
                          </View>
                          <Switch
                            value={!!isolation.sandboxRuntime}
                            disabled={
                              isolationSaving ||
                              (!isolation.sandboxRuntime &&
                                !isolation.sandboxRuntimes?.some((r) => r.id === 'runsc' && r.available !== false))
                            }
                            onValueChange={(v) => void handleSaveIsolation({ sandboxRuntime: v ? 'runsc' : null })}
                            trackColor={{ true: colors.accent, false: colors.border }}
                          />
                        </View>
                      </View>
                    </View>
                  ) : null}
                </>
              ) : null}

              {/* Share & Export */}
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{t('shareExportHeading')}</Text>
                <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                  {!hasWorkspace && !ghostMode ? (
                    <>
                      <View style={styles.toggleRow}>
                        <View style={styles.toggleText}>
                          <View style={styles.toggleTitleRow}>
                            <Link2 size={14.5} color={colors.textMuted} strokeWidth={1.75} />
                            <Text style={[styles.toggleLabel, { color: colors.text }]}>{t('shareLinkTitle')}</Text>
                          </View>
                          <Text style={[styles.toggleHint, { color: colors.textFaint }]}>
                            {shareStatus?.hasShareLink ? t('shareLinkActiveHint') : t('shareLinkInactiveHint')}
                          </Text>
                        </View>
                      </View>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
                        <Pressable
                          onPress={() => void handleCreateOrShareLink()}
                          disabled={shareBusy}
                          style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
                        >
                          {shareBusy ? (
                            <ActivityIndicator size="small" color={colors.textMuted} />
                          ) : (
                            <>
                              <Share2 size={13.5} color={colors.textMuted} strokeWidth={1.75} />
                              <Text style={[styles.smallOutlineText, { color: colors.text }]}>
                                {shareStatus?.hasShareLink ? t('shareCopyLink') : t('shareCreateLink')}
                              </Text>
                            </>
                          )}
                        </Pressable>
                        {shareStatus?.hasShareLink ? (
                          <Pressable
                            onPress={handleRevokeShareLink}
                            disabled={shareBusy}
                            style={[styles.smallOutlineBtn, { borderColor: colors.danger }]}
                          >
                            <Text style={[styles.smallOutlineText, { color: colors.danger }]}>
                              {t('revokeShareConfirm')}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                      <View style={[styles.divider, { backgroundColor: colors.border, marginVertical: 10 }]} />
                    </>
                  ) : null}

                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    <Pressable
                      onPress={() => void handleExportChat('md')}
                      disabled={!!exportingFormat}
                      style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
                    >
                      {exportingFormat === 'md' ? (
                        <ActivityIndicator size="small" color={colors.textMuted} />
                      ) : (
                        <>
                          <Download size={13.5} color={colors.textMuted} strokeWidth={1.75} />
                          <Text style={[styles.smallOutlineText, { color: colors.text }]}>{t('exportMarkdown')}</Text>
                        </>
                      )}
                    </Pressable>
                    <Pressable
                      onPress={() => void handleExportChat('json')}
                      disabled={!!exportingFormat}
                      style={[styles.smallOutlineBtn, { borderColor: colors.border }]}
                    >
                      {exportingFormat === 'json' ? (
                        <ActivityIndicator size="small" color={colors.textMuted} />
                      ) : (
                        <>
                          <Download size={13.5} color={colors.textMuted} strokeWidth={1.75} />
                          <Text style={[styles.smallOutlineText, { color: colors.text }]}>{t('exportJson')}</Text>
                        </>
                      )}
                    </Pressable>
                  </View>
                </View>
              </View>

              {/* Danger / management actions */}
              <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                <Pressable
                  onPress={() => {
                    onClose();
                    onReportLatest();
                  }}
                  style={({ pressed }) => [styles.actionRow, pressed && { backgroundColor: colors.hover }]}
                >
                  <Text style={[styles.actionLabel, { color: colors.textMuted }]}>{tChat('reportTitle')}</Text>
                </Pressable>
                <View style={[styles.divider, { backgroundColor: colors.border }]} />
                <Pressable
                  onPress={() => {
                    onClose();
                    void onArchive().catch(() => Alert.alert(tc('errorTitle'), ts('archiveFailed')));
                  }}
                  style={({ pressed }) => [styles.actionRow, pressed && { backgroundColor: colors.hover }]}
                >
                  <Archive size={15} color={colors.textMuted} strokeWidth={1.75} />
                  <Text style={[styles.actionLabel, { color: colors.text }]}>{ts('archiveChat')}</Text>
                </Pressable>
                <View style={[styles.divider, { backgroundColor: colors.border }]} />
                <Pressable
                  onPress={() => {
                    Alert.alert(ts('deleteChatTitle'), ts('deleteChatBody'), [
                      { text: tc('cancel'), style: 'cancel' },
                      {
                        text: ts('deleteChat'),
                        style: 'destructive',
                        onPress: () => {
                          onClose();
                          void onDelete().catch(() => Alert.alert(tc('errorTitle'), ts('deleteFailed')));
                        },
                      },
                    ]);
                  }}
                  style={({ pressed }) => [styles.actionRow, pressed && { backgroundColor: colors.hover }]}
                >
                  <Trash2 size={15} color={colors.danger} strokeWidth={1.75} />
                  <Text style={[styles.actionLabel, { color: colors.danger }]}>{ts('deleteChat')}</Text>
                </Pressable>
              </View>
            </ScrollView>
          )}
          </KeyboardAvoidingView>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, flexDirection: 'row', justifyContent: 'flex-end' },
  flex: { flex: 1 },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  drawer: {
    height: '100%',
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: 18,
    borderBottomLeftRadius: 18,
    overflow: 'hidden',
    flexDirection: 'column',
  },
  topStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tabTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    borderRadius: 999,
    padding: 3,
  },
  tabPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  tabPillActive: {
    paddingHorizontal: 11,
    shadowColor: '#000',
    shadowOpacity: 0.1,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  tabLabel: { fontSize: 12.5, fontWeight: '600' },
  closeBtn: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  subtabBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  subtabBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  subtabText: { fontSize: 12.5, fontWeight: '600' },
  toolPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 7,
    paddingHorizontal: 7,
    paddingVertical: 5,
  },
  toolPillText: { fontSize: 11.5, fontWeight: '500' },
  iconBtn: { width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  tabScroll: { padding: 14, gap: 14, paddingBottom: 32 },
  treeScroll: { paddingVertical: 8, paddingHorizontal: 4, paddingBottom: 32 },
  centerPad: { alignItems: 'center', justifyContent: 'center', paddingVertical: 32 },
  emptyBlock: { alignItems: 'center', justifyContent: 'center', paddingVertical: 36, paddingHorizontal: 20, gap: 8 },
  emptyTitle: { fontSize: 15, fontWeight: '600', textAlign: 'center' },
  emptyHint: { fontSize: 13, lineHeight: 19, textAlign: 'center' },
  smallOutlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 13,
    paddingVertical: 7,
    alignSelf: 'flex-start',
  },
  smallOutlineText: { fontSize: 12.5, fontWeight: '600' },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 11,
    paddingVertical: 10,
  },
  fileBody: { flex: 1, minWidth: 0, gap: 2 },
  fileName: { fontSize: 13.5, fontWeight: '500' },
  fileMeta: { fontSize: 11.5 },
  treeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingRight: 10,
    paddingVertical: 7,
    borderRadius: 8,
  },
  treeName: { flex: 1, fontSize: 13 },
  treeSize: { fontSize: 11, fontVariant: ['tabular-nums'] },
  gitBadge: { borderWidth: 1, borderRadius: 5, paddingHorizontal: 5, paddingVertical: 1 },
  gitBadgeText: { fontSize: 10, fontWeight: '700' },
  previewHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  previewTitleWrap: { flex: 1, minWidth: 0 },
  previewTitle: { fontSize: 14, fontWeight: '600' },
  previewSub: { fontSize: 11.5 },
  previewScroll: { padding: 14, paddingBottom: 32 },
  truncatedBanner: {
    fontSize: 12,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginBottom: 10,
  },
  codeText: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 12,
    lineHeight: 18,
  },
  tabHeadingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionBlock: { gap: 6 },
  sectionLabel: { fontSize: 11.5, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 12, gap: 10 },
  overviewProject: { fontSize: 15, fontWeight: '600' },
  metaChipsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  metaChip: { flexDirection: 'row', alignItems: 'center', gap: 5, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 4 },
  metaChipText: { fontSize: 12, fontWeight: '500' },
  bodyText: { fontSize: 13.5, lineHeight: 20 },
  todoRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  todoText: { flex: 1, fontSize: 13.5, lineHeight: 19 },
  strike: { textDecorationLine: 'line-through' },
  addTodoRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  inlineInput: { flex: 1, height: 34, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, fontSize: 13 },
  addTodoBtn: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  scheduleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  scheduleBody: { flex: 1, gap: 2 },
  schedulePrompt: { fontSize: 13.5, lineHeight: 18 },
  scheduleMeta: { fontSize: 11.5 },
  browserBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  browserInput: { flex: 1, height: 32, borderRadius: 999, paddingHorizontal: 12, fontSize: 12.5 },
  browserControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  browserTabPill: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5, maxWidth: 160 },
  browserTabText: { fontSize: 11.5, fontWeight: '500' },
  frameWrap: { borderWidth: 1, borderRadius: 12, overflow: 'hidden', aspectRatio: 16 / 10, width: '100%' },
  frameImage: { width: '100%', height: '100%' },
  browserTapHint: { fontSize: 11.5, textAlign: 'center' },
  browserTypeRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14.5 },
  textarea: { minHeight: 88, textAlignVertical: 'top' },
  chipRow: { gap: 8, paddingVertical: 2 },
  folderChip: { flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderRadius: 999, paddingHorizontal: 11, paddingVertical: 6 },
  folderChipText: { fontSize: 12.5, fontWeight: '500' },
  segmentRow: { flexDirection: 'row', borderRadius: 10, padding: 3, gap: 3 },
  segmentBtn: { flex: 1, borderRadius: 8, paddingVertical: 7, alignItems: 'center' },
  segmentText: { fontSize: 13, fontWeight: '600' },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  toggleText: { flex: 1, gap: 2 },
  toggleTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  toggleLabel: { fontSize: 14, fontWeight: '500' },
  toggleHint: { fontSize: 12, lineHeight: 16 },
  divider: { height: StyleSheet.hairlineWidth },
  primaryBtn: { borderRadius: 10, paddingVertical: 11, alignItems: 'center', justifyContent: 'center' },
  primaryBtnText: { fontSize: 14.5, fontWeight: '600' },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, paddingHorizontal: 4, borderRadius: 8 },
  actionLabel: { fontSize: 14, fontWeight: '500' },
});
