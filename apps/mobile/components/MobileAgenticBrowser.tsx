/**
 * MobileAgenticBrowser — SOTA native in-app agentic browser for Digby iOS & Android.
 *
 * Combines:
 *   1. On-device native WebKit (`WKWebView` on iOS/iPadOS) & `android.webkit.WebView`
 *      for real local IP, 120fps touch takeover, persistent on-device cookies, and
 *      live DOM automation via the Redis-backed client-browser SSE relay.
 *   2. Seamless hybrid switch to Digby's persistent Hosted Cloud Browser (real-time
 *      CDP screencast SSE, mobile-sized viewport, tap-to-click & typing) for locked-screen
 *      continuity or Google OAuth / Passkey flows blocked inside embedded WebViews.
 *   3. Adaptive layout:
 *      - iPad / wide tablets (width >= 900): macOS-parity side-by-side split pane.
 *      - Phones (width < 900): persistent 3-detent draggable sheet (`closed` / `peek` / `full`)
 *        that keeps the native WebView mounted off-screen via `translateY` (never `display: none`)
 *        so iOS `WKWebView.takeSnapshot` and DOM layout queries stay alive even while minimized.
 *   4. Voice co-browsing bar wired to Digby's native voice pipeline (`use-voice.ts`).
 *   5. iOS Dynamic Island / Lock Screen Live Activity lifecycle + remote APNs token registration.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  AppState,
  Image,
  Keyboard,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import {
  ArrowLeft,
  ArrowRight,
  Cloud,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Hand,
  Maximize2,
  Mic,
  Minimize2,
  Monitor,
  RefreshCw,
  Smartphone,
  Square,
  X,
} from 'lucide-react-native';
import {
  handBackBrowserTakeover,
  registerBrowserLiveActivity,
  requestBrowserTakeover,
  setBrowserRoutingPreference,
  streamCloudBrowserFrames,
  submitClientBrowserResult,
  subscribeClientBrowserCommands,
  type BrowserRoutingPreference,
  type CloudBrowserFrame,
  type CloudBrowserStatus,
  type DesktopSidebarClientEntry,
  type DigbyApiClient,
  type StreamHandle,
} from '@digby/api';
import Constants from 'expo-constants';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { openExternalLink } from '../lib/external-links';
import {
  addLiveActivityTokenListener,
  browserExecuteAction,
  browserGoBack,
  browserGoForward,
  browserLoadUrl,
  browserReload,
  browserStopLoading,
  DigbyBrowserNativeView,
  endBrowserLiveActivity,
  hasNativeBrowser,
  setKeepScreenAwake,
  startBrowserLiveActivity,
  updateBrowserLiveActivity,
  type NativeBrowserAgentResultEvent,
  type NativeBrowserOAuthBlockedEvent,
  type NativeBrowserStateEvent,
} from '../modules/digby-native';
import {
  detectMobileBrowserPlatform,
  domainFromUrl,
  INITIAL_MOBILE_BROWSER_STATE,
  makeMobileBrowserClientId,
  normalizeUserBrowserUrl,
  parseNativeAgentResult,
  recommendedCloudViewport,
  reduceMobileBrowserState,
  shouldKeepMobileScreenAwake,
  shouldMaintainMobileBrowserPresence,
  type MobileBrowserDetent,
  type MobileBrowserMode,
  type MobileBrowserReducerEvent,
  type MobileBrowserState,
} from '../lib/mobile-browser-bridge';
import { DigbySpinner } from './DigbySpinner';

export interface MobileBrowserController {
  state: MobileBrowserState;
  clientId: string;
  hasNativeView: boolean;
  isSplitLayout: boolean;
  openBrowser: (opts?: { url?: string; mode?: MobileBrowserMode; detent?: MobileBrowserDetent }) => void;
  closeBrowser: () => void;
  toggleBrowser: () => void;
  setDetent: (detent: MobileBrowserDetent) => void;
  setMode: (mode: MobileBrowserMode) => void;
  onChatBrowserObservation: (data: Record<string, unknown> | undefined) => void;
  /** Ticket f5af66c9 — the server run driving the browser ended: park the banner. */
  onChatRunEnded: (runId?: string | null) => void;
}

