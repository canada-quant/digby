import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const readMobile = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

describe('iOS TestFlight polish & regression pins', () => {
  it('Stack navigation hides raw route back labels ("index") and titles hidden-header routes', () => {
    const layout = readMobile('app/_layout.tsx');
    assert.ok(layout.includes("headerBackButtonDisplayMode: 'minimal'"));
    assert.ok(layout.includes('name="index" options={{ headerShown: false, title: tc(\'appName\') }}'));
    assert.ok(layout.includes('name="chat/[id]" options={{ headerShown: false, title: tc(\'appName\') }}'));
  });

  it('syncs UIKit Appearance color scheme and paints explicit backgrounds on CenteredState & pageSheets', () => {
    const appearance = readMobile('lib/appearance.tsx');
    assert.ok(appearance.includes('Appearance.setColorScheme'));

    const ui = readMobile('components/ui.tsx');
    assert.ok(ui.includes('backgroundColor: colors.bg'));

    const templates = readMobile('components/TemplatePickerSheet.tsx');
    assert.ok(templates.includes("Platform.OS === 'ios' ? 10 : Math.max(insets.top, 14)"));

    const notes = readMobile('app/notes.tsx');
    assert.ok(notes.includes("Platform.OS === 'ios' ? 14 : Math.max(insets.top, 14)"));
  });

  it('FrontierSidebar has zero nested <Modal> elements, opens full-screen on phones with swipe-to-close, and queues post-dismiss modal/nav actions', () => {
    const sidebar = readMobile('components/FrontierSidebar.tsx');
    const jsxModalLines = sidebar.split('\n').filter((line) => /^\s*<Modal\b/.test(line));
    assert.equal(jsxModalLines.length, 1, 'FrontierSidebar must render exactly one native <Modal>');
    assert.ok(sidebar.includes('onDismiss={flushAfterClose}'));
    assert.ok(sidebar.includes('buildSidebarChatTree'));
    assert.ok(sidebar.includes('groupChatTreesByDate'));
    assert.ok(sidebar.includes('onExpandFolder'));
    assert.ok(sidebar.includes('const isPhone = windowWidth < 768'));
    assert.ok(sidebar.includes('isPhone ? windowWidth :'));
    assert.ok(sidebar.includes('drawerPanResponder'));
    assert.ok(sidebar.includes("accessibilityLabel={t('chatOptions')}"));
    assert.ok(!sidebar.includes("accessibilityLabel={t('renameChat')}"));

    const agents = readMobile('app/agents.tsx');
    const notif = readMobile('app/notification-settings.tsx');
    assert.ok(!agents.includes('🤖'));
    assert.ok(!notif.includes('a.emoji'));
  });

  it('ActionSheetModal defers standalone option execution until iOS Modal onDismiss completes', () => {
    const sheet = readMobile('components/ActionSheetModal.tsx');
    assert.ok(sheet.includes('onDismiss={flushPendingAction}'));
    assert.ok(sheet.includes('styles.grabber'));
  });

  it('FrontierWorkspacePanel wraps drawer body in KeyboardAvoidingView and avoids static Dimensions width', () => {
    const panel = readMobile('components/FrontierWorkspacePanel.tsx');
    assert.ok(panel.includes('<KeyboardAvoidingView'));
    assert.ok(panel.includes('useWindowDimensions'));
    assert.ok(!panel.includes("Dimensions.get('window')"));
  });

  it('FrontierMessageRow gates streamingAnimation to live streaming rows, memoizes rows, and guards markdown errors', () => {
    const row = readMobile('components/FrontierMessageRow.tsx');
    const parts = readMobile('components/chat/StructuredPartsView.tsx');
    assert.ok(row.includes('streaming={!!item.streaming}'));
    assert.ok(row.includes('React.memo(FrontierMessageRowInner)'));
    assert.ok(parts.includes('streamingAnimation={streaming}'));
    assert.ok(parts.includes('streamingConfig={streaming ? STREAMING_CONFIG : undefined}'));
    assert.ok(parts.includes('RichMarkdownBoundary'));
  });

  it('DigbySpinner uses native RN Image on iOS and expo-image on Android', () => {
    const spinner = readMobile('components/DigbySpinner.tsx');
    assert.ok(spinner.includes("Platform.OS === 'android'"));
    assert.ok(spinner.includes('React.memo(DigbySpinnerInner)'));
  });

  it('FrontierWorkspace guards stream lifecycle against races, batches deltas, and isolates elapsed timer', () => {
    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes("ev.type === 'text'"));
    assert.ok(ws.includes("ev.type === 'tool_call'"));
    assert.ok(ws.includes("ev.type === 'task_card'"));
    assert.ok(ws.includes('c?.handedOff === true'));
    assert.ok(ws.includes('mergeProjectChats'));
    assert.ok(ws.includes('onExpandFolder={handleExpandFolder}'));
    assert.ok(ws.includes('const LiveProgressCard = React.memo'));
    assert.ok(ws.includes('runGenRef'));
    assert.ok(ws.includes('streamTerminatedGenRef'));
    assert.ok(ws.includes('handle.done.finally'));
    assert.ok(ws.includes('pendingDeltaRef'));
    assert.ok(ws.includes('sameBackgroundTask'));
    assert.ok(ws.includes('decidePreSendChatCreation'));
    assert.ok(ws.includes('recoverFromStreamDrop'));
    assert.ok(ws.includes('preserveNonEmptyRows'));
  });

  it('Settings exposes active OTA label and 1-tap update check', () => {
    const settings = readMobile('app/settings.tsx');
    assert.ok(settings.includes('getActiveOtaLabel'));
    assert.ok(settings.includes('checkAndFetchOtaUpdate'));
    assert.ok(settings.includes('reloadToApplyOtaUpdate'));
  });

  it('keeps composer editable/queueable while streaming, de-boxes live status, and hardens iOS voice transcription', () => {
    const composer = readMobile('components/FrontierComposer.tsx');
    assert.ok(!composer.includes('editable={!sending}'), 'TextInput must stay editable while streaming so users can queue messages');
    assert.ok(!composer.includes('disabled={isTranscribing}'), 'Mic button must allow tap-cancel while transcribing');
    assert.ok(composer.includes('onInterrupt'));
    assert.ok(composer.includes('submitPending'));
    assert.ok(composer.includes('transcribingBanner'));

    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes('queueMessageBehindLive'));
    assert.ok(ws.includes('resolveLiveStatusDisplay'));
    assert.ok(ws.includes('thinkingBlock'));
    assert.ok(ws.includes('streamingStatusRow'));
    assert.ok(ws.includes('displayQueuedItems'));
    assert.ok(ws.includes('onCancelTranscribing={voiceCtl.cancelHandsFreeTranscription}'));
    assert.ok(!ws.includes('progressCard:'), 'LiveProgressCard must be borderless (no boxed progressCard container)');

    const row = readMobile('components/FrontierMessageRow.tsx');
    assert.ok(row.includes('stepsTimeline'));
    assert.ok(row.includes('!item.streaming && activitySteps.length > 0'));

    const voice = readMobile('lib/use-voice.ts');
    assert.ok(voice.includes('TRANSCRIBE_TIMEOUT_MS'));
    assert.ok(voice.includes('transcribeAbortRef'));
    assert.ok(voice.includes('cancelTranscription'));
    assert.ok(voice.includes('cancelHandsFreeTranscription'));
    assert.ok(voice.includes("nextState === 'background'"));

    const browser = readMobile('components/MobileAgenticBrowser.tsx');
    assert.ok(!browser.includes('disabled={isTranscribingVoice}'));
  });

  it('matches web Digby Frontier UI: brand row in sidebar, Tasks in account menu, starters above Waiting on you, quiet header, and transcript top fade', () => {
    const sidebar = readMobile('components/FrontierSidebar.tsx');
    assert.ok(sidebar.includes('styles.brandRow'), 'FrontierSidebar renders the web RailBrandRow twin');
    assert.ok(sidebar.includes('onOpenTasks'), 'FrontierSidebar routes Tasks through the account menu');
    assert.ok(sidebar.includes('inboxWaiting > 0'), 'Inbox attention row appears only when items need attention');

    const home = readMobile('components/FrontierHomeFeed.tsx');
    const startersIdx = home.indexOf('styles.startersWrap');
    const templateIdx = home.indexOf('styles.templateBtn');
    const actionFeedIdx = home.indexOf('styles.actionFeedRegion');
    assert.ok(startersIdx > 0 && templateIdx > startersIdx && actionFeedIdx > templateIdx,
      'Home renders Hero → Starter pills → Start from a template → Waiting on you (matching web)');
    assert.ok(!home.includes('storyCard'), 'dead legacy news styles removed from FrontierHomeFeed');
    assert.ok(home.includes('onOpenTaskBoard'), 'Home Waiting-on-you header links directly to native Task board');

    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes('transcriptTopFade'), 'Chat transcript renders non-interactive top gradient fade scrim matching web');
    assert.ok(ws.includes('opacity: scrolledFromTop ? 1 : 0'), 'Mobile top fade stays hidden at scrollTop === 0 so it never covers the top message');
    assert.ok(ws.includes('height: 14, zIndex: 4') && ws.includes('paddingTop: 16'), 'Mobile top fade (14px) stays strictly shorter than paddingTop/TURN_ANCHOR_GAP_PX (16px)');
    assert.ok(!ws.includes('stopOpacity={0.72}'), 'Mobile top fade avoids a heavy opaque midpoint shelf');
    assert.ok(ws.includes("mobileBrowser.state.agentStatus !== 'idle' || mobileBrowser.state.detent !== 'closed'"),
      'Globe browser button stays hidden from header while browser is idle & closed');
    assert.ok(ws.includes("router.push('/tasks')"), 'FrontierWorkspace wires native /tasks route');

    const layout = readMobile('app/_layout.tsx');
    assert.ok(layout.includes('name="tasks"'), 'RootStack registers /tasks route');

    const tasks = readMobile('app/tasks.tsx');
    assert.ok(tasks.includes('filterTaskBoardForUser('), 'Native Task board filters fleet/supervisor items');
    assert.ok(tasks.includes('confirmWithDevice('), 'Native Task board gates 1-tap confirmations with biometric/passcode auth');
    assert.ok(tasks.includes('homeTaskBoardVisible'), 'Native Task board exposes Show on Home toggle matching web');
  });

  it('keeps task/python/plan/subagent traces borderless, avoids self-loop Open session links, and prevents markdown unmount jumps', () => {
    const parts = readMobile('components/chat/StructuredPartsView.tsx');
    assert.ok(parts.includes('styles.inlineTrace'), 'StructuredPartsView must render quiet borderless inlineTrace');
    assert.ok(!parts.includes('resetKey={`${dark ? \'d\' : \'l\'}:${resetKey}:${prepared.length}`}'), 'RichMarkdownBoundary resetKey must stay stable across streaming deltas');
    assert.ok(!parts.includes('const targetChatId = task.chatId || task.sessionId'), 'NativeTaskCard must never self-link Open session to task.chatId');
    assert.ok(parts.includes('task.childChatId !== currentChatId'), 'NativeTaskCard must gate Open session on distinct childChatId');
    assert.ok(parts.includes('if (p.superseded === true) continue;'), 'NativeAssistantParts must hide superseded cut partials');

    const row = readMobile('components/FrontierMessageRow.tsx');
    assert.ok(row.includes('hasInterleavedRichParts'), 'FrontierMessageRow must not unmount RichMarkdownView when trailing task parts arrive');
    assert.ok(row.includes('trailingTasks'), 'FrontierMessageRow renders trailing tasks below stable RichMarkdownView');

    const ws = readMobile('components/FrontierWorkspace.tsx');
    assert.ok(ws.includes('upsertTaskInRows'), 'FrontierWorkspace deduplicates background task updates against owning persisted rows');
    assert.ok(ws.includes('withoutInFlightAssistantRow'), 'FrontierWorkspace drops duplicate persisted partial rows during live coding attach');
    assert.ok(ws.includes('const authoritativeFinal ='), 'freezeLiveRow must prefer authoritative complete.finalText over stale streamed buffer');
  });
});
