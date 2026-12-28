import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  INITIAL_MOBILE_BROWSER_STATE,
  detectMobileBrowserPlatform,
  domainFromUrl,
  makeMobileBrowserClientId,
  normalizeUserBrowserUrl,
  parseNativeAgentResult,
  recommendedCloudViewport,
  reduceMobileBrowserState,
  shouldKeepMobileScreenAwake,
  shouldMaintainMobileBrowserPresence,
  shouldParkObservedBrowserRun,
} from './mobile-browser-bridge';

describe('mobile-browser-bridge pure helpers', () => {
  it('detects ios / ipados / android platforms and builds valid client IDs', () => {
    assert.equal(detectMobileBrowserPlatform('ios', false), 'ios');
    assert.equal(detectMobileBrowserPlatform('ios', true), 'ipados');
    assert.equal(detectMobileBrowserPlatform('android', false), 'android');

    const id = makeMobileBrowserClientId('abc123def456');
    assert.match(id, /^[a-zA-Z0-9_-]{8,80}$/);
    assert.ok(id.startsWith('mb_'));
  });

  it('normalizes http(s) URLs and blocks dangerous schemes', () => {
    assert.equal(normalizeUserBrowserUrl('digby.ai'), 'https://digby.ai/');
    assert.equal(normalizeUserBrowserUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
    assert.equal(normalizeUserBrowserUrl('javascript:alert(1)'), null);
    assert.equal(normalizeUserBrowserUrl('file:///etc/passwd'), null);
    assert.equal(normalizeUserBrowserUrl('data:text/html,hi'), null);
    assert.equal(normalizeUserBrowserUrl('   '), null);
    assert.equal(domainFromUrl('https://www.united.com/en/us'), 'united.com');
    assert.equal(domainFromUrl(''), 'Digby Browser');
  });

  it('enforces foreground-only presence and driving-only keep-awake', () => {
    assert.equal(
      shouldMaintainMobileBrowserPresence({ signedIn: true, appState: 'active', hasNativeBrowser: true }),
      true,
    );
    assert.equal(
      shouldMaintainMobileBrowserPresence({ signedIn: true, appState: 'background', hasNativeBrowser: true }),
      false,
    );
    assert.equal(
      shouldMaintainMobileBrowserPresence({ signedIn: true, appState: 'inactive', hasNativeBrowser: true }),
      false,
    );
    assert.equal(
      shouldMaintainMobileBrowserPresence({ signedIn: false, appState: 'active', hasNativeBrowser: true }),
      false,
    );
    assert.equal(
      shouldKeepMobileScreenAwake({ agentStatus: 'driving', mode: 'native' }),
      true,
    );
    assert.equal(
      shouldKeepMobileScreenAwake({ agentStatus: 'takeover', mode: 'native' }),
      false,
    );
    assert.equal(
      shouldKeepMobileScreenAwake({ agentStatus: 'driving', mode: 'cloud' }),
      false,
    );
  });

  // Ticket f5af66c9 replay: the chat run ends while the banner offers Take
  // over — the hosted tab is closed by then, so the button must go and the
  // banner must say takeover is run-only (never a clickable no-op).
  it('f5af66c9 replay: a parked run drops activeRunId and keeps the view where it was', () => {
    let s = reduceMobileBrowserState(INITIAL_MOBILE_BROWSER_STATE, { type: 'cloud_observation', runId: 'br_9', driver: 'hosted', url: 'https://www.pinterest.com/login/' });
    s = reduceMobileBrowserState(s, { type: 'cloud_observation', runId: 'br_9', driver: 'hosted', url: 'https://www.pinterest.com/login/', takeoverState: 'offered', takeoverReason: 'Sign in' });
    assert.equal(s.agentStatus, 'takeover');
    assert.equal(s.activeRunId, 'br_9');
    s = reduceMobileBrowserState(s, { type: 'agent_status', status: 'parked' });
    assert.equal(s.agentStatus, 'parked');
    assert.equal(s.activeRunId, null);
    assert.equal(s.agentReason, null);
    assert.equal(s.url, 'https://www.pinterest.com/login/');
    assert.equal(s.mode, 'cloud');
  });

  // f5af66c9 conductor review: a run-ended park must only touch the browser
  // run that ended. An ordinary text-only turn (browser idle) and a park
  // naming a different run than the active one leave the state untouched.
  it('f5af66c9 replay: an idle banner stays idle on a run-ended park (text-only turn)', () => {
    const idle = reduceMobileBrowserState(INITIAL_MOBILE_BROWSER_STATE, { type: 'set_detent', detent: 'closed' });
    const s = reduceMobileBrowserState(idle, { type: 'agent_status', status: 'parked', runId: null });
    assert.equal(s, idle);
    assert.equal(s.agentStatus, 'idle');
    assert.equal(s.detent, 'closed');
  });

  it('f5af66c9 replay: a park for a different run id does not end the active run', () => {
    let s = reduceMobileBrowserState(INITIAL_MOBILE_BROWSER_STATE, { type: 'cloud_observation', runId: 'br_1', driver: 'hosted', url: 'https://a.test/', takeoverState: 'offered', takeoverReason: 'Sign in' });
    const before = s;
    // A late end signal from an older run (br_0) while br_1 drives: unchanged.
    s = reduceMobileBrowserState(s, { type: 'agent_status', status: 'parked', runId: 'br_0' });
    assert.equal(s, before);
    assert.equal(s.agentStatus, 'takeover');
    assert.equal(s.activeRunId, 'br_1');
    // The end signal for the active run itself parks it.
    s = reduceMobileBrowserState(s, { type: 'agent_status', status: 'parked', runId: 'br_1' });
    assert.equal(s.agentStatus, 'parked');
    assert.equal(s.activeRunId, null);
  });

  // f5af66c9 conductor re-review #2: a new hosted browser run must not inherit
  // the previous run's "ended" banner. Ordinary observations carry a new run
  // id and no takeover state; only a late observation still naming the parked
  // run keeps the park.
  it('f5af66c9 replay: a new hosted run un-parks the banner the previous run left', () => {
    let s = reduceMobileBrowserState(INITIAL_MOBILE_BROWSER_STATE, { type: 'cloud_observation', runId: 'br_1', driver: 'hosted', url: 'https://a.test/', takeoverState: 'offered', takeoverReason: 'Sign in' });
    s = reduceMobileBrowserState(s, { type: 'agent_status', status: 'parked', runId: 'br_1' });
    assert.equal(s.agentStatus, 'parked');
    // A late stale observation of the parked run does not revive it.
    s = reduceMobileBrowserState(s, { type: 'cloud_observation', runId: 'br_1', driver: 'hosted', url: 'https://a.test/' });
    assert.equal(s.agentStatus, 'parked');
    // The next run's first ordinary observation clears the park.
    s = reduceMobileBrowserState(s, { type: 'cloud_observation', runId: 'br_2', driver: 'hosted', url: 'https://b.test/' });
    assert.equal(s.agentStatus, 'driving');
    assert.equal(s.activeRunId, 'br_2');
    assert.equal(s.parkedRunId, null);
    assert.equal(s.url, 'https://b.test/');
  });

  // f5af66c9 conductor re-review #3: takeover states arrive on the SAME
  // observation channel, so a late 'offered' / 'active' must not restore the
  // hand-back button for a dead run and a late 'ended' must not un-park it.
  it('f5af66c9 replay: same-run offered / active / ended replays cannot revive the parked run', () => {
    const park = () => {
      let s = reduceMobileBrowserState(INITIAL_MOBILE_BROWSER_STATE, { type: 'cloud_observation', runId: 'br_1', driver: 'hosted', url: 'https://a.test/', takeoverState: 'offered', takeoverReason: 'Sign in' });
      s = reduceMobileBrowserState(s, { type: 'agent_status', status: 'parked', runId: 'br_1' });
      assert.equal(s.agentStatus, 'parked');
      assert.equal(s.parkedRunId, 'br_1');
      assert.equal(s.activeRunId, null);
      return s;
    };
    const before = park();
    for (const takeoverState of ['offered', 'active', 'ended'] as const) {
      const s = reduceMobileBrowserState(park(), { type: 'cloud_observation', runId: 'br_1', driver: 'hosted', url: 'https://a.test/late', takeoverState, takeoverReason: 'Sign in' });
      assert.deepEqual(s, before, `takeoverState=${takeoverState}`);
      assert.equal(s.agentStatus, 'parked', `takeoverState=${takeoverState}`);
      assert.equal(s.activeRunId, null, `takeoverState=${takeoverState}`);
      assert.equal(s.parkedRunId, 'br_1', `takeoverState=${takeoverState}`);
      assert.equal(s.url, 'https://a.test/', `takeoverState=${takeoverState}`);
      assert.equal(s.mode, 'cloud', `takeoverState=${takeoverState}`);
    }
    // Conductor re-review #4: an observation with NO run id (adapter drops a
    // non-string data.runId) cannot prove it is a new run — dropped while parked.
    for (const takeoverState of ['offered', 'active', 'ended'] as const) {
      const s = reduceMobileBrowserState(park(), { type: 'cloud_observation', driver: 'hosted', url: 'https://a.test/anon', takeoverState, takeoverReason: 'Sign in' });
      assert.equal(s.agentStatus, 'parked', `no-run-id takeoverState=${takeoverState}`);
      assert.equal(s.activeRunId, null, `no-run-id takeoverState=${takeoverState}`);
      assert.equal(s.parkedRunId, 'br_1', `no-run-id takeoverState=${takeoverState}`);
      assert.equal(s.url, 'https://a.test/', `no-run-id takeoverState=${takeoverState}`);
      assert.equal(s.mode, 'cloud', `no-run-id takeoverState=${takeoverState}`);
    }
    // A NEW run's takeover state still applies after the park.
    const fresh = reduceMobileBrowserState(park(), { type: 'cloud_observation', runId: 'br_2', driver: 'hosted', url: 'https://b.test/', takeoverState: 'active', takeoverReason: 'Sign in' });
    assert.equal(fresh.agentStatus, 'takeover');
    assert.equal(fresh.activeRunId, 'br_2');
    assert.equal(fresh.agentReason, 'Sign in');
    assert.equal(fresh.url, 'https://b.test/');
  });

  // f5af66c9 conductor re-review: the observation marker is keyed to (chatId,
  // stream generation) and consumed only by the ending stream that recorded
  // it. Chat A hosted run observes the browser → switch to chat B → an
  // unrelated turn in B completes: B's complete must not park A's banner.
  it('f5af66c9 replay: chat switch then an unrelated turn does not park the other chat run', () => {
    const markerA = { runId: 'br_A', chatId: 'chat-A', gen: 4 };
    // A's own stream ends (same chat + generation): parks br_A.
    assert.equal(shouldParkObservedBrowserRun(markerA, { chatId: 'chat-A', gen: 4 }), true);
    // Chat B's unrelated completion (different chat, different generation).
    assert.equal(shouldParkObservedBrowserRun(markerA, { chatId: 'chat-B', gen: 6 }), false);
    // Same generation number on a different chat: still not this marker's stream.
    assert.equal(shouldParkObservedBrowserRun(markerA, { chatId: 'chat-B', gen: 4 }), false);
    // A handed-off completion leaves the marker; the next unrelated completion
    // (different stream) must not consume it.
    const markerBg = { runId: 'br_bg', chatId: 'chat-B', gen: 9 };
    assert.equal(shouldParkObservedBrowserRun(markerBg, { chatId: 'chat-B', gen: 10 }), false);
    assert.equal(shouldParkObservedBrowserRun(markerBg, { chatId: 'chat-B', gen: 9 }), true);
  });

  // Recovery exhaustion ends a stream that never emitted `complete`: its park
  // must be judged against THAT stream's generation, not a stale terminal ref.
  it('f5af66c9 replay: recovery exhaustion parks the run its own stream observed', () => {
    const marker = { runId: 'br_r', chatId: 'chat-A', gen: 3 };
    const staleTerminalGen = 0;
    assert.equal(shouldParkObservedBrowserRun(marker, { chatId: 'chat-A', gen: staleTerminalGen }), false);
    assert.equal(shouldParkObservedBrowserRun(marker, { chatId: 'chat-A', gen: 3 }), true);
  });

  it('f5af66c9 pin: every park call site names the ending stream (chatId, gen)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'components', 'FrontierWorkspace.tsx'), 'utf8');
    const calls = src.match(/parkMobileBrowserRunRef\.current\(([^;]*)\);/g) ?? [];
    // 4 terminal paths: recovery exhausted, recovery settled, stream error, complete.
    assert.equal(calls.length, 4, calls.join('\n'));
    for (const c of calls) {
      assert.match(c, /\{ chatId: [^,]+, gen(: [^}]+)? \}/, c);
    }
    // The park helper must not read the last-terminal ref as the ending gen.
    const helper = src.slice(src.indexOf('parkMobileBrowserRunRef.current = (ended)'));
    assert.doesNotMatch(helper.slice(0, 600), /streamTerminatedGenRef/);
  });

  it('transitions sheet detents on driving, takeover, OAuth block, and idle', () => {
    let s = INITIAL_MOBILE_BROWSER_STATE;
    s = reduceMobileBrowserState(s, { type: 'agent_status', status: 'driving', runId: 'br_1', reason: 'Checking prices' });
    assert.equal(s.agentStatus, 'driving');
    assert.equal(s.detent, 'peek');
    assert.equal(s.activeRunId, 'br_1');

    s = reduceMobileBrowserState(s, { type: 'agent_command', name: 'navigate', url: 'https://example.com' });
    assert.equal(s.stepCount, 1);
    assert.equal(s.url, 'https://example.com');

    // Takeover auto-expands sheet to full interactive height.
    s = reduceMobileBrowserState(s, { type: 'agent_status', status: 'takeover', runId: 'br_1', reason: 'Complete 2FA' });
    assert.equal(s.agentStatus, 'takeover');
    assert.equal(s.detent, 'full');
    assert.equal(s.agentReason, 'Complete 2FA');

    // Google OAuth block triggers cloud fallback prompt and clears on switch to cloud.
    s = reduceMobileBrowserState(s, { type: 'oauth_blocked', provider: 'google', url: 'https://accounts.google.com/v3/signin' });
    assert.equal(s.oauthBlockedProvider, 'google');
    s = reduceMobileBrowserState(s, { type: 'set_mode', mode: 'cloud' });
    assert.equal(s.mode, 'cloud');
    assert.equal(s.oauthBlockedProvider, null);

    // Idle resets active run and step count.
    s = reduceMobileBrowserState(s, { type: 'agent_status', status: 'idle' });
    assert.equal(s.agentStatus, 'idle');
    assert.equal(s.activeRunId, null);
    assert.equal(s.stepCount, 0);
  });

  it('parses native JSON results defensively and selects mobile vs tablet cloud viewports', () => {
    const ok = parseNativeAgentResult('{"ok":true,"result":{"url":"https://digby.ai"}}');
    assert.equal(ok.ok, true);
    assert.equal(ok.result?.url, 'https://digby.ai');

    const bad = parseNativeAgentResult('{not-json');
    assert.equal(bad.ok, false);
    assert.ok(bad.error);

    const phoneVp = recommendedCloudViewport(390, 844);
    assert.equal(phoneVp.width, 390);
    assert.ok(phoneVp.height >= 640 && phoneVp.height <= 860);

    const ipadVp = recommendedCloudViewport(1024, 768);
    assert.deepEqual(ipadVp, { width: 1280, height: 900 });
  });

  it('pins byte-for-byte parity between DigbyNative pod and DigbyWidget ActivityKit attributes', () => {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const podFile = path.join(root, 'modules/digby-native/ios/DigbyBrowserActivityAttributes.swift');
    const widgetFile = path.join(root, 'targets/widget/DigbyBrowserActivityAttributes.swift');
    const podSrc = fs.readFileSync(podFile, 'utf8');
    const widgetSrc = fs.readFileSync(widgetFile, 'utf8');
    assert.equal(podSrc, widgetSrc, 'ActivityKit attributes struct must stay identical across main pod and widget extension');
  });
});
