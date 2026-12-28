/**
 * Pure action-sheet descriptors & menu builders (zero React Native imports so
 * Node's test runner exercises every menu without RN mocks).
 *
 * Android's native AlertDialog silently truncates `Alert.alert` at 3 buttons.
 * Chat menus (4–5 actions), folder menus (2–6 actions), report menus (10
 * reasons), and image-attachment pickers route through `ActionSheetModal`
 * instead so every option is reachable on both Android and iOS.
 */

import { REPORT_REASONS, type ReportReason } from '@digby/api';

export type ActionSheetIconName =
  | 'template'
  | 'tasks'
  | 'notes'
  | 'files'
  | 'settings';

export interface ActionSheetOption {
  /** Stable identifier for tests and React keys. */
  id?: string;
  label: string;
  icon?: ActionSheetIconName;
  /** Optional right-aligned badge pill (e.g. pending Task board count). */
  badge?: string | number;
  /** Renders a subtle extra group divider above this row. */
  separatorBefore?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  onPress: () => void;
}

export interface ActionSheetConfig {
  title?: string;
  message?: string;
  options: ActionSheetOption[];
  cancelLabel?: string;
}

export interface ChatMenuSpec {
  title: string;
  canMove: boolean;
  labels: {
    rename: string;
    move: string;
    archive: string;
    delete: string;
  };
  handlers: {
    onRename: () => void;
    onMove: () => void;
    onArchive: () => void;
    onDelete: () => void;
  };
}

export function buildChatMenuSheet(spec: ChatMenuSpec): ActionSheetConfig {
  const options: ActionSheetOption[] = [
    { id: 'rename', label: spec.labels.rename, onPress: spec.handlers.onRename },
  ];
  if (spec.canMove) {
    options.push({ id: 'move', label: spec.labels.move, onPress: spec.handlers.onMove });
  }
  options.push(
    { id: 'archive', label: spec.labels.archive, onPress: spec.handlers.onArchive },
    { id: 'delete', label: spec.labels.delete, destructive: true, onPress: spec.handlers.onDelete }
  );
  return { title: spec.title, options };
}

export interface FolderMenuSpec {
  title: string;
  isShared: boolean;
  labels: {
    newChat: string;
    settings: string;
    newSubfolder: string;
    archive: string;
    delete: string;
  };
  handlers: {
    onNewChat: () => void;
    onSettings: () => void;
    onNewSubfolder: () => void;
    onArchive: () => void;
    onDelete: () => void;
  };
}

export function buildFolderMenuSheet(spec: FolderMenuSpec): ActionSheetConfig {
  const options: ActionSheetOption[] = [
    { id: 'new-chat', label: spec.labels.newChat, onPress: spec.handlers.onNewChat },
  ];
  if (!spec.isShared) {
    options.push(
      { id: 'settings', label: spec.labels.settings, onPress: spec.handlers.onSettings },
      { id: 'new-subfolder', label: spec.labels.newSubfolder, onPress: spec.handlers.onNewSubfolder },
      { id: 'archive', label: spec.labels.archive, onPress: spec.handlers.onArchive },
      { id: 'delete', label: spec.labels.delete, destructive: true, onPress: spec.handlers.onDelete }
    );
  }
  return { title: spec.title, options };
}

export interface ReportMenuSpec {
  title: string;
  message: string;
  labelForReason: (reason: ReportReason) => string;
  onSelect: (reason: ReportReason) => void;
}

export function buildReportMenuSheet(spec: ReportMenuSpec): ActionSheetConfig {
  return {
    title: spec.title,
    message: spec.message,
    options: REPORT_REASONS.map((reason) => ({
      id: reason,
      label: spec.labelForReason(reason),
      onPress: () => spec.onSelect(reason),
    })),
  };
}

export interface AttachMenuSpec {
  title: string;
  labels: {
    photoLibrary: string;
    takePhoto: string;
    chooseFile?: string;
    attachNote?: string;
  };
  handlers: {
    onPhotoLibrary: () => void;
    onTakePhoto: () => void;
    onChooseFile?: () => void;
    onAttachNote?: () => void;
  };
}

export function buildAttachMenuSheet(spec: AttachMenuSpec): ActionSheetConfig {
  const options: ActionSheetOption[] = [
    { id: 'library', label: spec.labels.photoLibrary, onPress: spec.handlers.onPhotoLibrary },
    { id: 'camera', label: spec.labels.takePhoto, onPress: spec.handlers.onTakePhoto },
  ];
  if (spec.labels.chooseFile && spec.handlers.onChooseFile) {
    options.push({
      id: 'file',
      label: spec.labels.chooseFile,
      onPress: spec.handlers.onChooseFile,
    });
  }
  if (spec.labels.attachNote && spec.handlers.onAttachNote) {
    options.push({
      id: 'note',
      label: spec.labels.attachNote,
      onPress: spec.handlers.onAttachNote,
    });
  }
  return {
    title: spec.title,
    options,
  };
}

export interface AccountMenuSpec {
  title: string;
  isChild?: boolean;
  tasksBadge?: number;
  labels: {
    startFromTemplate: string;
    tasks?: string;
    notes: string;
    files?: string;
    settings: string;
  };
  handlers: {
    onOpenTemplates: () => void;
    onOpenTasks?: () => void;
    onOpenNotes: () => void;
    onOpenFiles?: () => void;
    onOpenSettings: () => void;
  };
}

export function buildAccountMenuSheet(spec: AccountMenuSpec): ActionSheetConfig {
  const options: ActionSheetOption[] = [
    {
      id: 'start-from-template',
      label: spec.labels.startFromTemplate,
      icon: 'template',
      onPress: spec.handlers.onOpenTemplates,
    },
  ];
  if (!spec.isChild) {
    if (spec.labels.tasks && spec.handlers.onOpenTasks) {
      options.push({
        id: 'tasks',
        label: spec.labels.tasks,
        icon: 'tasks',
        badge: spec.tasksBadge && spec.tasksBadge > 0 ? spec.tasksBadge : undefined,
        onPress: spec.handlers.onOpenTasks,
      });
    }
    options.push({
      id: 'notes',
      label: spec.labels.notes,
      icon: 'notes',
      onPress: spec.handlers.onOpenNotes,
    });
    if (spec.labels.files && spec.handlers.onOpenFiles) {
      options.push({
        id: 'files',
        label: spec.labels.files,
        icon: 'files',
        onPress: spec.handlers.onOpenFiles,
      });
    }
  }
  options.push({
    id: 'settings',
    label: spec.labels.settings,
    icon: 'settings',
    separatorBefore: !spec.isChild,
    onPress: spec.handlers.onOpenSettings,
  });
  return {
    title: spec.title,
    options,
  };
}
