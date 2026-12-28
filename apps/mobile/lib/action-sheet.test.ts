import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REPORT_REASONS } from '@digby/api';
import {
  buildAccountMenuSheet,
  buildAttachMenuSheet,
  buildChatMenuSheet,
  buildFolderMenuSheet,
  buildReportMenuSheet,
} from './action-sheet';

const readMobile = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

describe('ActionSheet menu builders (Android >3-button Alert.alert fix)', () => {
  it('chat menu preserves all 4 actions when move is available and marks Delete destructive', () => {
    const called: string[] = [];
    const sheet = buildChatMenuSheet({
      title: 'My chat',
      canMove: true,
      labels: { rename: 'Rename', move: 'Move to folder', archive: 'Archive', delete: 'Delete' },
      handlers: {
        onRename: () => called.push('rename'),
        onMove: () => called.push('move'),
        onArchive: () => called.push('archive'),
        onDelete: () => called.push('delete'),
      },
    });
    assert.equal(sheet.title, 'My chat');
    assert.deepEqual(
      sheet.options.map((o) => o.id),
      ['rename', 'move', 'archive', 'delete']
    );
    assert.equal(sheet.options[3]?.destructive, true);
    sheet.options.forEach((o) => o.onPress());
    assert.deepEqual(called, ['rename', 'move', 'archive', 'delete']);
  });

  it('chat menu omits Move when no folders exist', () => {
    const noop = () => {};
    const sheet = buildChatMenuSheet({
      title: 'Solo chat',
      canMove: false,
      labels: { rename: 'Rename', move: 'Move to folder', archive: 'Archive', delete: 'Delete' },
      handlers: { onRename: noop, onMove: noop, onArchive: noop, onDelete: noop },
    });
    assert.deepEqual(
      sheet.options.map((o) => o.id),
      ['rename', 'archive', 'delete']
    );
  });

  it('folder menu exposes all 5 actions for owned folders and 1 for shared folders', () => {
    const noop = () => {};
    const labels = {
      newChat: 'New chat in folder',
      settings: 'Folder settings',
      newSubfolder: 'New subfolder',
      archive: 'Archive',
      delete: 'Delete',
    };
    const handlers = {
      onNewChat: noop,
      onSettings: noop,
      onNewSubfolder: noop,
      onArchive: noop,
      onDelete: noop,
    };

    const owned = buildFolderMenuSheet({ title: 'Work', isShared: false, labels, handlers });
    assert.deepEqual(
      owned.options.map((o) => o.id),
      ['new-chat', 'settings', 'new-subfolder', 'archive', 'delete']
    );
    assert.equal(owned.options[4]?.destructive, true);

    const shared = buildFolderMenuSheet({ title: 'Team', isShared: true, labels, handlers });
    assert.deepEqual(
      shared.options.map((o) => o.id),
      ['new-chat']
    );
  });

  it('report menu lists every REPORT_REASONS entry in one sheet without truncation', () => {
    const picked: string[] = [];
    const sheet = buildReportMenuSheet({
      title: 'Report content',
      message: 'Why?',
      labelForReason: (r) => `label:${r}`,
      onSelect: (r) => picked.push(r),
    });
    assert.equal(sheet.options.length, REPORT_REASONS.length);
    assert.ok(sheet.options.length > 3, 'must carry all moderation reasons (>3)');
    assert.deepEqual(
      sheet.options.map((o) => o.id),
      [...REPORT_REASONS]
    );
    sheet.options[0]?.onPress();
    sheet.options[sheet.options.length - 1]?.onPress();
    assert.deepEqual(picked, [REPORT_REASONS[0], REPORT_REASONS[REPORT_REASONS.length - 1]]);
  });

  it('attach menu exposes photo library and camera actions', () => {
    const picked: string[] = [];
    const sheet = buildAttachMenuSheet({
      title: 'Attach',
      labels: { photoLibrary: 'Photo library', takePhoto: 'Take photo' },
      handlers: {
        onPhotoLibrary: () => picked.push('library'),
        onTakePhoto: () => picked.push('camera'),
      },
    });
    assert.deepEqual(
      sheet.options.map((o) => o.id),
      ['library', 'camera']
    );
    sheet.options.forEach((o) => o.onPress());
    assert.deepEqual(picked, ['library', 'camera']);
  });

  it('attach menu includes Choose file when configured', () => {
    const picked: string[] = [];
    const sheet = buildAttachMenuSheet({
      title: 'Attach',
      labels: { photoLibrary: 'Photo library', takePhoto: 'Take photo', chooseFile: 'Choose file' },
      handlers: {
        onPhotoLibrary: () => picked.push('library'),
        onTakePhoto: () => picked.push('camera'),
        onChooseFile: () => picked.push('file'),
      },
    });
    assert.deepEqual(
      sheet.options.map((o) => o.id),
      ['library', 'camera', 'file']
    );
    sheet.options.forEach((o) => o.onPress());
    assert.deepEqual(picked, ['library', 'camera', 'file']);
  });

  it('attach menu includes Attach note when configured', () => {
    const picked: string[] = [];
    const sheet = buildAttachMenuSheet({
      title: 'Attach',
      labels: {
        photoLibrary: 'Photo library',
        takePhoto: 'Take photo',
        chooseFile: 'Choose file',
        attachNote: 'Attach note',
      },
      handlers: {
        onPhotoLibrary: () => picked.push('library'),
        onTakePhoto: () => picked.push('camera'),
        onChooseFile: () => picked.push('file'),
        onAttachNote: () => picked.push('note'),
      },
    });
    assert.deepEqual(
      sheet.options.map((o) => o.id),
      ['library', 'camera', 'file', 'note']
    );
    sheet.options.forEach((o) => o.onPress());
    assert.deepEqual(picked, ['library', 'camera', 'file', 'note']);
  });

  it('account menu exposes Start from a template, Tasks, Notes, Files, and Settings in web order with optional badge', () => {
    const picked: string[] = [];
    const sheet = buildAccountMenuSheet({
      title: 'Paul',
      tasksBadge: 3,
      labels: {
        startFromTemplate: 'Start from a template',
        tasks: 'Tasks',
        notes: 'Notes',
        files: 'Files',
        settings: 'Settings',
      },
      handlers: {
        onOpenTemplates: () => picked.push('templates'),
        onOpenTasks: () => picked.push('tasks'),
        onOpenNotes: () => picked.push('notes'),
        onOpenFiles: () => picked.push('files'),
        onOpenSettings: () => picked.push('settings'),
      },
    });
    assert.equal(sheet.title, 'Paul');
    assert.deepEqual(
      sheet.options.map((o) => o.id),
      ['start-from-template', 'tasks', 'notes', 'files', 'settings']
    );
    assert.equal(sheet.options[1]?.badge, 3);
    assert.equal(sheet.options[4]?.separatorBefore, true);
    sheet.options.forEach((o) => o.onPress());
    assert.deepEqual(picked, ['templates', 'tasks', 'notes', 'files', 'settings']);

    // Digby Kids accounts see only Start from a template + Settings
    const kidSheet = buildAccountMenuSheet({
      title: 'Kid',
      isChild: true,
      tasksBadge: 5,
      labels: {
        startFromTemplate: 'Start from a template',
        tasks: 'Tasks',
        notes: 'Notes',
        files: 'Files',
        settings: 'Settings',
      },
      handlers: {
        onOpenTemplates: () => {},
        onOpenTasks: () => {},
        onOpenNotes: () => {},
        onOpenFiles: () => {},
        onOpenSettings: () => {},
      },
    });
    assert.deepEqual(
      kidSheet.options.map((o) => o.id),
      ['start-from-template', 'settings']
    );
  });
});

