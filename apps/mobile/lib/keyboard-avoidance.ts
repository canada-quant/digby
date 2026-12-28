/**
 * Keyboard avoidance geometry helpers for iOS & Android (Expo SDK 58 / RN 0.88).
 *
 * React Native's `<KeyboardAvoidingView behavior="padding">` computes its bottom
 * padding as:
 *
 *   bottom = Math.max(frame.y + frame.height - (keyboardFrame.screenY - keyboardVerticalOffset), 0)
 *
 * Crucially, `frame` comes from `onLayout` and is RELATIVE TO THE IMMEDIATE
 * PARENT VIEW — NOT the window — whereas `keyboardFrame.screenY` is in window
 * coordinates (RCTKeyboardObserver converts UIKeyboardFrameEndUserInfoKey to
 * RCTKeyWindow coordinates; Android ReactRootView reports mVisibleViewArea.bottom).
 *
 * Therefore:
 *   1. When a full-screen screen (`headerShown: false`, e.g. FrontierWorkspace)
 *      renders `<KeyboardAvoidingView>` as a DIRECT child of the full-screen root
 *      view, `frame.y` ALREADY includes any sibling top header / OfflineBanner,
 *      so `frame.y + frame.height === windowHeight` and `keyboardVerticalOffset`
 *      is `0`. Wrapping `<KeyboardAvoidingView>` in an intermediate flex `<View>`
 *      below a header resets `frame.y` to `0` and leaves the composer buried
 *      under the keyboard by the full header height (~113–116pt on modern iPhones).
 *   2. When a pushed Expo Router `<Stack.Screen>` has a native header
 *      (`headerShown: true`), its content view starts below the header (`frame.y = 0`),
 *      so `keyboardVerticalOffset` must equal the native header height.
 *   3. When an iOS `<Modal presentationStyle="pageSheet">` presents a sheet,
 *      UIKit insets the sheet below the status bar (~topInset), so a
 *      `<KeyboardAvoidingView>` inside the sheet needs that top offset on iOS.
 */

export interface StackHeaderOffsetInput {
  platform: string;
  topInset: number;
  width?: number;
  height?: number;
  isPad?: boolean;
  modal?: boolean;
}

/**
 * Exact `keyboardVerticalOffset` for a `<KeyboardAvoidingView behavior="padding">`
 * mounted as the root child of an Expo Router `<Stack.Screen>` with a visible
 * native header (`headerShown: true`).
 *
 * Works identically on iOS (all iPhone/iPad models, portrait/landscape, modal
 * sheets) and Android (both API 35+ edge-to-edge and pre-35 `adjustResize`,
 * where the shrunk height cancels the offset so there is zero double-padding).
 */
export function computeStackHeaderKeyboardOffset({
  platform,
  topInset,
  width = 390,
  height = 844,
  isPad = false,
  modal = false,
}: StackHeaderOffsetInput): number {
  const safeTop = Math.max(0, Math.round(topInset || 0));
  if (platform === 'ios') {
    const isLandscape = width > height;
    const barHeight = modal ? 56 : isPad ? 50 : isLandscape ? 32 : 44;
    return safeTop + barHeight;
  }
  if (platform === 'android') {
    return safeTop + 56;
  }
  return 0;
}

/**
 * Exact `keyboardVerticalOffset` for a `<KeyboardAvoidingView behavior="padding">`
 * mounted inside an iOS `<Modal presentationStyle="pageSheet">` with a custom
 * in-modal header. On iOS, UIKit presents pageSheets offset below the status
 * bar (~topInset); on Android, RN `<Modal>` starts at window Y = 0.
 */
export function computePageSheetKeyboardOffset(platform: string, topInset: number): number {
  if (platform !== 'ios') return 0;
  return Math.max(Math.round(topInset || 0), 44);
}

/**
 * Mirrors React Native's `KeyboardAvoidingView._relativeKeyboardHeight` for
 * `behavior="padding"` so unit tests can assert exact overlap math across
 * device geometries.
 */
export function computeKavPaddingBottom(params: {
  frameY: number;
  frameHeight: number;
  keyboardScreenY: number;
  keyboardVerticalOffset?: number;
}): number {
  const offset = params.keyboardVerticalOffset ?? 0;
  const keyboardY = params.keyboardScreenY - offset;
  return Math.max(params.frameY + params.frameHeight - keyboardY, 0);
}