export function useMobileBrowserController(opts: {
  api: DigbyApiClient;
  signedIn: boolean;
  activeChatId: string | null;
  initialBrowserMode?: 'open' | 'takeover';
}): MobileBrowserController {
  const { api, signedIn, activeChatId, initialBrowserMode } = opts;
  const { width } = useWindowDimensions();
  const isSplitLayout = width >= 900;

  const clientIdRef = useRef<string>(makeMobileBrowserClientId());
  const [appState, setAppState] = useState<string>(AppState.currentState || 'active');
  const [state, dispatch] = React.useReducer(reduceMobileBrowserState, INITIAL_MOBILE_BROWSER_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;

  const activeChatIdRef = useRef<string | null>(activeChatId);
  activeChatIdRef.current = activeChatId;

  const liveActivityRunRef = useRef<string | null>(null);

  // Track foreground/background transitions strictly for iOS/Android presence safety.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => setAppState(next));
    return () => sub.remove();
  }, []);

  // Open immediately when deep-linked from an iOS Dynamic Island Live Activity tap.
  useEffect(() => {
    if (initialBrowserMode === 'takeover' || initialBrowserMode === 'open') {
      dispatch({ type: 'set_detent', detent: 'full' });
    }
  }, [initialBrowserMode]);

  // Keep screen awake ONLY while agent is actively driving on-device.
  useEffect(() => {
    const awake = shouldKeepMobileScreenAwake(state);
    setKeepScreenAwake(awake);
    return () => {
      if (awake) setKeepScreenAwake(false);
    };
  }, [state.agentStatus, state.mode]);

  // Forward iOS ActivityKit Live Activity remote push tokens to backend (never logged).
  useEffect(() => {
    if (!signedIn || Platform.OS !== 'ios') return;
    const sub = addLiveActivityTokenListener(({ runId, token }) => {
      if (!runId || !token) return;
      void registerBrowserLiveActivity(api, runId, token).catch(() => {});
    });
    return () => sub.remove();
  }, [api, signedIn]);

  // Sync iOS Dynamic Island / Lock Screen Live Activity with agent browser status.
  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    const runId = state.activeRunId;
    if (state.agentStatus === 'idle' || !runId) {
      if (liveActivityRunRef.current) {
        endBrowserLiveActivity(liveActivityRunRef.current, 'Done');
        liveActivityRunRef.current = null;
      }
      return;
    }
    const domain = domainFromUrl(state.url);
    const statusText =
      state.agentStatus === 'takeover'
        ? (state.agentReason || 'Your turn to interact')
        : (state.agentReason || 'Browsing…');
    if (liveActivityRunRef.current !== runId) {
      liveActivityRunRef.current = runId;
      startBrowserLiveActivity(runId, activeChatIdRef.current || '', domain, statusText, state.stepCount);
    }
    updateBrowserLiveActivity(
      runId,
      domain,
      statusText,
      state.stepCount,
      state.agentStatus === 'takeover',
      state.agentReason,
    );
  }, [state.activeRunId, state.agentReason, state.agentStatus, state.stepCount, state.url]);

  // Foreground-only SSE subscription to Digby's client-browser command relay.
  useEffect(() => {
    const shouldConnect = shouldMaintainMobileBrowserPresence({
      signedIn,
      appState,
      hasNativeBrowser: hasNativeBrowser && DigbyBrowserNativeView !== null,
    });
    if (!shouldConnect) {
      dispatch({ type: 'set_connected', connected: false });
      return;
    }

    let disposed = false;
    let activeStream: StreamHandle | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryMs = 2000;

    const appVersion = Constants.expoConfig?.version || '1.0.4';
    const isPad = Platform.OS === 'ios' && (Platform as { isPad?: boolean }).isPad === true;
    const platform = detectMobileBrowserPlatform(Platform.OS, isPad);

    const scheduleReconnect = (delayMs: number) => {
      if (disposed) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, delayMs);
    };

    const connect = async () => {
      if (disposed) return;
      activeStream?.dispose();
      activeStream = null;
      try {
        const handle = await subscribeClientBrowserCommands(
          api,
          { clientId: clientIdRef.current, version: appVersion, platform },
          {
            onConnected: () => {
              if (disposed) return;
              retryMs = 2000;
              dispatch({ type: 'set_connected', connected: true });
            },
            onCommand: (cmd) => {
              if (disposed) return;
              const name = String(cmd.action?.name || '');
              if (name === 'set_agent_status') {
                const mode = (cmd.action.mode || 'idle') as 'driving' | 'takeover' | 'idle';
                dispatch({
                  type: 'agent_status',
                  status: mode,
                  runId: cmd.action.runId ?? null,
                  reason: cmd.action.reason ?? null,
                });
                if (mode === 'takeover') {
                  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
                }
                void submitClientBrowserResult(api, {
                  cmdId: cmd.cmdId,
                  ok: true,
                  result: { url: stateRef.current.url },
                }).catch(() => {});
                return;
              }
              dispatch({ type: 'agent_command', name, url: cmd.action.url });
              const started = browserExecuteAction(cmd.cmdId, cmd.action as Record<string, unknown>);
              if (!started) {
                void submitClientBrowserResult(api, {
                  cmdId: cmd.cmdId,
                  ok: false,
                  error: 'Digby mobile browser view is not mounted.',
                }).catch(() => {});
              }
            },
            onError: ({ status }) => {
              if (disposed) return;
              dispatch({ type: 'set_connected', connected: false });
              if (status === 401 || status === 403) {
                scheduleReconnect(15_000);
                return;
              }
              const wait = retryMs;
              retryMs = Math.min(retryMs * 2, 15_000);
              scheduleReconnect(wait);
            },
          },
        );
        if (disposed) {
          handle.dispose();
          return;
        }
        activeStream = handle;
        void handle.done.then(() => {
          if (disposed) return;
          dispatch({ type: 'set_connected', connected: false });
          const wait = retryMs;
          retryMs = Math.min(retryMs * 2, 15_000);
          scheduleReconnect(wait);
        });
      } catch {
        if (!disposed) {
          dispatch({ type: 'set_connected', connected: false });
          const wait = retryMs;
          retryMs = Math.min(retryMs * 2, 15_000);
          scheduleReconnect(wait);
        }
      }
    };

    void connect();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      activeStream?.dispose();
      activeStream = null;
      dispatch({ type: 'set_connected', connected: false });
    };
  }, [api, appState, signedIn]);

  const openBrowser = useCallback(
    (openOpts?: { url?: string; mode?: MobileBrowserMode; detent?: MobileBrowserDetent }) => {
      const targetMode: MobileBrowserMode =
        openOpts?.mode ?? (hasNativeBrowser && DigbyBrowserNativeView ? 'native' : 'cloud');
      dispatch({ type: 'set_mode', mode: targetMode });
      dispatch({ type: 'set_detent', detent: openOpts?.detent ?? 'full' });
      if (openOpts?.url && targetMode === 'native') {
        const normalized = normalizeUserBrowserUrl(openOpts.url);
        if (normalized) browserLoadUrl(normalized);
      }
    },
    [],
  );

  const closeBrowser = useCallback(() => {
    dispatch({ type: 'set_detent', detent: 'closed' });
  }, []);

  const toggleBrowser = useCallback(() => {
    if (stateRef.current.detent === 'closed') {
      openBrowser({ detent: isSplitLayout ? 'full' : 'full' });
    } else {
      closeBrowser();
    }
  }, [closeBrowser, isSplitLayout, openBrowser]);

  const setDetent = useCallback((detent: MobileBrowserDetent) => {
    dispatch({ type: 'set_detent', detent });
  }, []);

  const setMode = useCallback((mode: MobileBrowserMode) => {
    dispatch({ type: 'set_mode', mode });
  }, []);

  const onChatBrowserObservation = useCallback((data: Record<string, unknown> | undefined) => {
    if (!data || typeof data !== 'object') return;
    const runId = typeof data.runId === 'string' ? data.runId : undefined;
    const driver = typeof data.driver === 'string' ? data.driver : undefined;
    const url = typeof data.url === 'string' ? data.url : undefined;
    const tk = data.takeover && typeof data.takeover === 'object'
      ? (data.takeover as { state?: string; reason?: string })
      : undefined;
    const tkState =
      tk?.state === 'offered' || tk?.state === 'active' || tk?.state === 'ended'
        ? tk.state
        : undefined;
    if (tkState === 'offered' || tkState === 'active') {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    }
    dispatch({
      type: 'cloud_observation',
      runId,
      driver,
      url,
      takeoverState: tkState,
      takeoverReason: typeof tk?.reason === 'string' ? tk.reason : undefined,
    });
  }, []);

  // Ticket f5af66c9 — when the chat run that was driving ends, its hosted tab
  // is closed and its run record expires: no takeover is possible any more, so
  // the banner must not keep offering one. Park it with an honest label. The
  // reducer ignores the park for an idle banner or a different run id, so a
  // text-only turn or a late signal for an older run leaves the view alone.
  const onChatRunEnded = useCallback((runId?: string | null) => {
    dispatch({ type: 'agent_status', status: 'parked', runId: runId ?? null });
  }, []);

  // Attach internal dispatch helper via a symbol-free property on controller for the view component.
  const controller = useMemo(
    () => ({
      state,
      clientId: clientIdRef.current,
      hasNativeView: hasNativeBrowser && DigbyBrowserNativeView !== null,
      isSplitLayout,
      openBrowser,
      closeBrowser,
      toggleBrowser,
      setDetent,
      setMode,
      onChatBrowserObservation,
      onChatRunEnded,
      _dispatch: dispatch,
    }),
    [closeBrowser, isSplitLayout, onChatBrowserObservation, openBrowser, setDetent, setMode, state, toggleBrowser],
  );

  return controller;
}

