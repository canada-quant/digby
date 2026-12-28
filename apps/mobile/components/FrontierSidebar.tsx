/**
 * FrontierSidebar — exact Digby Frontier slide-over left rail (mirrors
 * frontend/app/digby/page.tsx AppRail):
 *   - Brand row: Digby propeller hat + "Digby" + close
 *   - Primary actions: New chat, Search, Needs your attention / Inbox (amber
 *     dot badge when waiting > 0)
 *   - Folders (Projects) nested tree with + New folder, expand/collapse
 *     (lazy-loads folder chats on expand), nested sub-sessions (`parentChatId` /
 *     `displayParentChatId`), shared badge, New chat in folder, Folder settings,
 *     New subfolder, Archive, Delete
 *   - Ungrouped Chats grouped by recency (Today / Yesterday / Previous 7 days /
 *     Older), nested child sub-sessions, status indicators (running, awaitingInput,
 *     schedule, workspace, ghost), Rename / Move to folder / Archive / Delete,
 *     Load more pagination
 *   - Archived collapsible section (lazy-loads archived folders & chats + Restore)
 *   - Polished sticky footer above bottom safe area: avatar + name/email (opens
 *     the account menu with Start from a template, Notes, Settings) + direct
 *     Settings gear icon
 *   - Zero nested `<Modal>`s inside the sidebar `<Modal>` (Rename, Move, Folder,
 *     and ActionSheet all render as in-modal overlays so iOS never drops or freezes
 *     modal presentations), plus post-dismiss queuing for Templates / Settings.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  Easing,
  Image,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Archive,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Ghost,
  MoreHorizontal,
  PanelLeft,
  RotateCcw,
  Search,
  Settings,
  SquarePen,
  X,
} from 'lucide-react-native';
import type {
  ChatSearchResult,
  CrossModelChat,
  FleetHiddenIds,
  Project,
  SharedProject,
  User,
} from '@digby/api';
import type { ChatDateBucket } from '../lib/chat-groups';
import {
  buildFolderTree,
  buildSidebarChatTree,
  folderBreadcrumbs,
  groupChatTreesByDate,
  type FolderNode,
  type SidebarChatNode,
} from '../lib/folder-tree';
import {
  buildAccountMenuSheet,
  buildChatMenuSheet,
  buildFolderMenuSheet,
  type ActionSheetConfig,
} from '../lib/action-sheet';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { ActionSheetModal } from './ActionSheetModal';
import { DIGBY_HAT_STATIC, DigbySpinner } from './DigbySpinner';

export interface FrontierSidebarProps {
  visible: boolean;
  onClose: () => void;
  user: User | null | undefined;
  displayNameOverride?: string;
  activeChatId: string | null;
  activeFolderId: string | null;
  ownedProjects: Project[];
  sharedProjects: SharedProject[];
  fleetHidden?: FleetHiddenIds | null;
  chats: CrossModelChat[];
  chatsLoading: boolean;
  hasMoreChats: boolean;
  loadingMoreChats: boolean;
  onLoadMoreChats: () => void;
  onExpandFolder?: (folderId: string) => void;
  loadingFolderIds?: ReadonlySet<string>;
  inboxWaiting: number;
  taskBoardBadgeCount?: number;
  onNewChat: (folderId?: string | null) => void;
  onOpenTemplates: () => void;
  onOpenTasks?: () => void;
  onOpenNotes: () => void;
  onOpenFiles?: () => void;
  onSelectChat: (chatId: string) => void;
  onRenameChat: (chatId: string, title: string) => Promise<void>;
  onMoveChat: (chatId: string, projectId: string | null) => Promise<void>;
  onArchiveChat: (chatId: string) => Promise<void>;
  onDeleteChat: (chatId: string) => Promise<void>;
  onCreateFolder: (data: { name: string; systemPrompt?: string; parentId?: string | null }) => Promise<void>;
  onUpdateFolder: (id: string, data: { name?: string; systemPrompt?: string }) => Promise<void>;
  onArchiveFolder: (id: string) => Promise<void>;
  onDeleteFolder: (id: string) => Promise<void>;
  onLoadArchived: () => Promise<{ chats: CrossModelChat[]; folders: Project[] }>;
  onRestoreChat: (chatId: string) => Promise<void>;
  onRestoreFolder: (folderId: string) => Promise<void>;
  onSearchChats: (q: string) => Promise<ChatSearchResult[]>;
  onOpenInbox: () => void;
  onOpenSettings: () => void;
}

export function FrontierSidebar({
  visible,
  onClose,
  user,
  displayNameOverride,
  activeChatId,
  activeFolderId,
  ownedProjects,
  sharedProjects,
  fleetHidden,
  chats,
  chatsLoading,
  hasMoreChats,
  loadingMoreChats,
  onLoadMoreChats,
  onExpandFolder,
  loadingFolderIds,
  inboxWaiting,
  taskBoardBadgeCount = 0,
  onNewChat,
  onOpenTemplates,
  onOpenTasks,
  onOpenNotes,
  onOpenFiles,
  onSelectChat,
  onRenameChat,
  onMoveChat,
  onArchiveChat,
  onDeleteChat,
  onCreateFolder,
  onUpdateFolder,
  onArchiveFolder,
  onDeleteFolder,
  onLoadArchived,
  onRestoreChat,
  onRestoreFolder,
  onSearchChats,
  onOpenInbox,
  onOpenSettings,
}: FrontierSidebarProps) {
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  // Full-screen left sidebar on phones (matching Claude/ChatGPT/Gemini mobile apps);
  // wide calm rail on tablets (>= 768pt).
  const isPhone = windowWidth < 768;
  const drawerWidth = isPhone ? windowWidth : Math.min(420, Math.round(windowWidth * 0.48));
  const drawerWidthRef = useRef(drawerWidth);
  drawerWidthRef.current = drawerWidth;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const t = useT('sidebar');
  const tc = useT('common');

  const [rendered, setRendered] = useState(visible);
  const renderedRef = useRef(visible);
  const slideAnim = useRef(new Animated.Value(visible ? 0 : -drawerWidth)).current;
  const fadeAnim = useRef(new Animated.Value(visible ? 1 : 0)).current;
  const pendingAfterCloseRef = useRef<(() => void) | null>(null);
  const dismissFallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasOverlayOpenRef = useRef(false);

  const drawerPanResponder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_evt, g) =>
        !hasOverlayOpenRef.current && g.dx < -12 && Math.abs(g.dx) > Math.abs(g.dy) * 1.4,
      onPanResponderMove: (_evt, g) => {
        if (g.dx <= 0) {
          slideAnim.setValue(g.dx);
          fadeAnim.setValue(Math.max(0, 1 + g.dx / Math.max(1, drawerWidthRef.current)));
        }
      },
      onPanResponderRelease: (_evt, g) => {
        const w = Math.max(1, drawerWidthRef.current);
        if (g.dx < -w * 0.25 || g.vx < -0.45) {
          onCloseRef.current();
        } else {
          Animated.parallel([
            Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, bounciness: 0 }),
            Animated.timing(fadeAnim, { toValue: 1, duration: 140, useNativeDriver: true }),
          ]).start();
        }
      },
      onPanResponderTerminate: () => {
        Animated.parallel([
          Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, bounciness: 0 }),
          Animated.timing(fadeAnim, { toValue: 1, duration: 140, useNativeDriver: true }),
        ]).start();
      },
    })
  ).current;

  const flushAfterClose = useCallback(() => {
    if (dismissFallbackRef.current) {
      clearTimeout(dismissFallbackRef.current);
      dismissFallbackRef.current = null;
    }
    const fn = pendingAfterCloseRef.current;
    pendingAfterCloseRef.current = null;
    if (fn) fn();
  }, []);

  useEffect(() => {
    return () => {
      if (dismissFallbackRef.current) {
        clearTimeout(dismissFallbackRef.current);
        dismissFallbackRef.current = null;
      }
    };
  }, []);

  const closeThen = useCallback(
    (action: () => void) => {
      pendingAfterCloseRef.current = action;
      onClose();
    },
    [onClose]
  );

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ChatSearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [foldersCollapsed, setFoldersCollapsed] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [collapsedParents, setCollapsedParents] = useState<Record<string, boolean>>({});

  // Archived section (lazy loaded on expand)
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [archivedData, setArchivedData] = useState<{ chats: CrossModelChat[]; folders: Project[] } | null>(null);

  // In-modal overlays (never nested native <Modal>s inside iOS Modal)
  const [actionSheet, setActionSheet] = useState<ActionSheetConfig | null>(null);
  const [renameTarget, setRenameTarget] = useState<CrossModelChat | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);

  const [moveTarget, setMoveTarget] = useState<CrossModelChat | null>(null);
  const [moving, setMoving] = useState(false);

  const [folderDialog, setFolderDialog] = useState<{
    mode: 'create' | 'edit';
    folder?: Project;
    parentId?: string | null;
  } | null>(null);
  const [folderName, setFolderName] = useState('');
  const [folderInstructions, setFolderInstructions] = useState('');
  const [savingFolder, setSavingFolder] = useState(false);
  hasOverlayOpenRef.current = !!(actionSheet || renameTarget || moveTarget || folderDialog);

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
          toValue: -drawerWidth,
          duration: 190,
          easing: Easing.in(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(fadeAnim, { toValue: 0, duration: 180, useNativeDriver: true }),
      ]).start(({ finished }) => {
        if (finished) {
          renderedRef.current = false;
          setRendered(false);
          setActionSheet(null);
          setRenameTarget(null);
          setMoveTarget(null);
          setFolderDialog(null);
          setSearchOpen(false);
          setSearchQuery('');
          setSearchResults(null);
          if (Platform.OS !== 'ios') {
            flushAfterClose();
          } else if (pendingAfterCloseRef.current) {
            dismissFallbackRef.current = setTimeout(flushAfterClose, 320);
          }
        }
      });
    }
  }, [visible, drawerWidth, slideAnim, fadeAnim, flushAfterClose]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      onSearchChats(q)
        .then((res) => {
          if (!cancelled) setSearchResults(res);
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 240);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, onSearchChats]);

  const { visibleProjects, tree, ungroupedChats } = useMemo(
    () => buildFolderTree(ownedProjects, sharedProjects, chats, fleetHidden),
    [ownedProjects, sharedProjects, chats, fleetHidden]
  );

  // Instant local search across loaded chats & folders from character 1,
  // merged with remote search results at >= 2 chars.
  const trimmedSearch = searchQuery.trim();
  const localSearchMatches = useMemo(() => {
    if (!trimmedSearch) return [];
    const needle = trimmedSearch.toLowerCase();
    return chats
      .filter((c) => !c.archivedAt && (c.title || '').toLowerCase().includes(needle))
      .slice(0, 12);
  }, [chats, trimmedSearch]);

  // Build parent → sub-session → sub-spawn trees BEFORE bucketing by recency so
  // children never detach from parents across Today/Yesterday/Week/Older boundaries.
  const dateSections = useMemo(() => groupChatTreesByDate(ungroupedChats), [ungroupedChats]);

  // Auto-expand ancestor folders of the active chat so nested sessions inside a
  // folder are visible immediately when opening the sidebar.
  useEffect(() => {
    if (!visible || !activeChatId) return;
    const active = chats.find((c) => c.id === activeChatId);
    if (!active?.projectId) return;
    const chain = folderBreadcrumbs(active.projectId, visibleProjects);
    if (chain.length === 0) return;
    setExpandedFolders((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const p of chain) {
        if (!next[p.id]) {
          next[p.id] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    onExpandFolder?.(active.projectId);
  }, [visible, activeChatId, chats, visibleProjects, onExpandFolder]);

  const bucketLabel = useCallback(
    (bucket: ChatDateBucket) => {
      switch (bucket) {
        case 'today':
          return t('groupToday');
        case 'yesterday':
          return t('groupYesterday');
        case 'week':
          return t('groupWeek');
        case 'older':
          return t('groupOlder');
      }
    },
    [t]
  );

  const toggleFolder = (id: string) => {
    setExpandedFolders((prev) => {
      const nextOpen = !prev[id];
      if (nextOpen) onExpandFolder?.(id);
      return { ...prev, [id]: nextOpen };
    });
  };

  const toggleParentGroup = (parentId: string, currentlyCollapsed: boolean) => {
    setCollapsedParents((prev) => ({ ...prev, [parentId]: !currentlyCollapsed }));
  };

  const openArchived = async () => {
    const next = !archivedOpen;
    setArchivedOpen(next);
    if (next) {
      setArchivedLoading(true);
      try {
        setArchivedData(await onLoadArchived());
      } catch {
        setArchivedData({ chats: [], folders: [] });
      } finally {
        setArchivedLoading(false);
      }
    }
  };

  const displayName =
    displayNameOverride?.trim() ||
    [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
    user?.email ||
    '';
  const initial = (displayName?.[0] || user?.email?.[0] || 'D').toUpperCase();

  const openAccountMenu = () => {
    setActionSheet(
      buildAccountMenuSheet({
        title: displayName || t('accountMenu'),
        isChild: user?.isChild === true,
        tasksBadge: taskBoardBadgeCount,
        labels: {
          startFromTemplate: t('startFromTemplate'),
          tasks: t('tasks'),
          notes: t('notes'),
          files: t('files'),
          settings: t('settings'),
        },
        handlers: {
          onOpenTemplates: () => closeThen(onOpenTemplates),
          onOpenTasks: onOpenTasks ? () => closeThen(onOpenTasks) : undefined,
          onOpenNotes: () => closeThen(onOpenNotes),
          onOpenFiles: onOpenFiles ? () => closeThen(onOpenFiles) : undefined,
          onOpenSettings: () => closeThen(onOpenSettings),
        },
      })
    );
  };

  const openChatMenu = (chat: CrossModelChat) => {
    setActionSheet(
      buildChatMenuSheet({
        title: chat.title || t('newChat'),
        canMove: visibleProjects.length > 0 || !!chat.projectId,
        labels: {
          rename: t('renameChat'),
          move: t('moveToFolder'),
          archive: t('archiveChat'),
          delete: t('deleteChat'),
        },
        handlers: {
          onRename: () => {
            setRenameTarget(chat);
            setRenameDraft(chat.title || '');
          },
          onMove: () => setMoveTarget(chat),
          onArchive: () => {
            void onArchiveChat(chat.id).catch(() => Alert.alert(tc('errorTitle'), t('archiveFailed')));
          },
          onDelete: () => {
            Alert.alert(t('deleteChatTitle'), t('deleteChatBody'), [
              { text: tc('cancel'), style: 'cancel' },
              {
                text: t('deleteChat'),
                style: 'destructive',
                onPress: () => void onDeleteChat(chat.id).catch(() => Alert.alert(tc('errorTitle'), t('deleteFailed'))),
              },
            ]);
          },
        },
      })
    );
  };

  const openFolderMenu = (folder: Project) => {
    setActionSheet(
      buildFolderMenuSheet({
        title: folder.name,
        isShared: !!folder.isSharedFolder,
        labels: {
          newChat: t('newChatInFolder'),
          settings: t('folderSettings'),
          newSubfolder: t('newSubfolder'),
          archive: t('archiveChat'),
          delete: t('deleteChat'),
        },
        handlers: {
          onNewChat: () => {
            onClose();
            onNewChat(folder.id);
          },
          onSettings: () => {
            setFolderName(folder.name);
            setFolderInstructions(folder.systemPrompt ?? '');
            setFolderDialog({ mode: 'edit', folder });
          },
          onNewSubfolder: () => {
            setFolderName('');
            setFolderInstructions('');
            setFolderDialog({ mode: 'create', parentId: folder.id });
          },
          onArchive: () => {
            void onArchiveFolder(folder.id).catch(() => Alert.alert(tc('errorTitle'), t('folderArchiveFailed')));
          },
          onDelete: () => {
            Alert.alert(t('folderDeleteTitle'), t('folderDeleteBody'), [
              { text: tc('cancel'), style: 'cancel' },
              {
                text: t('deleteChat'),
                style: 'destructive',
                onPress: () =>
                  void onDeleteFolder(folder.id).catch(() => Alert.alert(tc('errorTitle'), t('folderDeleteFailed'))),
              },
            ]);
          },
        },
      })
    );
  };

  const submitRename = async () => {
    if (!renameTarget || renaming) return;
    const nextTitle = renameDraft.trim();
    if (!nextTitle) return;
    setRenaming(true);
    try {
      await onRenameChat(renameTarget.id, nextTitle);
      setRenameTarget(null);
    } catch {
      Alert.alert(tc('errorTitle'), t('renameFailed'));
    } finally {
      setRenaming(false);
    }
  };

  const submitFolderDialog = async () => {
    if (!folderDialog || savingFolder) return;
    const trimmed = folderName.trim();
    if (!trimmed) return;
    setSavingFolder(true);
    try {
      if (folderDialog.mode === 'create') {
        await onCreateFolder({
          name: trimmed,
          systemPrompt: folderInstructions.trim() || undefined,
          parentId: folderDialog.parentId ?? null,
        });
      } else if (folderDialog.folder) {
        await onUpdateFolder(folderDialog.folder.id, {
          name: trimmed,
          systemPrompt: folderInstructions.trim(),
        });
      }
      setFolderDialog(null);
    } catch {
      Alert.alert(
        tc('errorTitle'),
        folderDialog.mode === 'create' ? t('folderCreateFailed') : t('folderUpdateFailed')
      );
    } finally {
      setSavingFolder(false);
    }
  };

  const handleMoveSelect = async (projectId: string | null) => {
    if (!moveTarget || moving) return;
    setMoving(true);
    try {
      await onMoveChat(moveTarget.id, projectId);
      setMoveTarget(null);
    } catch {
      Alert.alert(tc('errorTitle'), t('moveFailed'));
    } finally {
      setMoving(false);
    }
  };

  const renderChatRow = (
    chat: CrossModelChat,
    opts?: {
      indent?: number;
      isChild?: boolean;
      childCount?: number;
      childrenCollapsed?: boolean;
      onToggleChildren?: () => void;
    }
  ) => {
    const isActive = chat.id === activeChatId;
    const indent = opts?.indent ?? 0;
    const childCount = opts?.childCount ?? 0;
    return (
      <Pressable
        key={chat.id}
        onPress={() => {
          onClose();
          onSelectChat(chat.id);
        }}
        onLongPress={() => openChatMenu(chat)}
        style={({ pressed }) => [
          styles.chatRow,
          indent > 0 && { marginLeft: indent },
          opts?.isChild && { paddingLeft: 10 },
          {
            backgroundColor: isActive ? colors.active : pressed ? colors.hover : 'transparent',
          },
        ]}
        accessibilityRole="button"
        accessibilityState={{ selected: isActive }}
      >
        {childCount > 0 && opts?.onToggleChildren ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              opts.onToggleChildren?.();
            }}
            hitSlop={6}
            style={styles.childToggleBtn}
            accessibilityRole="button"
            accessibilityLabel={t('subSessions', { count: childCount })}
          >
            {opts.childrenCollapsed ? (
              <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
            ) : (
              <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
            )}
          </Pressable>
        ) : null}
        <Text
          style={[
            opts?.isChild ? styles.childChatTitle : styles.chatTitle,
            {
              color: opts?.isChild && !isActive ? colors.textMuted : colors.text,
              fontWeight: isActive ? '500' : '400',
            },
          ]}
          numberOfLines={1}
        >
          {chat.title || t('newChat')}
        </Text>
        {childCount > 0 && opts?.childrenCollapsed ? (
          <Text style={[styles.countPill, { color: colors.textFaint, backgroundColor: colors.hover }]}>
            {childCount}
          </Text>
        ) : null}
        {chat.ghostMode ? <Ghost size={12} color={colors.textFaint} strokeWidth={1.75} /> : null}
        {chat.hasActiveSchedule ? <CalendarClock size={12} color={colors.textFaint} strokeWidth={1.75} /> : null}
        {chat.awaitingInput ? (
          <View style={[styles.liveDot, { backgroundColor: colors.warning }]} />
        ) : chat.running ? (
          <View style={[styles.liveDot, { backgroundColor: colors.success }]} />
        ) : null}
        <Pressable
          onPress={(e) => {
            e.stopPropagation();
            openChatMenu(chat);
          }}
          hitSlop={8}
          style={styles.rowMenuBtn}
          accessibilityRole="button"
          accessibilityLabel={t('chatOptions')}
        >
          <MoreHorizontal size={15} color={colors.textFaint} strokeWidth={1.75} />
        </Pressable>
      </Pressable>
    );
  };

  const hasActiveDescendant = (node: SidebarChatNode): boolean =>
    node.children.some(
      (c) =>
        c.chat.id === activeChatId ||
        !!c.chat.running ||
        !!c.chat.awaitingInput ||
        hasActiveDescendant(c)
    );

  const renderChatTreeNode = (node: SidebarChatNode, depth = 0): React.ReactNode => {
    const childCount = node.descendantCount;
    const isChild = depth > 0;
    if (node.children.length === 0) {
      return renderChatRow(node.chat, { isChild });
    }
    const activeInside = hasActiveDescendant(node);
    const defaultCollapsed = !activeInside && childCount > 3;
    const explicit = collapsedParents[node.chat.id];
    const isCollapsed = explicit !== undefined ? explicit : defaultCollapsed;
    // Cap visual nesting step after depth 3 so deep sub-spawns keep readable titles on mobile.
    const branchMarginLeft = depth < 3 ? 12 : 4;

    return (
      <View key={node.chat.id}>
        {renderChatRow(node.chat, {
          isChild,
          childCount,
          childrenCollapsed: isCollapsed,
          onToggleChildren: () => toggleParentGroup(node.chat.id, isCollapsed),
        })}
        {!isCollapsed ? (
          <View
            style={[
              styles.childBranch,
              {
                marginLeft: branchMarginLeft,
                borderLeftColor: colors.border,
              },
            ]}
          >
            {node.children.map((child) => renderChatTreeNode(child, depth + 1))}
          </View>
        ) : null}
      </View>
    );
  };

  const renderFolderNode = (node: FolderNode, depth = 0) => {
    const p = node.project;
    const expanded = !!expandedFolders[p.id];
    const isActiveFolder = p.id === activeFolderId && !activeChatId;
    const isLoadingFolder = !!loadingFolderIds?.has(p.id);
    const indent = depth * 12;
    const folderChatRoots = buildSidebarChatTree(node.chats);
    const folderCount = Math.max(node.chats.length, p.chatCount ?? 0);

    return (
      <View key={p.id}>
        <Pressable
          onPress={() => toggleFolder(p.id)}
          onLongPress={() => openFolderMenu(p)}
          style={({ pressed }) => [
            styles.folderRow,
            indent > 0 && { marginLeft: indent },
            {
              backgroundColor: isActiveFolder ? colors.active : pressed ? colors.hover : 'transparent',
            },
          ]}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
        >
          {expanded ? (
            <ChevronDown size={14} color={colors.textFaint} strokeWidth={2} />
          ) : (
            <ChevronRight size={14} color={colors.textFaint} strokeWidth={2} />
          )}
          {expanded ? (
            <FolderOpen size={15} color={colors.textMuted} strokeWidth={1.75} />
          ) : (
            <Folder size={15} color={colors.textMuted} strokeWidth={1.75} />
          )}
          <Text style={[styles.folderName, { color: colors.text }]} numberOfLines={1}>
            {p.name}
          </Text>
          {p.isSharedFolder ? (
            <Text style={[styles.sharedTag, { color: colors.textFaint, borderColor: colors.border }]}>
              {t('sharedBadge')}
            </Text>
          ) : !expanded && folderCount > 0 ? (
            <Text style={[styles.folderCount, { color: colors.textFaint }]}>{folderCount}</Text>
          ) : null}
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              onClose();
              onNewChat(p.id);
            }}
            hitSlop={6}
            style={styles.rowMenuBtn}
            accessibilityRole="button"
            accessibilityLabel={t('newChatInFolder')}
          >
            <SquarePen size={13.5} color={colors.textFaint} strokeWidth={1.75} />
          </Pressable>
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              openFolderMenu(p);
            }}
            hitSlop={6}
            style={styles.rowMenuBtn}
            accessibilityRole="button"
            accessibilityLabel={t('folderSettings')}
          >
            <MoreHorizontal size={15} color={colors.textFaint} strokeWidth={1.75} />
          </Pressable>
        </Pressable>

        {expanded ? (
          <View
            style={[
              styles.folderChildren,
              {
                marginLeft: indent + 12,
                borderLeftColor: colors.border,
              },
            ]}
          >
            {node.children.map((child) => renderFolderNode(child, depth + 1))}
            {folderChatRoots.map((root) => renderChatTreeNode(root, 0))}
            {isLoadingFolder ? (
              <View style={styles.folderLoadingRow}>
                <DigbySpinner size={16} />
              </View>
            ) : folderChatRoots.length === 0 && node.children.length === 0 ? (
              <Text style={[styles.folderEmptyText, { color: colors.textFaint }]}>{t('folderEmpty')}</Text>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  if (!rendered) return null;

  return (
    <Modal
      visible={rendered}
      transparent
      animationType="none"
      onRequestClose={() => {
        if (renameTarget) setRenameTarget(null);
        else if (folderDialog) setFolderDialog(null);
        else if (moveTarget) setMoveTarget(null);
        else if (actionSheet) setActionSheet(null);
        else onClose();
      }}
      onDismiss={flushAfterClose}
      statusBarTranslucent
    >
      <View style={styles.root}>
        <Animated.View style={[styles.backdrop, { backgroundColor: colors.backdrop, opacity: fadeAnim }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel={t('closeSidebar')} />
        </Animated.View>

        <Animated.View
          {...drawerPanResponder.panHandlers}
          style={[
            styles.drawer,
            !isPhone && Platform.OS === 'ios' && {
              shadowColor: '#000000',
              shadowOpacity: dark ? 0.48 : 0.18,
              shadowRadius: 24,
              shadowOffset: { width: 6, height: 0 },
            },
            {
              width: drawerWidth,
              backgroundColor: colors.rail,
              borderRightWidth: isPhone ? 0 : StyleSheet.hairlineWidth,
              borderRightColor: colors.border,
              paddingTop: Math.max(insets.top + 6, 16),
              paddingLeft: insets.left,
              paddingRight: isPhone ? insets.right : 0,
              transform: [{ translateX: slideAnim }],
            },
          ]}
        >
          {/* Digby Frontier Brand Row (RailBrandRow twin: hat · serif "Digby" · collapse) */}
          <View style={styles.brandRow}>
            <Image
              source={DIGBY_HAT_STATIC}
              style={styles.brandHat}
              resizeMode="contain"
              accessibilityLabel={tc('appName')}
            />
            <Text style={[styles.brandName, { color: colors.text }]} numberOfLines={1}>
              {tc('appName')}
            </Text>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [styles.topIconBtn, pressed && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              accessibilityLabel={t('closeSidebar')}
              hitSlop={6}
            >
              <PanelLeft size={19} color={colors.textFaint} strokeWidth={1.75} />
            </Pressable>
          </View>

          {/* Primary actions (exact web Frontier rail: New chat · Search · dynamic attention queue only when > 0) */}
          <View style={styles.actionsBlock}>
            <Pressable
              onPress={() => {
                onClose();
                onNewChat(null);
              }}
              style={({ pressed }) => [styles.actionRow, { backgroundColor: pressed ? colors.hover : 'transparent' }]}
              accessibilityRole="button"
            >
              <SquarePen size={17} color={colors.text} strokeWidth={1.75} />
              <Text style={[styles.actionText, { color: colors.text, fontWeight: '500' }]}>{t('newChat')}</Text>
            </Pressable>

            {!user?.isChild ? (
              searchOpen ? (
                <View style={[styles.inlineSearchPill, { backgroundColor: colors.raised, borderColor: colors.borderStrong }]}>
                  <Search size={16} color={colors.textFaint} strokeWidth={1.75} />
                  <TextInput
                    autoFocus
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    placeholder={t('searchPlaceholder')}
                    placeholderTextColor={colors.textFaint}
                    style={[styles.searchInput, { color: colors.text }]}
                    returnKeyType="search"
                    accessibilityLabel={t('search')}
                  />
                  <Pressable
                    onPress={() => {
                      if (searchQuery) {
                        setSearchQuery('');
                        setSearchResults(null);
                      } else {
                        setSearchOpen(false);
                      }
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={tc('cancel')}
                  >
                    <X size={15} color={colors.textFaint} strokeWidth={2} />
                  </Pressable>
                </View>
              ) : (
                <Pressable
                  onPress={() => setSearchOpen(true)}
                  style={({ pressed }) => [styles.actionRow, { backgroundColor: pressed ? colors.hover : 'transparent' }]}
                  accessibilityRole="button"
                >
                  <Search size={17} color={colors.textMuted} strokeWidth={1.75} />
                  <Text style={[styles.actionText, { color: colors.textMuted }]}>{t('search')}</Text>
                </Pressable>
              )
            ) : null}

            {!user?.isChild && inboxWaiting > 0 ? (
              <Pressable
                onPress={() => closeThen(onOpenInbox)}
                style={({ pressed }) => [styles.actionRow, { backgroundColor: pressed ? colors.hover : 'transparent' }]}
                accessibilityRole="button"
              >
                <View style={[styles.warnDotHalo, { backgroundColor: colors.warningSoft }]}>
                  <View style={[styles.warnDotCore, { backgroundColor: colors.warning }]} />
                </View>
                <Text style={[styles.actionText, { color: colors.text, fontWeight: '500' }]}>
                  {t('needsAttention', { count: inboxWaiting })}
                </Text>
                <View style={[styles.badge, { backgroundColor: colors.warningSoft }]}>
                  <Text style={[styles.badgeText, { color: colors.warning }]}>
                    {inboxWaiting > 99 ? '99+' : inboxWaiting}
                  </Text>
                </View>
              </Pressable>
            ) : null}
          </View>

          {/* Scrollable middle: Instant + Remote Search hits OR Folders + Date-grouped Chats + Archived */}
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
            {trimmedSearch.length > 0 ? (
              <View style={styles.groupBlock}>
                {localSearchMatches.map((c) => renderChatRow(c))}
                {trimmedSearch.length >= 2 && searching ? (
                  <View style={styles.centeredRow}>
                    <DigbySpinner size={22} />
                  </View>
                ) : searchResults && searchResults.length > 0 ? (
                  searchResults
                    .filter((hit) => !localSearchMatches.some((m) => m.id === hit.chatId))
                    .map((hit) => (
                      <Pressable
                        key={`${hit.chatId}-${hit.matchedAt}`}
                        onPress={() => {
                          onClose();
                          onSelectChat(hit.chatId);
                        }}
                        style={({ pressed }) => [
                          styles.searchHit,
                          { backgroundColor: pressed ? colors.hover : 'transparent' },
                        ]}
                      >
                        <Text style={[styles.chatTitle, { color: colors.text }]} numberOfLines={1}>
                          {hit.chatTitle || t('newChat')}
                        </Text>
                        {hit.snippet ? (
                          <Text style={[styles.searchSnippet, { color: colors.textFaint }]} numberOfLines={2}>
                            {hit.snippet}
                          </Text>
                        ) : null}
                      </Pressable>
                    ))
                ) : localSearchMatches.length === 0 && !searching ? (
                  <Text style={[styles.emptyHint, { color: colors.textFaint }]}>{t('searchEmpty')}</Text>
                ) : null}
              </View>
            ) : (
              <>
                {/* ── FOLDERS / PROJECTS TREE ── */}
                <View style={styles.groupBlock}>
                  <View style={styles.sectionHeaderRow}>
                    <Pressable
                      onPress={() => setFoldersCollapsed((v) => !v)}
                      style={styles.sectionToggle}
                      accessibilityRole="button"
                    >
                      {foldersCollapsed ? (
                        <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
                      ) : (
                        <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
                      )}
                      <Text style={[styles.groupHeadingText, { color: colors.textFaint }]}>{t('foldersHeading')}</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        setFolderName('');
                        setFolderInstructions('');
                        setFolderDialog({ mode: 'create', parentId: null });
                      }}
                      style={({ pressed }) => [styles.sectionAddBtn, pressed && { backgroundColor: colors.hover }]}
                      accessibilityRole="button"
                      accessibilityLabel={t('newFolder')}
                      hitSlop={6}
                    >
                      <FolderPlus size={15} color={colors.textFaint} strokeWidth={1.75} />
                    </Pressable>
                  </View>

                  {!foldersCollapsed ? (
                    tree.length === 0 ? (
                      <Pressable
                        onPress={() => {
                          setFolderName('');
                          setFolderInstructions('');
                          setFolderDialog({ mode: 'create', parentId: null });
                        }}
                        style={({ pressed }) => [
                          styles.chatRow,
                          { backgroundColor: pressed ? colors.hover : 'transparent' },
                        ]}
                      >
                        <FolderPlus size={15} color={colors.textFaint} strokeWidth={1.75} />
                        <Text style={[styles.chatTitle, { color: colors.textFaint }]}>{t('newFolder')}</Text>
                      </Pressable>
                    ) : (
                      tree.map((node) => renderFolderNode(node, 0))
                    )
                  ) : null}
                </View>

                {/* ── UNGROUPED CHATS (parent-child trees grouped by recency) ── */}
                {chatsLoading && chats.length === 0 ? (
                  <View style={styles.centeredRow}>
                    <DigbySpinner size={28} />
                  </View>
                ) : (
                  dateSections.map((section) => (
                    <View key={section.key} style={styles.groupBlock}>
                      <Text style={[styles.groupHeading, { color: colors.textFaint }]}>
                        {bucketLabel(section.key)}
                      </Text>
                      {section.roots.map((root) => renderChatTreeNode(root, 0))}
                    </View>
                  ))
                )}

                {hasMoreChats ? (
                  <Pressable
                    onPress={onLoadMoreChats}
                    disabled={loadingMoreChats}
                    style={({ pressed }) => [styles.loadMoreBtn, pressed && { backgroundColor: colors.hover }]}
                  >
                    {loadingMoreChats ? (
                      <DigbySpinner size={20} />
                    ) : (
                      <Text style={[styles.loadMoreText, { color: colors.textFaint }]}>{tc('loadMore')}</Text>
                    )}
                  </Pressable>
                ) : null}

                {/* ── ARCHIVED SECTION (lazy expand + one-tap Restore) ── */}
                <View style={styles.groupBlock}>
                  <Pressable
                    onPress={() => void openArchived()}
                    style={({ pressed }) => [
                      styles.sectionToggleRow,
                      pressed && { backgroundColor: colors.hover },
                    ]}
                    accessibilityRole="button"
                  >
                    <Archive size={14} color={colors.textFaint} strokeWidth={1.75} />
                    <Text style={[styles.groupHeadingText, { color: colors.textFaint, flex: 1 }]}>
                      {t('archivedHeading')}
                    </Text>
                    {archivedOpen ? (
                      <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
                    ) : (
                      <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
                    )}
                  </Pressable>

                  {archivedOpen ? (
                    archivedLoading ? (
                      <View style={styles.centeredRow}>
                        <DigbySpinner size={22} />
                      </View>
                    ) : archivedData && (archivedData.folders.length > 0 || archivedData.chats.length > 0) ? (
                      <View style={{ gap: 2, marginTop: 4 }}>
                        {archivedData.folders.map((folder) => (
                          <View key={folder.id} style={styles.archivedRow}>
                            <Folder size={14} color={colors.textFaint} strokeWidth={1.75} />
                            <Text style={[styles.chatTitle, { color: colors.textMuted }]} numberOfLines={1}>
                              {folder.name}
                            </Text>
                            <Pressable
                              onPress={async () => {
                                try {
                                  await onRestoreFolder(folder.id);
                                  setArchivedData((prev) =>
                                    prev ? { ...prev, folders: prev.folders.filter((f) => f.id !== folder.id) } : prev
                                  );
                                } catch {
                                  Alert.alert(tc('errorTitle'), t('restoreFailed'));
                                }
                              }}
                              hitSlop={6}
                              style={styles.restoreBtn}
                            >
                              <RotateCcw size={13} color={colors.textMuted} strokeWidth={1.75} />
                            </Pressable>
                          </View>
                        ))}
                        {archivedData.chats.map((chat) => (
                          <View key={chat.id} style={styles.archivedRow}>
                            <Text style={[styles.chatTitle, { color: colors.textMuted }]} numberOfLines={1}>
                              {chat.title || t('newChat')}
                            </Text>
                            <Pressable
                              onPress={async () => {
                                try {
                                  await onRestoreChat(chat.id);
                                  setArchivedData((prev) =>
                                    prev ? { ...prev, chats: prev.chats.filter((c) => c.id !== chat.id) } : prev
                                  );
                                } catch {
                                  Alert.alert(tc('errorTitle'), t('restoreFailed'));
                                }
                              }}
                              hitSlop={6}
                              style={styles.restoreBtn}
                            >
                              <RotateCcw size={13} color={colors.textMuted} strokeWidth={1.75} />
                            </Pressable>
                          </View>
                        ))}
                      </View>
                    ) : (
                      <Text style={[styles.emptyHint, { color: colors.textFaint, paddingVertical: 8 }]}>
                        {t('archivedEmpty')}
                      </Text>
                    )
                  ) : null}
                </View>
              </>
            )}
          </ScrollView>

          {/* Polished sticky user / account menu footer above the bottom safe area */}
          <View
            style={[
              styles.footerWrap,
              {
                borderTopColor: colors.border,
                backgroundColor: colors.rail,
                paddingBottom: Math.max(insets.bottom, 10),
              },
            ]}
          >
            <View style={styles.footerRow}>
              <Pressable
                onPress={openAccountMenu}
                style={({ pressed }) => [
                  styles.footerBtn,
                  { backgroundColor: pressed ? colors.hover : 'transparent' },
                ]}
                accessibilityRole="button"
                accessibilityLabel={t('accountMenu')}
              >
                <View style={[styles.avatar, { backgroundColor: colors.send }]}>
                  <Text style={[styles.avatarText, { color: colors.sendInk }]}>{initial}</Text>
                </View>
                <View style={styles.footerInfo}>
                  <Text style={[styles.footerName, { color: colors.text }]} numberOfLines={1}>
                    {displayName}
                  </Text>
                  {user?.email && displayName !== user.email ? (
                    <Text style={[styles.footerEmail, { color: colors.textFaint }]} numberOfLines={1}>
                      {user.email}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
              <Pressable
                onPress={() => closeThen(onOpenSettings)}
                style={({ pressed }) => [
                  styles.footerSettingsBtn,
                  { backgroundColor: pressed ? colors.hover : 'transparent' },
                ]}
                accessibilityRole="button"
                accessibilityLabel={t('settings')}
                hitSlop={6}
              >
                <Settings size={17} color={colors.textFaint} strokeWidth={1.75} />
              </Pressable>
            </View>
          </View>
        </Animated.View>

        {/* Chat & folder action sheet (inModal overlay — no nested Modal) */}
        <ActionSheetModal
          visible={!!actionSheet}
          title={actionSheet?.title}
          message={actionSheet?.message}
          options={actionSheet?.options ?? []}
          onClose={() => setActionSheet(null)}
          inModal
        />

        {/* Rename chat dialog (inModal overlay — avoids broken iOS nested Modal) */}
        {renameTarget ? (
          <View style={styles.overlayLayer}>
            <Pressable
              style={[styles.overlayBackdrop, { backgroundColor: colors.backdrop }]}
              onPress={() => setRenameTarget(null)}
            />
            <KeyboardAvoidingView style={styles.dialogCenter} behavior="padding" pointerEvents="box-none">
              <View style={[styles.dialogCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                <Text style={[styles.dialogTitle, { color: colors.text }]}>{t('renameTitle')}</Text>
                <TextInput
                  autoFocus
                  value={renameDraft}
                  onChangeText={setRenameDraft}
                  placeholder={t('renamePlaceholder')}
                  placeholderTextColor={colors.textFaint}
                  style={[styles.dialogInput, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
                  onSubmitEditing={() => void submitRename()}
                  returnKeyType="done"
                />
                <View style={styles.dialogActions}>
                  <Pressable onPress={() => setRenameTarget(null)} style={[styles.dialogBtn, { backgroundColor: colors.hover }]}>
                    <Text style={[styles.dialogBtnText, { color: colors.text }]}>{tc('cancel')}</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void submitRename()}
                    disabled={renaming || !renameDraft.trim()}
                    style={[styles.dialogBtn, { backgroundColor: colors.send, opacity: renaming || !renameDraft.trim() ? 0.5 : 1 }]}
                  >
                    <Text style={[styles.dialogBtnText, { color: colors.sendInk }]}>{tc('save')}</Text>
                  </Pressable>
                </View>
              </View>
            </KeyboardAvoidingView>
          </View>
        ) : null}

        {/* Create / Edit folder dialog (inModal overlay — avoids broken iOS nested Modal) */}
        {folderDialog ? (
          <View style={styles.overlayLayer}>
            <Pressable
              style={[styles.overlayBackdrop, { backgroundColor: colors.backdrop }]}
              onPress={() => setFolderDialog(null)}
            />
            <KeyboardAvoidingView style={styles.dialogCenter} behavior="padding" pointerEvents="box-none">
              <View style={[styles.dialogCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                <Text style={[styles.dialogTitle, { color: colors.text }]}>
                  {folderDialog.mode === 'edit'
                    ? t('folderSettings')
                    : folderDialog.parentId
                      ? t('newSubfolder')
                      : t('newFolder')}
                </Text>
                <TextInput
                  autoFocus
                  value={folderName}
                  onChangeText={setFolderName}
                  placeholder={t('folderNamePlaceholder')}
                  placeholderTextColor={colors.textFaint}
                  style={[styles.dialogInput, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
                />
                <TextInput
                  value={folderInstructions}
                  onChangeText={setFolderInstructions}
                  placeholder={t('folderInstructionsPlaceholder')}
                  placeholderTextColor={colors.textFaint}
                  multiline
                  style={[
                    styles.dialogInput,
                    styles.dialogTextarea,
                    { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg },
                  ]}
                />
                <View style={styles.dialogActions}>
                  <Pressable onPress={() => setFolderDialog(null)} style={[styles.dialogBtn, { backgroundColor: colors.hover }]}>
                    <Text style={[styles.dialogBtnText, { color: colors.text }]}>{tc('cancel')}</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void submitFolderDialog()}
                    disabled={savingFolder || !folderName.trim()}
                    style={[
                      styles.dialogBtn,
                      { backgroundColor: colors.send, opacity: savingFolder || !folderName.trim() ? 0.5 : 1 },
                    ]}
                  >
                    <Text style={[styles.dialogBtnText, { color: colors.sendInk }]}>{tc('save')}</Text>
                  </Pressable>
                </View>
              </View>
            </KeyboardAvoidingView>
          </View>
        ) : null}

        {/* Move chat to folder dialog (inModal overlay — avoids broken iOS nested Modal) */}
        {moveTarget ? (
          <View style={styles.overlayLayer}>
            <Pressable
              style={[styles.overlayBackdrop, { backgroundColor: colors.backdrop }]}
              onPress={() => setMoveTarget(null)}
            />
            <View style={styles.dialogCenter} pointerEvents="box-none">
              <View style={[styles.dialogCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                <Text style={[styles.dialogTitle, { color: colors.text }]}>{t('moveToFolder')}</Text>
                <ScrollView style={{ maxHeight: 280 }}>
                  <Pressable
                    disabled={moving}
                    onPress={() => void handleMoveSelect(null)}
                    style={({ pressed }) => [styles.moveOption, pressed && { backgroundColor: colors.hover }]}
                  >
                    <Text style={[styles.moveOptionText, { color: colors.text }]}>{t('noFolder')}</Text>
                  </Pressable>
                  {visibleProjects
                    .filter((p) => !p.isSharedFolder)
                    .map((p) => (
                      <Pressable
                        key={p.id}
                        disabled={moving}
                        onPress={() => void handleMoveSelect(p.id)}
                        style={({ pressed }) => [styles.moveOption, pressed && { backgroundColor: colors.hover }]}
                      >
                        <Folder size={15} color={colors.textMuted} strokeWidth={1.75} />
                        <Text style={[styles.moveOptionText, { color: colors.text }]} numberOfLines={1}>
                          {p.name}
                        </Text>
                      </Pressable>
                    ))}
                </ScrollView>
                <View style={styles.dialogActions}>
                  <Pressable onPress={() => setMoveTarget(null)} style={[styles.dialogBtn, { backgroundColor: colors.hover }]}>
                    <Text style={[styles.dialogBtnText, { color: colors.text }]}>{tc('cancel')}</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, flexDirection: 'row' },
  backdrop: { ...StyleSheet.absoluteFill },
  drawer: { height: '100%', flexDirection: 'column' },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 9, paddingLeft: 16, paddingRight: 10, height: 48 },
  brandHat: { width: 22, height: 22 },
  brandName: {
    flex: 1,
    fontFamily: Platform.OS === 'ios' ? 'Georgia' : 'serif',
    fontSize: 20,
    fontWeight: '400',
    letterSpacing: -0.2,
  },
  inlineSearchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: 11,
    paddingHorizontal: 11,
    marginHorizontal: 2,
    minHeight: 40,
  },
  warnDotHalo: {
    width: 17,
    height: 17,
    borderRadius: 8.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  warnDotCore: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  topIconBtn: { width: 38, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  actionsBlock: { paddingHorizontal: 10, paddingTop: 2, paddingBottom: 6, gap: 2 },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 11, minHeight: 40, borderRadius: 10 },
  actionText: { fontSize: 14.5, fontWeight: '400', flex: 1 },
  badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, minWidth: 22, alignItems: 'center' },
  badgeText: { fontSize: 11.5, fontWeight: '600', fontVariant: ['tabular-nums'] },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 7 },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 10, paddingBottom: 18 },
  groupBlock: { marginTop: 12, gap: 2 },
  sectionHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 8, paddingRight: 4, paddingBottom: 4 },
  sectionToggle: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingVertical: 4, flex: 1 },
  sectionToggleRow: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 10, paddingVertical: 9, borderRadius: 10 },
  sectionAddBtn: { width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  groupHeadingText: { fontSize: 12, fontWeight: '500', letterSpacing: 0.2 },
  groupHeading: { fontSize: 12, fontWeight: '500', paddingHorizontal: 12, paddingBottom: 4, letterSpacing: 0.2 },
  folderRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 8, paddingRight: 4, minHeight: 44, borderRadius: 11 },
  folderName: { flex: 1, fontSize: 15, fontWeight: '500' },
  folderCount: { fontSize: 12, fontVariant: ['tabular-nums'], paddingHorizontal: 2 },
  sharedTag: { fontSize: 10.5, borderWidth: StyleSheet.hairlineWidth, borderRadius: 6, paddingHorizontal: 5, paddingVertical: 1 },
  folderChildren: { borderLeftWidth: StyleSheet.hairlineWidth, paddingLeft: 6, marginTop: 1, marginBottom: 4, gap: 2 },
  folderLoadingRow: { paddingVertical: 8, paddingLeft: 10, alignItems: 'flex-start' },
  folderEmptyText: { fontSize: 13, paddingVertical: 6, paddingLeft: 10 },
  chatRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 4, minHeight: 44, borderRadius: 11 },
  childToggleBtn: { width: 20, height: 24, alignItems: 'center', justifyContent: 'center', marginLeft: -4 },
  childBranch: { borderLeftWidth: 1.5, paddingLeft: 4, marginTop: 1, marginBottom: 3, gap: 2 },
  chatTitle: { flex: 1, fontSize: 15 },
  childChatTitle: { flex: 1, fontSize: 14 },
  countPill: { fontSize: 11, fontWeight: '600', paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999, overflow: 'hidden', fontVariant: ['tabular-nums'] },
  liveDot: { width: 7, height: 7, borderRadius: 3.5 },
  rowMenuBtn: { width: 28, height: 28, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  archivedRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 4, minHeight: 34 },
  restoreBtn: { width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  searchHit: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 9, gap: 2 },
  searchSnippet: { fontSize: 12.5, lineHeight: 17 },
  emptyHint: { fontSize: 13, textAlign: 'center', paddingVertical: 16 },
  centeredRow: { alignItems: 'center', paddingVertical: 16 },
  loadMoreBtn: { alignItems: 'center', justifyContent: 'center', paddingVertical: 10, marginTop: 6, borderRadius: 9 },
  loadMoreText: { fontSize: 13, fontWeight: '500' },
  footerWrap: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8, paddingHorizontal: 8 },
  footerRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  footerBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, paddingVertical: 9, borderRadius: 12 },
  footerSettingsBtn: { width: 38, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  avatar: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontSize: 13.5, fontWeight: '600' },
  footerInfo: { flex: 1, minWidth: 0 },
  footerName: { fontSize: 14, fontWeight: '500' },
  footerEmail: { fontSize: 12 },
  overlayLayer: { ...StyleSheet.absoluteFill, zIndex: 60, elevation: 28 },
  overlayBackdrop: { ...StyleSheet.absoluteFill },
  dialogCenter: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  dialogCard: { width: '100%', maxWidth: 340, borderRadius: 18, borderWidth: 1, padding: 18, gap: 12 },
  dialogTitle: { fontSize: 17, fontWeight: '600' },
  dialogInput: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  dialogTextarea: { minHeight: 84, textAlignVertical: 'top' },
  dialogActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 4 },
  dialogBtn: { borderRadius: 10, paddingHorizontal: 16, paddingVertical: 10, minHeight: 40, justifyContent: 'center' },
  dialogBtnText: { fontSize: 14.5, fontWeight: '600' },
  moveOption: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 11, borderRadius: 10 },
  moveOptionText: { fontSize: 14.5, flex: 1 },
});
