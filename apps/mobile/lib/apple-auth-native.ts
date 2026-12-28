/**
 * Native Sign in with Apple bridge (iOS).
 *
 * Kept separate from the pure payload/error helpers in `./apple-auth.ts` so
 * this file can use STATIC named imports from `react-native`,
 * `expo-apple-authentication`, and `expo-crypto`.
 *
 * IMPORTANT — NEVER use `await import('react-native')` (or `import * as RN
 * from 'react-native'`): Metro compiles dynamic `import('react-native')` to
 * `asyncRequire` -> `metroImportAll`, which enumerates EVERY lazy getter on
 * `react-native/index.js` — including deprecated `get PushNotificationIOS()`
 * -> `new NativeEventEmitter(null)` -> synchronous `RCTFatal` inside
 * `guardedLoadModule` (bypasses try/catch and aborts iOS launch ~2s in).
 */

import { Platform } from 'react-native';
import {
  AppleAuthenticationScope,
  isAvailableAsync,
  signInAsync,
} from 'expo-apple-authentication';
import { CryptoDigestAlgorithm, digestStringAsync, getRandomBytesAsync } from 'expo-crypto';
import { bytesToHex, type AppleCredentialLike } from './apple-auth';

/** Check whether native Sign in with Apple is supported on this device (iOS 13+). */
export async function isAppleSignInAvailable(): Promise<boolean> {
  if (Platform.OS !== 'ios') return false;
  try {
    return await isAvailableAsync();
  } catch {
    return false;
  }
}

/**
 * Present the native Sign in with Apple sheet with a fresh SHA-256 bound nonce.
 * Caller should catch `isAppleAuthCancelled(err)` silently.
 */
export async function requestAppleCredential(): Promise<{
  credential: AppleCredentialLike;
  rawNonce: string;
}> {
  const rawBytes = await getRandomBytesAsync(32);
  const rawNonce = bytesToHex(rawBytes);
  const hashedNonce = await digestStringAsync(CryptoDigestAlgorithm.SHA256, rawNonce);
  const credential = await signInAsync({
    requestedScopes: [
      AppleAuthenticationScope.FULL_NAME,
      AppleAuthenticationScope.EMAIL,
    ],
    nonce: hashedNonce,
  });
  return { credential, rawNonce };
}