// ── Floating Mini-Pill docked above FrontierComposer while collapsed ─────────

export function MobileBrowserMiniPill({
  controller,
}: {
  controller: MobileBrowserController;
}) {
  const { colors } = useTheme();
  const tw = useT('workspace');
  const { state, setDetent } = controller;

  if (state.detent !== 'closed' || state.agentStatus === 'idle') return null;

  const isTakeover = state.agentStatus === 'takeover';
  const domain = domainFromUrl(state.url);
  const label = isTakeover
    ? (state.agentReason ? tw('browserTakeoverBanner', { reason: state.agentReason }) : tw('browserTakeoverGeneric'))
    : state.url
      ? tw('browserDrivingBanner', { domain })
      : tw('browserDrivingGeneric');

  return (
    <Pressable
      onPress={() => {
        void Haptics.selectionAsync().catch(() => {});
        setDetent('full');
      }}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={[
        styles.miniPill,
        {
          backgroundColor: isTakeover ? colors.bannerBg : colors.raised,
          borderColor: isTakeover ? colors.warning : colors.border,
        },
      ]}
    >
      <View
        style={[
          styles.miniDot,
          { backgroundColor: isTakeover ? colors.warning : colors.accent },
        ]}
      />
      <Globe size={14} color={isTakeover ? colors.warning : colors.textMuted} strokeWidth={1.8} />
      <Text style={[styles.miniText, { color: colors.text }]} numberOfLines={1}>
        {label}
      </Text>
      <View
        style={[
          styles.miniCta,
          { backgroundColor: isTakeover ? colors.warning : colors.send },
        ]}
      >
        <Text style={[styles.miniCtaText, { color: isTakeover ? '#FFFFFF' : colors.sendInk }]}>
          {isTakeover ? tw('browserTakeOverAction') : tw('browserWatchAction')}
        </Text>
      </View>
    </Pressable>
  );
}

// ── Main Interactive Browser Surface (Split Pane on iPad / Draggable Sheet on Phone) ─

interface MobileAgenticBrowserProps {
  api: DigbyApiClient;
  workspace: ReturnType<typeof import('@digby/api').fetchWorkspace>;
  controller: MobileBrowserController;
  isRecordingVoice?: boolean;
  isTranscribingVoice?: boolean;
  onToggleVoiceMic?: () => void;
}

