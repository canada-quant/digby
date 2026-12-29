/**
 * Sign in with Apple + App Store Canada submission readiness pins.
 *
 * Tests the pure Apple auth payload/error helpers and verifies the native
 * manifest, PrivacyInfo.xcprivacy, i18n anti-steering rules (Guideline 3.1.1),
 * and Apple Sign-In / Apple account deletion wiring (Guidelines 4.8 & 5.1.1(v)).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildAppleDeletePayload,
  buildAppleSignInPayload,
  isAppleAuthCancelled,
  userHasAppleProvider,
} from './apple-auth';

const MOBILE_ROOT = path.resolve(__dirname, '..');
const readMobile = (rel: string) => fs.readFileSync(path.join(MOBILE_ROOT, rel), 'utf8');

describe('apple-auth pure helpers', () => {
  it('recognizes Apple cancellation error codes silently', () => {
    assert.equal(isAppleAuthCancelled({ code: 'ERR_REQUEST_CANCELED' }), true);
    assert.equal(isAppleAuthCancelled({ code: 'ERR_CANCELED' }), true);
    assert.equal(isAppleAuthCancelled({ code: 'ERR_UNKNOWN' }), false);
    assert.equal(isAppleAuthCancelled(new Error('network')), false);
    assert.equal(isAppleAuthCancelled(null), false);
  });

  it('detects Apple provider membership on user objects', () => {
    assert.equal(userHasAppleProvider({ authProviders: ['apple'] }), true);
    assert.equal(userHasAppleProvider({ authProviders: ['google', 'apple'] }), true);
    assert.equal(userHasAppleProvider({ authProviders: ['google'] }), false);
    assert.equal(userHasAppleProvider({ authProviders: [] }), false);
    assert.equal(userHasAppleProvider(undefined), false);
  });

  it('builds POST /api/auth/apple payload with trimmed fields and acceptedTerms', () => {
    const payload = buildAppleSignInPayload(
      {
        identityToken: ' header.payload.sig ',
        authorizationCode: ' code-123 ',
        fullName: { givenName: ' Jane ', familyName: ' Doe ' },
      },
      'raw-nonce-hex',
    );
    assert.deepEqual(payload, {
      identityToken: 'header.payload.sig',
      nonce: 'raw-nonce-hex',
      authorizationCode: 'code-123',
      firstName: 'Jane',
      lastName: 'Doe',
      acceptedTerms: true,
    });
  });

  it('omits empty optional fullName fields on repeat Apple sign-in and rejects missing identityToken', () => {
    const repeat = buildAppleSignInPayload(
      { identityToken: 'tok', fullName: { givenName: null, familyName: '' } },
      'nonce-2',
    );
    assert.deepEqual(repeat, {
      identityToken: 'tok',
      nonce: 'nonce-2',
      acceptedTerms: true,
    });
    assert.throws(() => buildAppleSignInPayload({ identityToken: null }, 'n'));
  });

  it('builds DELETE /api/auth/account Apple re-auth payload', () => {
    assert.deepEqual(
      buildAppleDeletePayload({ identityToken: 'id-tok', authorizationCode: 'auth-code' }, 'del-nonce'),
      {
        appleIdentityToken: 'id-tok',
        appleNonce: 'del-nonce',
        appleAuthorizationCode: 'auth-code',
      },
    );
    assert.throws(() => buildAppleDeletePayload({ identityToken: '  ' }, 'del-nonce'));
  });
});

describe('App Store Canada submission & Sign in with Apple pins', () => {
  it('app.json bumps to 1.0.4 and enables usesAppleSignIn + expo-apple-authentication plugin', () => {
    const appJson = JSON.parse(readMobile('app.json')) as {
      expo: {
        version: string;
        ios: { usesAppleSignIn?: boolean };
        plugins: Array<string | [string, Record<string, unknown>]>;
      };
    };
    assert.equal(appJson.expo.version, '1.0.4');
    assert.equal(appJson.expo.ios.usesAppleSignIn, true);
    assert.ok(appJson.expo.plugins.includes('expo-apple-authentication'));
  });

  it('PrivacyInfo.xcprivacy declares AudioData and unlinked CrashData with tracking disabled', () => {
    const privacy = readMobile('PrivacyInfo.xcprivacy');
    assert.ok(privacy.includes('NSPrivacyCollectedDataTypeAudioData'));
    assert.ok(privacy.includes('NSPrivacyCollectedDataTypeCrashData'));
    assert.match(
      privacy,
      /NSPrivacyCollectedDataTypeCrashData<\/string>\s*<key>NSPrivacyCollectedDataTypeLinked<\/key>\s*<false\/>\s*<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*<false\/>/,
    );
    assert.ok(privacy.includes('NSPrivacyTracking</key>\n\t<false/>'));
  });

  it('settings.tsx hides the generic Digby Cloud web account link on iOS (Guideline 3.1.1)', () => {
    const settings = readMobile('app/settings.tsx');
    assert.ok(settings.includes("Platform.OS === 'ios' && isDigbyCloudServer(serverUrl)"));
    assert.ok(settings.includes('{showWebAccountLink ?'));
  });

  it('i18n catalogs use sovereign open-weight tagline and do not steer iOS users to web billing (Guideline 3.1.1)', () => {
    const en = readMobile('lib/i18n/en-CA.ts');
    const fr = readMobile('lib/i18n/fr-CA.ts');
    const enTagline = en.match(/tagline:\s*'([^']+)'/)?.[1] ?? '';
    const frTagline = fr.match(/tagline:\s*'([^']+)'/)?.[1] ?? '';
    assert.equal(enTagline, 'Sovereign Canadian AI. Open-weight. Private. Autonomous.');
    assert.equal(frTagline, 'IA canadienne souveraine. Poids ouverts. Privée. Autonome.');
    assert.doesNotMatch(en, /ask once|best of every ai/i);
    assert.doesNotMatch(fr, /meilleur de chaque ia/i);
    const enHint = en.match(/openWebSettingsHint:\s*'([^']+)'/)?.[1] ?? '';
    const frHint = fr.match(/openWebSettingsHint:\s*'([^']+)'/)?.[1] ?? '';
    assert.ok(enHint.length > 0 && !/billing|stripe|pricing|subscribe/i.test(enHint));
    assert.ok(frHint.length > 0 && !/facturation|stripe|tarif|abonnement/i.test(frHint));
  });

  it('sign-in.tsx and settings.tsx wire native AppleAuthenticationButton and Apple account deletion', () => {
    const signIn = readMobile('app/sign-in.tsx');
    const settings = readMobile('app/settings.tsx');
    assert.ok(signIn.includes('AppleAuthentication.AppleAuthenticationButton'));
    assert.ok(signIn.includes('signInWithApple('));
    assert.ok(signIn.includes('isAppleAuthCancelled('));
    assert.ok(settings.includes('buildAppleDeletePayload('));
    assert.ok(settings.includes('userHasAppleProvider('));
  });
});
