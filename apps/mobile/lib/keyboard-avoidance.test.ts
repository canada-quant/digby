import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  computeKavPaddingBottom,
  computePageSheetKeyboardOffset,
  computeStackHeaderKeyboardOffset,
} from './keyboard-avoidance';

const readMobile = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

describe('keyboard-avoidance geometry & regression pins', () => {
  it('REGRESSION (1.0.3): direct-child KAV avoids the full iOS keyboard while an intermediate wrapper buries the composer', () => {
    // iPhone 16 Pro: window 874pt, Dynamic Island topInset 62pt, header 54 + 62 = 116pt,
    // iOS keyboard height 336pt (screenY = 874 - 336 = 538pt).
    const windowHeight = 874;
    const headerHeight = 54 + 62; // 116pt
    const keyboardHeight = 336;
    const keyboardScreenY = windowHeight - keyboardHeight; // 538pt
    const bodyHeight = windowHeight - headerHeight; // 758pt

    // Pre-fix bug: wrapping KAV inside a flex <View> below the header reset frameY to 0
    // while keyboardVerticalOffset stayed 0, leaving paddingBottom 116pt short (burying the ~110pt composer).
    const buggyPadding = computeKavPaddingBottom({
      frameY: 0,
      frameHeight: bodyHeight,
      keyboardScreenY,
      keyboardVerticalOffset: 0,
    });
    assert.equal(buggyPadding, keyboardHeight - headerHeight);
    assert.ok(buggyPadding < keyboardHeight - 100, 'reproduces the ~116pt composer burial');

    // Fix: KAV is a direct child of the full-screen root view (frameY = headerHeight),
    // so frameY + frameHeight === windowHeight and paddingBottom === exact keyboardHeight.
    const fixedPadding = computeKavPaddingBottom({
      frameY: headerHeight,
      frameHeight: bodyHeight,
      keyboardScreenY,
      keyboardVerticalOffset: 0,
    });
    assert.equal(fixedPadding, keyboardHeight);

    // Offline banner visible (+34pt): direct-child KAV's frameY grows by 34 and height shrinks by 34;
    // sum stays windowHeight so keyboard avoidance stays exact.
    const offlineBannerHeight = 34;
    const offlinePadding = computeKavPaddingBottom({
      frameY: headerHeight + offlineBannerHeight,
      frameHeight: bodyHeight - offlineBannerHeight,
      keyboardScreenY,
      keyboardVerticalOffset: 0,
    });
    assert.equal(offlinePadding, keyboardHeight);
  });

  it('computes exact stack header offsets for iOS phones, iPads, landscape, modals, and Android', () => {
    // iPhone 16 Pro portrait (Dynamic Island)
    assert.equal(computeStackHeaderKeyboardOffset({ platform: 'ios', topInset: 62, width: 402, height: 874 }), 106);
    // iPhone SE portrait
    assert.equal(computeStackHeaderKeyboardOffset({ platform: 'ios', topInset: 20, width: 375, height: 667 }), 64);
    // iPhone landscape
    assert.equal(computeStackHeaderKeyboardOffset({ platform: 'ios', topInset: 0, width: 874, height: 402 }), 32);
    // iPad portrait
    assert.equal(
      computeStackHeaderKeyboardOffset({ platform: 'ios', topInset: 24, width: 820, height: 1180, isPad: true }),
      74
    );
    // Modal stack screen (e.g. /server)
    assert.equal(
      computeStackHeaderKeyboardOffset({ platform: 'ios', topInset: 59, width: 393, height: 852, modal: true }),
      115
    );
    // Android edge-to-edge (API 35+): fullHeight - header - (fullHeight - ime - header) === ime
    const androidOffset = computeStackHeaderKeyboardOffset({ platform: 'android', topInset: 32 });
    assert.equal(androidOffset, 88);
    const androidEdgeToEdgePadding = computeKavPaddingBottom({
      frameY: 0,
      frameHeight: 800 - androidOffset,
      keyboardScreenY: 800 - 290,
      keyboardVerticalOffset: androidOffset,
    });
    assert.equal(androidEdgeToEdgePadding, 290);
    // Android pre-35 adjustResize: window already shrunk to visibleBottom - header -> 0 double padding
    const androidResizePadding = computeKavPaddingBottom({
      frameY: 0,
      frameHeight: 800 - 290 - androidOffset,
      keyboardScreenY: 800 - 290,
      keyboardVerticalOffset: androidOffset,
    });
    assert.equal(androidResizePadding, 0);
  });

  it('computes iOS pageSheet offsets and returns 0 on Android modals', () => {
    assert.equal(computePageSheetKeyboardOffset('ios', 59), 59);
    assert.equal(computePageSheetKeyboardOffset('ios', 20), 44);
    assert.equal(computePageSheetKeyboardOffset('android', 32), 0);
  });

  it('FrontierWorkspace mounts KeyboardAvoidingView directly inside root screen (never nested below a wrapper View)', () => {
    const ws = readMobile('components/FrontierWorkspace.tsx');
    // Match the OfflineBanner → KeyboardAvoidingView transition directly with no wrapper <View> between them.
    assert.match(
      ws,
      /<OfflineBanner visible=\{!online\} \/>\s*<KeyboardAvoidingView\s+style=\{\[styles\.flex,\s*mobileBrowser\.isSplitLayout && \{ flexDirection: 'row' \}\]\}/,
      'KeyboardAvoidingView must be a direct child of the full-screen root View right after OfflineBanner so onLayout frame.y includes header height'
    );
  });

  it('Stack screens with TextInputs use dynamic stack header / pageSheet keyboard offsets', () => {
    for (const rel of [
      'app/settings.tsx',
      'app/inbox.tsx',
      'app/agent/[id].tsx',
      'app/share.tsx',
      'app/server.tsx',
    ]) {
      const src = readMobile(rel);
      assert.ok(src.includes('<KeyboardAvoidingView'), `${rel} must wrap content in KeyboardAvoidingView`);
      assert.ok(
        src.includes('computeStackHeaderKeyboardOffset'),
        `${rel} must pass computeStackHeaderKeyboardOffset to keyboardVerticalOffset`
      );
    }

    for (const rel of ['app/notes.tsx', 'app/schedules.tsx']) {
      const src = readMobile(rel);
      assert.ok(src.includes('<KeyboardAvoidingView'), `${rel} must wrap modal editor in KeyboardAvoidingView`);
      assert.ok(
        src.includes('computePageSheetKeyboardOffset'),
        `${rel} must pass computePageSheetKeyboardOffset for iOS pageSheet modals`
      );
      assert.ok(src.includes('behavior="padding"'), `${rel} must use behavior="padding" on both iOS and Android`);
    }
  });
});