export function MobileAgenticBrowser({
  api,
  workspace,
  controller,
  isRecordingVoice = false,
  isTranscribingVoice = false,
  onToggleVoiceMic,
}: MobileAgenticBrowserProps) {
  const { colors } = useTheme();
  const tw = useT('workspace');
  const insets = useSafeAreaInsets();
  const { width: winWidth, height: winHeight } = useWindowDimensions();

  const dispatch = (controller as MobileBrowserController & { _dispatch?: React.Dispatch<MobileBrowserReducerEvent> })._dispatch!;
  const { state, isSplitLayout, hasNativeView, setDetent, setMode, closeBrowser } = controller;

  const [urlDraft, setUrlDraft] = useState('');
  const [urlEditing, setUrlEditing] = useState(false);
  const [bannerBusy, setBannerBusy] = useState(false);

  // Cloud Browser state (real-time CDP screencast SSE + tap-to-click + mobile viewport)
  const [cloudStatus, setCloudStatus] = useState<CloudBrowserStatus | null>(null);
  const [cloudFrame, setCloudFrame] = useState<CloudBrowserFrame | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudTypeDraft, setCloudTypeDraft] = useState('');
  const [cloudHideType, setCloudHideType] = useState(false);
  const [frameBoxSize, setFrameBoxSize] = useState({ width: 0, height: 0 });
  const [frameNaturalSize, setFrameNaturalSize] = useState({ width: 390, height: 740 });
  const [routingPref, setRoutingPref] = useState<BrowserRoutingPreference>({ mode: 'auto' });
  const [otherClients, setOtherClients] = useState<DesktopSidebarClientEntry[]>([]);
  const [routingBusy, setRoutingBusy] = useState(false);

  // Probe connected sibling devices + user routing preference when the sheet opens.
  useEffect(() => {
    if (state.detent === 'closed') return;
    let cancelled = false;
    void workspace.getDesktopSidebarStatus()
      .then((st) => {
        if (cancelled) return;
        if (st?.preference) setRoutingPref(st.preference);
        const others = (st?.clients || []).filter((c) => c.clientId !== controller.clientId);
        setOtherClients(others);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [controller.clientId, state.detent, workspace]);

  const handleSetMobileRouting = useCallback(async (next: BrowserRoutingPreference) => {
    const prev = routingPref;
    setRoutingPref(next);
    setRoutingBusy(true);
    try {
      const res = await setBrowserRoutingPreference(api, next);
      if (res?.preference) setRoutingPref(res.preference);
    } catch {
      setRoutingPref(prev);
    } finally {
      setRoutingBusy(false);
    }
  }, [api, routingPref]);

  useEffect(() => {
    if (!urlEditing) {
      const displayUrl = state.mode === 'cloud' ? (cloudFrame?.url || cloudStatus?.url || state.url) : state.url;
      setUrlDraft(displayUrl || '');
    }
  }, [cloudFrame?.url, cloudStatus?.url, state.mode, state.url, urlEditing]);

  // Animated translateY for phone bottom-sheet so DigbyBrowserNativeView stays
  // continuously mounted in the active window hierarchy (zero blank snapshots!).
  const sheetHeight = Math.max(360, Math.round(winHeight - insets.top - 12));
  const peekOffset = Math.round(sheetHeight * 0.46);
  const closedOffset = winHeight + 80;
  const translateY = useRef(new Animated.Value(closedOffset)).current;

  useEffect(() => {
    if (isSplitLayout) return;
    const targetY =
      state.detent === 'full' ? 0 : state.detent === 'peek' ? peekOffset : closedOffset;
    Animated.spring(translateY, {
      toValue: targetY,
      useNativeDriver: true,
      damping: 26,
      stiffness: 260,
      mass: 0.9,
    }).start();
  }, [closedOffset, isSplitLayout, peekOffset, state.detent, translateY]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 8 && Math.abs(g.dy) > Math.abs(g.dx),
        onPanResponderRelease: (_, g) => {
          if (g.dy > 90 || g.vy > 0.7) {
            setDetent(state.detent === 'full' ? 'peek' : 'closed');
          } else if (g.dy < -60 || g.vy < -0.5) {
            setDetent('full');
          }
        },
      }),
    [setDetent, state.detent],
  );

  // Cloud Browser SSE frame stream whenever Cloud mode is visible.
  const cloudVisible = state.mode === 'cloud' && state.detent !== 'closed';
  const [cloudKeyboardInset, setCloudKeyboardInset] = useState(0);

  useEffect(() => {
    if (!cloudVisible || isSplitLayout) {
      setCloudKeyboardInset(0);
      return;
    }
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, (ev) => {
      const h = ev?.endCoordinates?.height ?? 0;
      setCloudKeyboardInset(h > 0 ? Math.round(h) : 0);
    });
    const hideSub = Keyboard.addListener(hideEvent, () => setCloudKeyboardInset(0));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, [cloudVisible, isSplitLayout]);
  useEffect(() => {
    if (!cloudVisible) return;
    let disposed = false;
    let streamHandle: StreamHandle | null = null;

    const bootCloud = async () => {
      setCloudLoading(true);
      try {
        const st = await workspace.getBrowserStatus();
        if (disposed) return;
        setCloudStatus(st);
        if (st.available) {
          const vp = recommendedCloudViewport(winWidth, winHeight);
          if (!st.url) {
            const opened = await workspace.openBrowser(state.oauthBlockedUrl || state.url || undefined, { viewport: vp });
            if (!disposed) {
              if (opened.frame) setCloudFrame(opened.frame);
              setCloudStatus((prev) => (prev ? { ...prev, url: opened.url ?? prev.url, tabs: opened.tabs ?? prev.tabs } : prev));
            }
          } else {
            // Apply mobile viewport and fetch initial frame immediately.
            await workspace.navigateBrowser({ action: 'viewport', width: vp.width, height: vp.height }).catch(() => {});
            const fr = await workspace.getBrowserFrame().catch(() => null);
            if (!disposed && fr) setCloudFrame(fr);
          }
          if (!disposed) {
            streamHandle = await streamCloudBrowserFrames(
              api,
              {
                onFrame: (fr) => {
                  if (!disposed) setCloudFrame(fr);
                },
              },
              { quality: 68 },
            );
          }
        }
      } catch {
        /* ignore transient load errors */
      } finally {
        if (!disposed) setCloudLoading(false);
      }
    };

    void bootCloud();
    return () => {
      disposed = true;
      streamHandle?.dispose();
    };
  }, [api, cloudVisible, state.oauthBlockedUrl, state.url, winHeight, winWidth, workspace]);

  // Native WebView event callbacks
  const handleNativeState = useCallback(
    (e: { nativeEvent: NativeBrowserStateEvent }) => {
      const ev = e.nativeEvent;
      dispatch({
        type: 'native_state',
        url: ev.url || '',
        title: ev.title || '',
        loading: Boolean(ev.loading),
        progress: typeof ev.progress === 'number' ? ev.progress : 0,
        canGoBack: Boolean(ev.canGoBack),
        canGoForward: Boolean(ev.canGoForward),
      });
    },
    [dispatch],
  );

  const handleNativeAgentResult = useCallback(
    (e: { nativeEvent: NativeBrowserAgentResultEvent }) => {
      const { cmdId, json } = e.nativeEvent;
      if (!cmdId) return;
      const parsed = parseNativeAgentResult(json);
      void submitClientBrowserResult(api, {
        cmdId,
        ok: parsed.ok,
        ...(parsed.result ? { result: parsed.result as never } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      }).catch(() => {});
    },
    [api],
  );

  const handleNativeOAuthBlocked = useCallback(
    (e: { nativeEvent: NativeBrowserOAuthBlockedEvent }) => {
      dispatch({
        type: 'oauth_blocked',
        provider: e.nativeEvent.provider || 'google',
        url: e.nativeEvent.url || '',
      });
    },
    [dispatch],
  );

  const handleSubmitUrl = useCallback(async () => {
    setUrlEditing(false);
    const normalized = normalizeUserBrowserUrl(urlDraft);
    if (!normalized) return;
    if (state.mode === 'native' && hasNativeView) {
      browserLoadUrl(normalized);
      return;
    }
    setCloudBusy(true);
    try {
      const vp = recommendedCloudViewport(winWidth, winHeight);
      const res = cloudStatus?.url
        ? await workspace.navigateBrowser({ action: 'goto', url: normalized })
        : await workspace.openBrowser(normalized, { viewport: vp });
      if (res.frame) setCloudFrame(res.frame);
      if (res.tabs) setCloudStatus((prev) => (prev ? { ...prev, url: res.url ?? prev.url, tabs: res.tabs ?? prev.tabs } : prev));
    } catch {
      /* ignore */
    } finally {
      setCloudBusy(false);
    }
  }, [cloudStatus?.url, hasNativeView, state.mode, urlDraft, winHeight, winWidth, workspace]);

  const handleNavButton = useCallback(
    async (action: 'back' | 'forward' | 'reload') => {
      if (state.mode === 'native' && hasNativeView) {
        if (action === 'back') browserGoBack();
        else if (action === 'forward') browserGoForward();
        else if (state.loading) browserStopLoading();
        else browserReload();
        return;
      }
      setCloudBusy(true);
      try {
        const res = await workspace.navigateBrowser({ action });
        if (res.frame) setCloudFrame(res.frame);
      } catch {
        /* ignore */
      } finally {
        setCloudBusy(false);
      }
    },
    [hasNativeView, state.loading, state.mode, workspace],
  );

  const handleBannerAction = useCallback(async () => {
    const runId = state.activeRunId;
    if (!runId || bannerBusy) return;
    setBannerBusy(true);
    try {
      void Haptics.selectionAsync().catch(() => {});
      if (state.agentStatus === 'takeover') {
        await handBackBrowserTakeover(api, runId);
        dispatch({ type: 'agent_status', status: 'driving', runId, reason: null });
      } else {
        await requestBrowserTakeover(api, runId);
        dispatch({ type: 'agent_status', status: 'takeover', runId });
      }
    } catch {
      /* ignore transient takeover RPC errors */
    } finally {
      setBannerBusy(false);
    }
  }, [api, bannerBusy, dispatch, state.activeRunId, state.agentStatus]);

  const handleCloudFrameTap = useCallback(
    async (locationX: number, locationY: number) => {
      if (cloudBusy || !frameBoxSize.width || !frameBoxSize.height) return;
      const scale = Math.min(
        frameBoxSize.width / frameNaturalSize.width,
        frameBoxSize.height / frameNaturalSize.height,
      );
      const renderedW = frameNaturalSize.width * scale;
      const renderedH = frameNaturalSize.height * scale;
      const offX = (frameBoxSize.width - renderedW) / 2;
      const offY = (frameBoxSize.height - renderedH) / 2;
      const x = Math.round((locationX - offX) / scale);
      const y = Math.round((locationY - offY) / scale);
      if (x < 0 || y < 0 || x > frameNaturalSize.width || y > frameNaturalSize.height) return;
      setCloudBusy(true);
      try {
        const res = await workspace.sendBrowserInput({ type: 'click', x, y });
        if (res.frame) setCloudFrame(res.frame);
      } catch {
        /* ignore */
      } finally {
        setCloudBusy(false);
      }
    },
    [cloudBusy, frameBoxSize, frameNaturalSize, workspace],
  );

  const handleSendCloudText = useCallback(async () => {
    if (!cloudTypeDraft || cloudBusy) return;
    setCloudBusy(true);
    try {
      const res = await workspace.sendBrowserInput({ type: 'text', text: cloudTypeDraft });
      setCloudTypeDraft('');
      if (res.frame) setCloudFrame(res.frame);
    } catch {
      /* ignore */
    } finally {
      setCloudBusy(false);
    }
  }, [cloudBusy, cloudTypeDraft, workspace]);

  const handleSendCloudEnter = useCallback(async () => {
    if (cloudBusy) return;
    setCloudBusy(true);
    try {
      const res = await workspace.sendBrowserInput({ type: 'key', key: 'Enter' });
      if (res.frame) setCloudFrame(res.frame);
    } catch {
      /* ignore */
    } finally {
      setCloudBusy(false);
    }
  }, [cloudBusy, workspace]);

  const handleSwitchToCloudAfterOAuth = useCallback(() => {
    const targetUrl = state.oauthBlockedUrl || state.url;
    dispatch({ type: 'set_mode', mode: 'cloud' });
    if (targetUrl) {
      const vp = recommendedCloudViewport(winWidth, winHeight);
      void workspace.openBrowser(targetUrl, { viewport: vp }).then((res) => {
        if (res.frame) setCloudFrame(res.frame);
      }).catch(() => {});
    }
  }, [dispatch, state.oauthBlockedUrl, state.url, winHeight, winWidth, workspace]);

  // On iPad split mode when closed, keep the native WebView mounted off-layout in a 1x1?
  // No — keep a real-size hidden backdrop only on phone, and on iPad keep it mounted at split width when open
  // or offscreen behind when closed so takeSnapshot never returns blank.
  const isTakeover = state.agentStatus === 'takeover';
  const isDriving = state.agentStatus === 'driving';
  const domain = domainFromUrl(state.url);

  const innerContent = (
    <View
      style={[
        styles.panelRoot,
        {
          backgroundColor: colors.bg,
          borderColor: colors.border,
          paddingBottom: !isSplitLayout && state.detent === 'peek' ? peekOffset : 0,
        },
      ]}
    >
      {/* Phone draggable handle */}
      {!isSplitLayout ? (
        <View {...panResponder.panHandlers} style={styles.grabArea}>
          <View style={[styles.grabPill, { backgroundColor: colors.border }]} />
        </View>
      ) : null}

      {/* Top row: Mode switch (This device | Cloud) + Desktop toggle + Expand/Close */}
      <View style={[styles.topRow, { borderBottomColor: colors.border }]}>
        <View style={[styles.modeSwitch, { backgroundColor: colors.hover }]}>
          {hasNativeView ? (
            <Pressable
              onPress={() => setMode('native')}
              style={[
                styles.modeBtn,
                state.mode === 'native' && { backgroundColor: colors.raised },
              ]}
            >
              <Smartphone size={13} color={state.mode === 'native' ? colors.text : colors.textFaint} strokeWidth={1.8} />
              <Text style={[styles.modeBtnText, { color: state.mode === 'native' ? colors.text : colors.textFaint }]}>
                {tw('browserModeDevice')}
              </Text>
              {state.connected ? <View style={[styles.liveDot, { backgroundColor: colors.success }]} /> : null}
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => setMode('cloud')}
            style={[
              styles.modeBtn,
              state.mode === 'cloud' && { backgroundColor: colors.raised },
            ]}
          >
            <Cloud size={13} color={state.mode === 'cloud' ? colors.text : colors.textFaint} strokeWidth={1.8} />
            <Text style={[styles.modeBtnText, { color: state.mode === 'cloud' ? colors.text : colors.textFaint }]}>
              {tw('browserModeCloud')}
            </Text>
          </Pressable>
        </View>

        <View style={styles.topRowActions}>
          {state.mode === 'native' && hasNativeView ? (
            <Pressable
              onPress={() => dispatch({ type: 'toggle_desktop_site' })}
              style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              accessibilityLabel={state.desktopSite ? tw('browserMobileSite') : tw('browserDesktopSite')}
            >
              {state.desktopSite ? (
                <Monitor size={15} color={colors.accent} strokeWidth={1.9} />
              ) : (
                <Smartphone size={15} color={colors.textMuted} strokeWidth={1.8} />
              )}
            </Pressable>
          ) : null}

          {!isSplitLayout ? (
            <Pressable
              onPress={() => setDetent(state.detent === 'full' ? 'peek' : 'full')}
              style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              accessibilityLabel={state.detent === 'full' ? tw('browserCollapseAction') : tw('browserExpandAction')}
            >
              {state.detent === 'full' ? (
                <Minimize2 size={15} color={colors.textMuted} strokeWidth={1.8} />
              ) : (
                <Maximize2 size={15} color={colors.textMuted} strokeWidth={1.8} />
              )}
            </Pressable>
          ) : null}

          <Pressable
            onPress={closeBrowser}
            style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
            accessibilityRole="button"
            accessibilityLabel={tw('browserCollapseAction')}
          >
            <X size={16} color={colors.textMuted} strokeWidth={2} />
          </Pressable>
        </View>
      </View>

      {/* Navigation & URL bar */}
      <View style={[styles.navRow, { borderBottomColor: colors.border }]}>
        <Pressable
          onPress={() => void handleNavButton('back')}
          disabled={state.mode === 'native' && !state.canGoBack}
          style={({ pressed }) => [
            styles.iconBtn,
            pressed && { backgroundColor: colors.hover },
            state.mode === 'native' && !state.canGoBack && { opacity: 0.35 },
          ]}
        >
          <ArrowLeft size={16} color={colors.text} strokeWidth={1.8} />
        </Pressable>
        <Pressable
          onPress={() => void handleNavButton('forward')}
          disabled={state.mode === 'native' && !state.canGoForward}
          style={({ pressed }) => [
            styles.iconBtn,
            pressed && { backgroundColor: colors.hover },
            state.mode === 'native' && !state.canGoForward && { opacity: 0.35 },
          ]}
        >
          <ArrowRight size={16} color={colors.text} strokeWidth={1.8} />
        </Pressable>
        <Pressable
          onPress={() => void handleNavButton('reload')}
          style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
        >
          {state.mode === 'native' && state.loading ? (
            <X size={15} color={colors.textMuted} strokeWidth={2} />
          ) : (
            <RefreshCw size={14.5} color={colors.textMuted} strokeWidth={1.8} />
          )}
        </Pressable>

        <TextInput
          value={urlDraft}
          onChangeText={setUrlDraft}
          onFocus={() => setUrlEditing(true)}
          onBlur={() => setUrlEditing(false)}
          onSubmitEditing={() => void handleSubmitUrl()}
          placeholder={tw('browserUrlPlaceholder')}
          placeholderTextColor={colors.textFaint}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="go"
          selectTextOnFocus
          style={[styles.urlInput, { color: colors.text, backgroundColor: colors.hover }]}
        />

        {urlDraft.trim() ? (
          <Pressable
            onPress={() => {
              const target = normalizeUserBrowserUrl(urlDraft);
              if (target) void openExternalLink(target);
            }}
            style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
            accessibilityRole="button"
            accessibilityLabel={tw('browserOpenInSafari')}
          >
            <ExternalLink size={15} color={colors.textMuted} strokeWidth={1.8} />
          </Pressable>
        ) : null}
      </View>

      {/* Thin load progress line */}
      {state.mode === 'native' && state.loading ? (
        <View style={[styles.progressTrack, { backgroundColor: colors.border }]}>
          <View
            style={[
              styles.progressFill,
              {
                backgroundColor: colors.accent,
                width: `${Math.max(8, Math.min(100, Math.round(state.progress * 100)))}%`,
              },
            ]}
          />
        </View>
      ) : null}

      {/* Smart routing strip — only shown when sibling devices are online or user pinned a target */}
      {(() => {
        const formatOther = (c: DesktopSidebarClientEntry) => {
          if (c.deviceName) return c.deviceName;
          const p = (c.platform || '').toLowerCase();
          if (p === 'mac') return 'Mac';
          if (p === 'ios') return 'iPhone';
          if (p === 'ipados') return 'iPad';
          if (p === 'android') return 'Android';
          return 'Mac';
        };
        const firstOther = otherClients[0] ?? null;
        const pinnedOther =
          routingPref.mode === 'client' && routingPref.clientId && routingPref.clientId !== controller.clientId
            ? otherClients.find((c) => c.clientId === routingPref.clientId) ?? null
            : null;
        const showStrip = Boolean(firstOther) || routingPref.mode === 'cloud' || Boolean(pinnedOther);
        if (!showStrip) return null;
        const summary =
          routingPref.mode === 'cloud'
            ? tw('browserRoutingPinnedCloudMobile')
            : pinnedOther
              ? tw('browserRoutingPinnedOtherMobile', { other: formatOther(pinnedOther) })
              : firstOther
                ? tw('browserRoutingAutoWithOther', { other: formatOther(firstOther) })
                : tw('browserRoutingAutoMobile');
        const nextPref: BrowserRoutingPreference =
          routingPref.mode === 'auto' ? { mode: 'cloud' } : { mode: 'auto' };
        const actionLabel =
          routingPref.mode === 'auto' ? tw('browserRoutingUseCloud') : tw('browserRoutingSwitchAuto');
        return (
          <View style={[styles.routingStrip, { backgroundColor: colors.surface, borderBottomColor: colors.border }]}>
            <View style={[styles.liveDot, { backgroundColor: colors.success }]} />
            <Text style={[styles.routingStripText, { color: colors.textMuted }]} numberOfLines={1}>
              {summary}
            </Text>
            <Pressable
              disabled={routingBusy}
              onPress={() => void handleSetMobileRouting(nextPref)}
              style={[styles.routingChip, { borderColor: colors.border, backgroundColor: colors.raised, opacity: routingBusy ? 0.5 : 1 }]}
            >
              <Text style={[styles.routingChipText, { color: colors.text }]}>{actionLabel}</Text>
            </Pressable>
          </View>
        );
      })()}

      {/* Collapsible Agent Driving / Takeover Banner */}
      {state.agentStatus === 'parked' ? (
        <View style={[styles.agentBanner, { backgroundColor: colors.raised, borderBottomColor: colors.border }]}>
          <View style={styles.agentBannerLeft}>
            <Text style={[styles.agentBannerText, { color: colors.text }]}>{tw('browserRunParked')}</Text>
          </View>
        </View>
      ) : isDriving || isTakeover ? (
        <View
          style={[
            styles.agentBanner,
            {
              backgroundColor: isTakeover ? colors.bannerBg : colors.active,
              borderBottomColor: isTakeover ? colors.warning : colors.border,
            },
          ]}
        >
          <View style={styles.agentBannerLeft}>
            {isTakeover ? (
              <Hand size={14} color={colors.warning} strokeWidth={2} />
            ) : (
              <View style={[styles.miniDot, { backgroundColor: colors.accent }]} />
            )}
            <Text style={[styles.agentBannerText, { color: colors.text }]} numberOfLines={2}>
              {isTakeover
                ? (state.agentReason ? tw('browserTakeoverBanner', { reason: state.agentReason }) : tw('browserTakeoverGeneric'))
                : (state.agentReason || tw('browserDrivingBanner', { domain }))}
            </Text>
          </View>
          {state.activeRunId ? (
            <Pressable
              onPress={() => void handleBannerAction()}
              disabled={bannerBusy}
              style={[
                styles.agentBannerBtn,
                { backgroundColor: isTakeover ? colors.warning : colors.send },
              ]}
            >
              {bannerBusy ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <Text style={[styles.agentBannerBtnText, { color: isTakeover ? '#FFFFFF' : colors.sendInk }]}>
                  {isTakeover ? tw('browserHandBackAction') : tw('browserTakeOverAction')}
                </Text>
              )}
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Google OAuth disallowed_useragent smart fallback banner */}
      {state.oauthBlockedProvider ? (
        <View style={[styles.oauthBanner, { backgroundColor: colors.bannerBg, borderBottomColor: colors.warning }]}>
          <Text style={[styles.oauthBannerText, { color: colors.text }]}>{tw('browserOAuthBlocked')}</Text>
          <Pressable
            onPress={handleSwitchToCloudAfterOAuth}
            style={[styles.agentBannerBtn, { backgroundColor: colors.warning }]}
          >
            <Text style={[styles.agentBannerBtnText, { color: '#FFFFFF' }]}>{tw('browserSwitchToCloud')}</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Main Web Content Area: Native WebView (kept mounted!) + Cloud Browser overlay */}
      <View style={styles.webContentWrap}>
        {hasNativeView && DigbyBrowserNativeView ? (
          <View
            style={[
              StyleSheet.absoluteFill,
              state.mode !== 'native' && styles.behindCloudLayer,
            ]}
            pointerEvents={state.mode === 'native' ? 'auto' : 'none'}
          >
            <DigbyBrowserNativeView
              style={styles.flex}
              desktopMode={state.desktopSite}
              onStateChange={handleNativeState}
              onAgentResult={handleNativeAgentResult}
              onOAuthBlocked={handleNativeOAuthBlocked}
            />
            {!state.url && state.agentStatus === 'idle' ? (
              <View style={[styles.emptyOverlay, { backgroundColor: colors.bg }]} pointerEvents="none">
                <Globe size={30} color={colors.textFaint} strokeWidth={1.5} />
                <Text style={[styles.emptyTitle, { color: colors.text }]}>{tw('browserNativeTitle')}</Text>
                <Text style={[styles.emptyHint, { color: colors.textFaint }]}>{tw('browserNativeEmptyHint')}</Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {state.mode === 'cloud' ? (
          <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg }]}>
            <ScrollView
              contentContainerStyle={[
                styles.cloudScroll,
                cloudKeyboardInset > 0 && { paddingBottom: 24 + cloudKeyboardInset },
              ]}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
            >
              {cloudLoading ? (
                <View style={styles.centerPad}>
                  <DigbySpinner size={32} />
                </View>
              ) : cloudFrame?.screenshotBase64 ? (
                <View style={{ gap: 10 }}>
                  <Pressable
                    onLayout={(e) => {
                      const { width: bw, height: bh } = e.nativeEvent.layout;
                      if (bw > 0 && bh > 0) setFrameBoxSize({ width: bw, height: bh });
                    }}
                    onPress={(e) => void handleCloudFrameTap(e.nativeEvent.locationX, e.nativeEvent.locationY)}
                    disabled={cloudBusy}
                    style={[styles.cloudFrameBox, { borderColor: colors.border, backgroundColor: colors.surface }]}
                  >
                    <Image
                      source={{ uri: `data:${cloudFrame.mime || 'image/jpeg'};base64,${cloudFrame.screenshotBase64}` }}
                      style={styles.cloudFrameImg}
                      resizeMode="contain"
                      onLoad={(e) => {
                        const src = e.nativeEvent?.source;
                        if (src?.width && src?.height) setFrameNaturalSize({ width: src.width, height: src.height });
                      }}
                    />
                  </Pressable>
                  <Text style={[styles.tapHint, { color: colors.textFaint }]}>{tw('browserTapHint')}</Text>
                  <View style={styles.cloudTypeRow}>
                    <TextInput
                      value={cloudTypeDraft}
                      onChangeText={setCloudTypeDraft}
                      placeholder={tw('browserTypePlaceholder')}
                      placeholderTextColor={colors.textFaint}
                      secureTextEntry={cloudHideType}
                      autoCapitalize="none"
                      autoCorrect={false}
                      returnKeyType="send"
                      onSubmitEditing={() => void handleSendCloudText()}
                      style={[styles.cloudTypeInput, { borderColor: colors.border, color: colors.text, backgroundColor: colors.raised }]}
                    />
                    <Pressable onPress={() => setCloudHideType((v) => !v)} style={styles.iconBtn}>
                      {cloudHideType ? (
                        <Eye size={15} color={colors.textMuted} strokeWidth={1.8} />
                      ) : (
                        <EyeOff size={15} color={colors.textMuted} strokeWidth={1.8} />
                      )}
                    </Pressable>
                    <Pressable
                      onPress={() => void handleSendCloudText()}
                      disabled={cloudBusy || !cloudTypeDraft}
                      style={[styles.smallBtn, { backgroundColor: colors.send, opacity: cloudBusy || !cloudTypeDraft ? 0.5 : 1 }]}
                    >
                      <Text style={[styles.smallBtnText, { color: colors.sendInk }]}>{tw('browserSendText')}</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => void handleSendCloudEnter()}
                      disabled={cloudBusy}
                      style={[styles.smallBtn, { borderWidth: 1, borderColor: colors.border }]}
                    >
                      <Text style={[styles.smallBtnText, { color: colors.textMuted }]}>{tw('browserEnterKey')}</Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View style={styles.centerPad}>
                  <Cloud size={28} color={colors.textFaint} strokeWidth={1.6} />
                  <Text style={[styles.emptyHint, { color: colors.textFaint, marginTop: 8 }]}>
                    {cloudStatus && !cloudStatus.available ? tw('browserUnavailable') : tw('browserCloudHint')}
                  </Text>
                </View>
              )}
            </ScrollView>
          </View>
        ) : null}
      </View>

      {/* Voice Co-Browsing Overlay Footer */}
      {onToggleVoiceMic ? (
        <View
          style={[
            styles.voiceFooter,
            {
              borderTopColor: colors.border,
              backgroundColor: colors.raised,
              paddingBottom: Math.max(8, insets.bottom),
            },
          ]}
        >
          <Pressable
            onPress={onToggleVoiceMic}
            style={[
              styles.voiceSteerBtn,
              {
                backgroundColor: isRecordingVoice ? colors.danger : colors.hover,
                borderColor: isRecordingVoice ? colors.danger : colors.border,
              },
            ]}
            accessibilityRole="button"
            accessibilityState={{ busy: isTranscribingVoice }}
            accessibilityLabel={
              isTranscribingVoice ? tw('browserVoiceTranscribing') : tw('browserVoiceSteerHint')
            }
          >
            {isTranscribingVoice ? (
              <ActivityIndicator size="small" color={colors.text} />
            ) : isRecordingVoice ? (
              <Square size={13} color="#FFFFFF" fill="#FFFFFF" />
            ) : (
              <Mic size={14} color={colors.text} strokeWidth={1.9} />
            )}
            <Text
              style={[
                styles.voiceSteerText,
                { color: isRecordingVoice ? '#FFFFFF' : colors.textMuted },
              ]}
              numberOfLines={1}
            >
              {isTranscribingVoice
                ? tw('browserVoiceTranscribing')
                : isRecordingVoice
                  ? tw('browserVoiceListening')
                  : tw('browserVoiceSteerHint')}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  // iPad / tablet side-by-side split pane (or hidden offscreen mount when closed so agent commands still work!)
  if (isSplitLayout) {
    if (state.detent === 'closed') {
      if (!hasNativeView) return null;
      return (
        <View
          style={[styles.offscreenSplitHost, { width: Math.min(520, Math.round(winWidth * 0.44)), height: winHeight }]}
          pointerEvents="none"
        >
          {innerContent}
        </View>
      );
    }
    return (
      <View
        style={[
          styles.splitPane,
          {
            width: Math.min(560, Math.max(380, Math.round(winWidth * 0.44))),
            borderLeftColor: colors.border,
          },
        ]}
      >
        {innerContent}
      </View>
    );
  }

  // Phone: always-mounted animated detent bottom sheet (never unmounted when closed!)
  return (
    <Animated.View
      pointerEvents={state.detent === 'closed' ? 'none' : 'box-none'}
      style={[
        styles.phoneSheetWrap,
        {
          height: sheetHeight,
          top: insets.top + 12,
          transform: [{ translateY }],
        },
      ]}
    >
      {innerContent}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  panelRoot: {
    flex: 1,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  phoneSheetWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 40,
    elevation: 16,
    shadowColor: '#000',
    shadowOpacity: 0.22,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: -4 },
  },
  splitPane: {
    height: '100%',
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
  offscreenSplitHost: {
    position: 'absolute',
    left: -9999,
    top: 0,
    opacity: 0.01,
  },
  grabArea: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 8,
    paddingBottom: 4,
  },
  grabPill: {
    width: 38,
    height: 4,
    borderRadius: 2,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  modeSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 3,
    borderRadius: 10,
    gap: 2,
  },
  modeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
  },
  modeBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  topRowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  urlInput: {
    flex: 1,
    height: 36,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 0,
    textAlignVertical: 'center',
    includeFontPadding: false,
    fontSize: 13,
  },
  progressTrack: {
    height: 2,
    width: '100%',
  },
  progressFill: {
    height: 2,
  },
  routingStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  routingStripText: {
    flex: 1,
    fontSize: 11.5,
    fontWeight: '500',
  },
  routingChip: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  routingChipText: {
    fontSize: 11,
    fontWeight: '600',
  },
  agentBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  agentBannerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  agentBannerText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '500',
  },
  agentBannerBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    minHeight: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  agentBannerBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  oauthBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  oauthBannerText: {
    flex: 1,
    fontSize: 12,
  },
  webContentWrap: {
    flex: 1,
    position: 'relative',
  },
  behindCloudLayer: {
    opacity: 0.01,
  },
  emptyOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    gap: 8,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  emptyHint: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 19,
  },
  cloudScroll: {
    padding: 12,
    flexGrow: 1,
  },
  centerPad: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 40,
  },
  cloudFrameBox: {
    width: '100%',
    aspectRatio: 9 / 16,
    maxHeight: 540,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  cloudFrameImg: {
    width: '100%',
    height: '100%',
  },
  tapHint: {
    fontSize: 12,
    textAlign: 'center',
  },
  cloudTypeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  cloudTypeInput: {
    flex: 1,
    height: 36,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 0,
    textAlignVertical: 'center',
    includeFontPadding: false,
    fontSize: 13,
  },
  smallBtn: {
    paddingHorizontal: 10,
    height: 34,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  smallBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  voiceFooter: {
    paddingHorizontal: 12,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  voiceSteerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 38,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
  },
  voiceSteerText: {
    fontSize: 13,
    fontWeight: '500',
  },
  miniPill: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 14,
    marginBottom: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  miniDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  miniText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '500',
  },
  miniCta: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  miniCtaText: {
    fontSize: 12,
    fontWeight: '700',
  },
});