describe('Android parity source pins', () => {
  it('FrontierSidebar and FrontierWorkspace route multi-option menus through ActionSheetModal', () => {
    const sidebar = readMobile('components/FrontierSidebar.tsx');
    const workspace = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(sidebar.includes('buildAccountMenuSheet'));
    assert.ok(sidebar.includes('buildChatMenuSheet'));
    assert.ok(sidebar.includes('buildFolderMenuSheet'));
    assert.ok(sidebar.includes('<ActionSheetModal'));
    const actionsSection = sidebar.slice(
      sidebar.indexOf('styles.actionsBlock'),
      sidebar.indexOf('styles.scroll'),
    );
    assert.ok(!actionsSection.includes("t('startFromTemplate')"), 'Start from a template belongs in the footer account menu, not the main sidebar actions');
    assert.ok(!actionsSection.includes("t('tasks')"), 'Tasks belongs in the footer account menu, not the main sidebar actions');
    assert.ok(!actionsSection.includes("t('notes')"), 'Notes belongs in the footer account menu, not the main sidebar actions');
    assert.ok(!actionsSection.includes("t('files')"), 'Files belongs in the footer account menu, not the main sidebar actions');
    assert.ok(!actionsSection.includes("t('schedules')"), 'Schedules/Tasks belongs in the footer account menu, not the main sidebar actions');
    assert.ok(workspace.includes('buildAttachMenuSheet'));
    assert.ok(workspace.includes('buildReportMenuSheet'));
    assert.ok(workspace.includes('<ActionSheetModal'));
  });

  it('DigbySpinner uses expo-image for native Android GIF animation', () => {
    const spinner = readMobile('components/DigbySpinner.tsx');
    assert.ok(spinner.includes("from 'expo-image'"));
    assert.ok(spinner.includes('autoplay={shouldAnimate}'));
  });

  it('app.json configures Android resize keyboard mode and synced runtime version', () => {
    const appJson = JSON.parse(readMobile('app.json')) as {
      expo: { version: string; android: { softwareKeyboardLayoutMode?: string } };
    };
    assert.equal(appJson.expo.android.softwareKeyboardLayoutMode, 'resize');
    assert.equal(appJson.expo.version, '1.0.4');
  });

  it('KeyboardAvoidingView screens do not disable keyboard avoidance on Android edge-to-edge', () => {
    for (const rel of [
      'components/FrontierWorkspace.tsx',
      'app/sign-in.tsx',
      'app/server.tsx',
      'app/agent/[id].tsx',
    ]) {
      const src = readMobile(rel);
      assert.ok(
        !src.includes("Platform.OS === 'ios' ? 'padding' : undefined"),
        `${rel} still disables KeyboardAvoidingView behavior on Android`
      );
      assert.ok(src.includes('behavior="padding"'), `${rel} must set behavior="padding"`);
    }
  });
});
