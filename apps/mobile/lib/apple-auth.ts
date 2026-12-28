/**
 * Sign in with Apple helpers (pure payload/error utilities + iOS native sheet).
 *
 * Uses a 32-byte cryptographically random `rawNonce` hashed with SHA-256 for
 * Apple's `nonce` parameter; the backend re-hashes `rawNonce` and verifies it
 * matches the signed `nonce` claim inside Apple's RS256 `identityToken`.
 */

import type { AppleSignInCredentials, DeleteAccountArgs, User } from '@digby/api';

export interface AppleCredentialLike {
  identityToken?: string | null;
  authorizationCode?: string | null;
  fullName?: {
    givenName?: string | null;
    familyName?: string | null;
  } | null;
}

/** True when the user dismissed the native Sign in with Apple sheet themselves. */
export function isAppleAuthCancelled(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'ERR_REQUEST_CANCELED' || code === 'ERR_CANCELED';
}

/** True when the signed-in user has Sign in with Apple linked to their account. */
export function userHasAppleProvider(user: Pick<User, 'authProviders'> | null | undefined): boolean {
  return Boolean(user?.authProviders?.includes('apple'));
}

/** Build the POST /api/auth/apple body from an AppleAuthenticationCredential. */
export function buildAppleSignInPayload(
  credential: AppleCredentialLike,
  rawNonce: string,
): AppleSignInCredentials {
  const identityToken = credential.identityToken?.trim();
  if (!identityToken) {
    throw new Error('Apple did not return an identity token.');
  }
  const authorizationCode = credential.authorizationCode?.trim() || undefined;
  const firstName = credential.fullName?.givenName?.trim() || undefined;
  const lastName = credential.fullName?.familyName?.trim() || undefined;
  return {
    identityToken,
    nonce: rawNonce,
    ...(authorizationCode ? { authorizationCode } : {}),
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    acceptedTerms: true,
  };
}

/** Build the DELETE /api/auth/account body for Apple re-authentication (5.1.1(v)). */
export function buildAppleDeletePayload(
  credential: AppleCredentialLike,
  rawNonce: string,
): Extract<DeleteAccountArgs, { appleIdentityToken: string }> {
  const identityToken = credential.identityToken?.trim();
  if (!identityToken) {
    throw new Error('Apple did not return an identity token.');
  }
  const authorizationCode = credential.authorizationCode?.trim() || undefined;
  return {
    appleIdentityToken: identityToken,
    appleNonce: rawNonce,
    ...(authorizationCode ? { appleAuthorizationCode: authorizationCode } : {}),
  };
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}
