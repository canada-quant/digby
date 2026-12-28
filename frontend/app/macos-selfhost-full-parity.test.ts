/**
 * Source-level regression pins for full native macOS self-host client parity:
 * on-device transcribe.cpp Metal ASR, Local Kokoro TTS + NativeTTSPlayer,
 * bot-free LocalMeetingCapture (ScreenCaptureKit), EventKit CalendarBridge,
 * LocalMCPServer, DigbyLiveHUD + LiveTransport, AccessibilityEngine,
 * DesktopActuator, CrossAppTeachRecorder, and PermissionHelper — strictly
 * Sparkle-free and pointing at `/api/digby/*` + local/LAN origins.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';

const root = (rel: string) => fileURLToPath(new URL(`../../apps/macos/${rel}`, import.meta.url));
const read = (rel: string) => readFileSync(root(rel), 'utf8');

const BUILD_SH = read('build-app.sh');
const MAIN_SWIFT = read('Sources/Digby/main.swift');
const ENTITLEMENTS = read('Digby.entitlements');
const INFO_PLIST = read('Info.plist');
const LOCAL_MEETING = read('Sources/Digby/LocalMeetingCapture.swift');
const NATIVE_TTS = read('Sources/Digby/NativeTTSPlayer.swift');

describe('macOS self-host full native parity pins (Wave 3A)', () => {
  const REQUIRED_MODULES = [
    'Sources/Digby/LocalKokoroTTS.swift',
    'Sources/Digby/NativeTTSPlayer.swift',
    'Sources/Digby/TranscribeEngine.swift',
    'Sources/Digby/TranscriptCorrection.swift',
    'Sources/Digby/VoiceCommandRewriter.swift',
    'Sources/Digby/SystemDictation.swift',
    'Sources/Digby/DictationHUD.swift',
    'Sources/Digby/VoiceSettings.swift',
    'Sources/Digby/VoiceSettingsWindow.swift',
    'Sources/Digby/AudioCaptureSession.swift',
    'Sources/Digby/VoiceProcessingAECSession.swift',
    'Sources/Digby/SpeechBoundary.swift',
    'Sources/Digby/LocalMeetingCapture.swift',
    'Sources/Digby/CalendarBridge.swift',
    'Sources/Digby/LocalMCPServer.swift',
    'Sources/Digby/PermissionHelper.swift',
    'Sources/Digby/AccessibilityEngine.swift',
    'Sources/Digby/DesktopActuator.swift',
    'Sources/Digby/DesktopSafety.swift',
    'Sources/Digby/ScreenStream.swift',
    'Sources/Digby/SecureFieldMask.swift',
    'Sources/Digby/DigbyLiveHUD.swift',
    'Sources/Digby/LiveTransport.swift',
    'Sources/Digby/TakeoverMonitor.swift',
    'Sources/Digby/CrossAppTeachRecorder.swift',
    'Sources/Digby/ApprovalCard.swift',
    'Sources/Digby/AnnotationOverlay.swift',
    'Vendor/transcribe/transcribe.h',
  ];

  it('ships and compiles all native Voice, Local Meetings, Calendar, MCP, and Digby Live modules', () => {
    for (const rel of REQUIRED_MODULES) {
      expect(existsSync(root(rel)), `missing apps/macos/${rel}`).toBe(true);
      if (rel.endsWith('.swift')) {
        expect(BUILD_SH).toContain(`"$HERE/${rel}"`);
      }
    }
    expect(BUILD_SH).toContain('-import-objc-header "$TRANSCRIBE_HEADER"');
    expect(BUILD_SH).toContain('-framework EventKit');
    expect(BUILD_SH).toContain('-weak_framework -Xlinker ScreenCaptureKit');
    expect(BUILD_SH).toContain('transcribe-native-');
  });

  it('declares Hardened Runtime calendars entitlement and EventKit usage descriptions', () => {
    expect(ENTITLEMENTS).toContain('com.apple.security.personal-information.calendars');
    expect(BUILD_SH).toContain('com.apple.security.personal-information.calendars');
    expect(INFO_PLIST).toContain('NSCalendarsFullAccessUsageDescription');
    expect(INFO_PLIST).toContain('NSCalendarsUsageDescription');
  });

  it('keeps the OSS client Sparkle-free, uses /api/digby endpoints, and supports local/LAN self-host', () => {
    expect(MAIN_SWIFT).not.toContain('import Sparkle');
    expect(MAIN_SWIFT).not.toContain('SPUUpdater');
    expect(MAIN_SWIFT).not.toContain('/api/crossmodel/');
    expect(MAIN_SWIFT).toContain('canManageSelfHost: true');
    expect(MAIN_SWIFT).toContain('canLocalMeetingCapture: true');
    expect(MAIN_SWIFT).toContain('canCalendarBridge: true');
    expect(MAIN_SWIFT).toContain('canLocalMCP: true');
    expect(MAIN_SWIFT).toContain('canNativeTTS: true');
    expect(MAIN_SWIFT).toContain('canDigbyLiveHUD: true');
    expect(MAIN_SWIFT).toContain('canDesktopLiveWS: true');
    expect(LOCAL_MEETING).toContain('/digby/meetings/local');
    expect(LOCAL_MEETING).toContain('DigbyServerConfig.isLocalOrLanHost(host)');
    expect(NATIVE_TTS).toContain('DigbyServerConfig.shared.digbyApiBaseString');
    expect(NATIVE_TTS).not.toContain('crossmodelApiBaseString');
  });
});
