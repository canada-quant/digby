/**
 * VoiceModeModal — immersive SOTA native Voice Mode conversation overlay for
 * Digby mobile (iOS & Android). Pure React Native animations (zero WebView),
 * driven by live AVAudioRecorder dBFS metering and progressive streaming TTS.
 *
 * Features:
 *  - Reactive 3-ring Voice Orb responding to real-time microphone audioLevel
 *  - Clear conversational phase labels & contextual gesture hints
 *  - Live caption card displaying your spoken prompt & Digby's streaming/spoken reply
 *  - Tap-to-Send early (commit immediately), Tap-to-Interrupt (barge-in while speaking),
 *    Mute/Unmute mic toggle, and End Voice call control
 *  - Inline Voice Settings drawer: TTS Voice (Cherry, Serena, Ethan, Jennifer, Ryan, Katerina),
 *    Playback Speed (0.85x–1.3x), and Mic Sensitivity (Sensitive / Normal / Noisy)
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AudioLines,
  Mic,
  MicOff,
  PhoneOff,
  Send,
  SlidersHorizontal,
  Square,
  Volume2,
  X,
} from 'lucide-react-native';
import { TTS_VOICES } from '@digby/api';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import {
  VOICE_SPEED_OPTIONS,
  stripMarkdownForSpeech,
  type HandsFreePhase,
  type VadSensitivity,
  type VoicePrefs,
} from '../lib/voice-helpers';

export interface VoiceModeModalProps {
  visible: boolean;
  chatTitle: string | null;
  phase: HandsFreePhase;
  muted: boolean;
  audioLevel: number;
  hasMetering: boolean;
  lastUserTranscript: string;
  assistantPreview: string;
  errorMessage: string | null;
  voicePrefs: VoicePrefs;
  onChangePrefs: (patch: Partial<VoicePrefs>) => void;
  onCommitNow: () => void;
  onCancelTranscribing?: () => void;
  onInterrupt: () => void;
  onToggleMute: () => void;
  onClose: () => void;
}

export function VoiceModeModal({
  visible,
  chatTitle,
  phase,
  muted,
  audioLevel,
  hasMetering,
  lastUserTranscript,
  assistantPreview,
  errorMessage,
  voicePrefs,
  onChangePrefs,
  onCommitNow,
  onCancelTranscribing,
  onInterrupt,
  onToggleMute,
  onClose,
}: VoiceModeModalProps) {
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const ts = useT('sidebar');
  const insets = useSafeAreaInsets();
  const dangerTint = dark ? 'rgba(229, 83, 75, 0.16)' : 'rgba(201, 61, 56, 0.10)';
  const [settingsOpen, setSettingsOpen] = useState(false);

  const levelAnim = useRef(new Animated.Value(0)).current;
  const breathAnim = useRef(new Animated.Value(0)).current;

  // Smooth spring response to 12.5 Hz microphone amplitude
  useEffect(() => {
    const target =
      phase === 'hearing' || phase === 'listening'
        ? audioLevel
        : phase === 'speaking'
          ? 0.55
          : 0.1;
    Animated.timing(levelAnim, {
      toValue: target,
      duration: 95,
      easing: Easing.out(Easing.quad),
      useNativeDriver: true,
    }).start();
  }, [audioLevel, levelAnim, phase]);

  // Ambient breathing animation while starting / transcribing / thinking / speaking
  useEffect(() => {
    if (!visible) return;
    const isPulsing =
      phase === 'starting' ||
      phase === 'transcribing' ||
      phase === 'thinking' ||
      phase === 'speaking' ||
      phase === 'listening';
    if (!isPulsing) {
      breathAnim.stopAnimation();
      breathAnim.setValue(0);
      return;
    }
    const duration = phase === 'speaking' ? 750 : phase === 'thinking' || phase === 'transcribing' ? 900 : 1800;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(breathAnim, {
          toValue: 1,
          duration,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(breathAnim, {
          toValue: 0,
          duration,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [breathAnim, phase, visible]);

  useEffect(() => {
    if (!visible) setSettingsOpen(false);
  }, [visible]);

  const phaseLabel =
    phase === 'starting'
      ? t('handsFreeStarting')
      : phase === 'hearing'
        ? t('handsFreeHearing')
        : phase === 'transcribing'
          ? t('voiceTranscribing')
          : phase === 'thinking'
            ? t('handsFreeThinking')
            : phase === 'speaking'
              ? t('handsFreeSpeaking')
              : phase === 'muted'
                ? t('voiceMuted')
                : t('handsFreeListening');

  const phaseHint =
    phase === 'speaking'
      ? t('voiceHintTapInterrupt')
      : phase === 'hearing'
        ? t('voiceHintTapSend')
        : phase === 'muted'
          ? t('voiceHintTapUnmute')
          : !hasMetering && phase === 'listening'
            ? t('voiceHintManualSend')
            : phase === 'listening'
              ? t('voiceHintSpeakNaturally')
              : phase === 'transcribing' || phase === 'thinking'
                ? t('voiceHintWorking')
                : '';

  // Accent color shifts cleanly by phase while staying refined in both light & dark themes
  const orbAccent =
    phase === 'hearing'
      ? colors.danger
      : phase === 'speaking'
        ? colors.accent
        : phase === 'muted'
          ? colors.textFaint
          : colors.send;

  const coreScale = Animated.add(
    1,
    Animated.add(
      Animated.multiply(levelAnim, 0.24),
      Animated.multiply(breathAnim, phase === 'speaking' ? 0.1 : 0.04)
    )
  );
  const midRingScale = Animated.add(
    1.18,
    Animated.add(
      Animated.multiply(levelAnim, 0.42),
      Animated.multiply(breathAnim, 0.12)
    )
  );
  const outerRingScale = Animated.add(
    1.36,
    Animated.add(
      Animated.multiply(levelAnim, 0.62),
      Animated.multiply(breathAnim, 0.18)
    )
  );

  const handleOrbPress = () => {
    if (phase === 'speaking') {
      onInterrupt();
    } else if (phase === 'transcribing') {
      onCancelTranscribing?.();
    } else if (phase === 'hearing' || phase === 'listening') {
      onCommitNow();
    } else if (phase === 'muted') {
      onToggleMute();
    }
  };

  const cleanAssistantPreview = assistantPreview ? stripMarkdownForSpeech(assistantPreview, 420) : '';

  const sensitivityOptions: readonly { value: VadSensitivity; label: string }[] = [
    { value: 'sensitive', label: t('voiceSensitivitySensitive') },
    { value: 'normal', label: t('voiceSensitivityNormal') },
    { value: 'noisy', label: t('voiceSensitivityNoisy') },
  ];

  return (
    <Modal
      visible={visible}
      animationType="fade"
      presentationStyle="fullScreen"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.root,
          {
            backgroundColor: colors.bg,
            paddingTop: Math.max(insets.top + 8, 20),
            paddingBottom: Math.max(insets.bottom + 16, 28),
          },
        ]}
      >
        {/* Top bar */}
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <View style={[styles.badgeDot, { backgroundColor: orbAccent }]} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.headerTitle, { color: colors.text }]} numberOfLines={1}>
                {t('voiceModeTitle')}
              </Text>
              <Text style={[styles.headerSub, { color: colors.textFaint }]} numberOfLines={1}>
                {chatTitle || ts('newChat')} · {voicePrefs.voiceId}
              </Text>
            </View>
          </View>
          <View style={styles.headerActions}>
            <Pressable
              onPress={() => setSettingsOpen((v) => !v)}
              style={({ pressed }) => [
                styles.headerBtn,
                {
                  backgroundColor: settingsOpen || pressed ? colors.hover : colors.raised,
                  borderColor: colors.border,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={t('voiceSettingsLabel')}
            >
              <SlidersHorizontal size={18} color={colors.text} strokeWidth={1.8} />
            </Pressable>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [
                styles.headerBtn,
                {
                  backgroundColor: pressed ? colors.hover : colors.raised,
                  borderColor: colors.border,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={t('voiceEnd')}
            >
              <X size={19} color={colors.text} strokeWidth={1.9} />
            </Pressable>
          </View>
        </View>

        {/* Inline Voice Settings panel */}
        {settingsOpen ? (
          <View style={[styles.settingsCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            <Text style={[styles.settingsLabel, { color: colors.textMuted }]}>{t('voicePickerLabel')}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
              {TTS_VOICES.map((v) => {
                const active = voicePrefs.voiceId === v.id;
                return (
                  <Pressable
                    key={v.id}
                    onPress={() => onChangePrefs({ voiceId: v.id })}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? colors.send : colors.bg2,
                        borderColor: active ? colors.send : colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? colors.sendInk : colors.text }]}>
                      {v.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            <View style={styles.settingsRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.settingsLabel, { color: colors.textMuted }]}>{t('voiceSpeedLabel')}</Text>
                <View style={styles.chipRow}>
                  {VOICE_SPEED_OPTIONS.map((spd) => {
                    const active = Math.abs(voicePrefs.playbackRate - spd) < 0.01;
                    return (
                      <Pressable
                        key={spd}
                        onPress={() => onChangePrefs({ playbackRate: spd })}
                        style={[
                          styles.chipCompact,
                          {
                            backgroundColor: active ? colors.send : colors.bg2,
                            borderColor: active ? colors.send : colors.border,
                          },
                        ]}
                      >
                        <Text style={[styles.chipText, { color: active ? colors.sendInk : colors.text }]}>
                          {spd === 1 ? '1×' : `${spd}×`}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>

            <Text style={[styles.settingsLabel, { color: colors.textMuted, marginTop: 10 }]}>
              {t('voiceSensitivityLabel')}
            </Text>
            <View style={styles.chipRow}>
              {sensitivityOptions.map((opt) => {
                const active = voicePrefs.sensitivity === opt.value;
                return (
                  <Pressable
                    key={opt.value}
                    onPress={() => onChangePrefs({ sensitivity: opt.value })}
                    style={[
                      styles.chipCompact,
                      {
                        backgroundColor: active ? colors.send : colors.bg2,
                        borderColor: active ? colors.send : colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? colors.sendInk : colors.text }]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Center Orb Stage */}
        <View style={styles.centerStage}>
          <Pressable
            onPress={handleOrbPress}
            accessibilityRole="button"
            accessibilityLabel={phaseLabel}
            style={styles.orbTouch}
          >
            <Animated.View
              style={[
                styles.ringOuter,
                {
                  backgroundColor: orbAccent,
                  opacity: dark ? 0.14 : 0.1,
                  transform: [{ scale: outerRingScale }],
                },
              ]}
            />
            <Animated.View
              style={[
                styles.ringMid,
                {
                  backgroundColor: orbAccent,
                  opacity: dark ? 0.24 : 0.17,
                  transform: [{ scale: midRingScale }],
                },
              ]}
            />
            <Animated.View
              style={[
                styles.orbCore,
                {
                  backgroundColor: orbAccent,
                  shadowColor: orbAccent,
                  transform: [{ scale: coreScale }],
                },
              ]}
            >
              {phase === 'speaking' ? (
                <Volume2 size={44} color={colors.sendInk} strokeWidth={1.8} />
              ) : phase === 'muted' ? (
                <MicOff size={42} color={colors.sendInk} strokeWidth={1.8} />
              ) : (
                <AudioLines size={44} color={colors.sendInk} strokeWidth={1.8} />
              )}
            </Animated.View>
          </Pressable>

          <Text style={[styles.phaseTitle, { color: colors.text }]}>{phaseLabel}</Text>
          {phaseHint ? (
            <Text style={[styles.phaseHint, { color: colors.textMuted }]}>{phaseHint}</Text>
          ) : null}

          {errorMessage ? (
            <View style={[styles.errorBanner, { backgroundColor: dangerTint, borderColor: colors.danger }]}>
              <Text style={[styles.errorText, { color: colors.danger }]}>{errorMessage}</Text>
            </View>
          ) : null}
        </View>

        {/* Live Transcript Preview */}
        {lastUserTranscript || cleanAssistantPreview ? (
          <View style={[styles.transcriptCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            <ScrollView style={{ maxHeight: 150 }} showsVerticalScrollIndicator={false}>
              {lastUserTranscript ? (
                <View style={styles.captionBlock}>
                  <Text style={[styles.captionRole, { color: colors.textFaint }]}>{t('voiceYouLabel')}</Text>
                  <Text style={[styles.captionText, { color: colors.text }]} numberOfLines={3}>
                    {lastUserTranscript}
                  </Text>
                </View>
              ) : null}
              {cleanAssistantPreview ? (
                <View style={[styles.captionBlock, lastUserTranscript ? { marginTop: 8 } : null]}>
                  <Text style={[styles.captionRole, { color: colors.accent }]}>Digby</Text>
                  <Text style={[styles.captionText, { color: colors.textMuted }]} numberOfLines={5}>
                    {cleanAssistantPreview}
                  </Text>
                </View>
              ) : null}
            </ScrollView>
          </View>
        ) : null}

        {/* Bottom Tactile Control Bar */}
        <View style={styles.controlsBar}>
          <Pressable
            onPress={onToggleMute}
            style={({ pressed }) => [
              styles.controlCircle,
              {
                backgroundColor: muted ? dangerTint : colors.raised,
                borderColor: muted ? colors.danger : colors.border,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel={muted ? t('voiceUnmute') : t('voiceMute')}
          >
            {muted ? (
              <MicOff size={24} color={colors.danger} strokeWidth={1.9} />
            ) : (
              <Mic size={24} color={colors.text} strokeWidth={1.9} />
            )}
          </Pressable>

          {/* Contextual center action: Interrupt when speaking, Send now when listening/hearing */}
          {phase === 'speaking' ? (
            <Pressable
              onPress={onInterrupt}
              style={({ pressed }) => [
                styles.primaryPill,
                { backgroundColor: colors.raised, borderColor: colors.borderStrong, opacity: pressed ? 0.85 : 1 },
              ]}
              accessibilityRole="button"
            >
              <Square size={16} color={colors.text} fill={colors.text} />
              <Text style={[styles.primaryPillText, { color: colors.text }]}>{t('voiceInterrupt')}</Text>
            </Pressable>
          ) : phase === 'hearing' || phase === 'listening' ? (
            <Pressable
              onPress={onCommitNow}
              style={({ pressed }) => [
                styles.primaryPill,
                {
                  backgroundColor: phase === 'hearing' ? colors.send : colors.raised,
                  borderColor: phase === 'hearing' ? colors.send : colors.border,
                  opacity: pressed ? 0.85 : 1,
                },
              ]}
              accessibilityRole="button"
            >
              <Send
                size={16}
                color={phase === 'hearing' ? colors.sendInk : colors.text}
                strokeWidth={2}
              />
              <Text
                style={[
                  styles.primaryPillText,
                  { color: phase === 'hearing' ? colors.sendInk : colors.text },
                ]}
              >
                {t('voiceSendNow')}
              </Text>
            </Pressable>
          ) : phase === 'transcribing' && onCancelTranscribing ? (
            <Pressable
              onPress={onCancelTranscribing}
              style={({ pressed }) => [
                styles.primaryPill,
                { backgroundColor: colors.raised, borderColor: colors.borderStrong, opacity: pressed ? 0.85 : 1 },
              ]}
              accessibilityRole="button"
              accessibilityLabel={t('micCancelTranscribing')}
            >
              <X size={16} color={colors.text} strokeWidth={2} />
              <Text style={[styles.primaryPillText, { color: colors.text }]}>{tc('cancel')}</Text>
            </Pressable>
          ) : (
            <View style={{ width: 120 }} />
          )}

          <Pressable
            onPress={onClose}
            style={({ pressed }) => [
              styles.controlCircle,
              {
                backgroundColor: colors.danger,
                borderColor: colors.danger,
                opacity: pressed ? 0.82 : 1,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel={t('voiceEnd')}
          >
            <PhoneOff size={24} color="#FFFFFF" strokeWidth={2} />
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    paddingHorizontal: 20,
    justifyContent: 'space-between',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  headerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  badgeDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  headerSub: {
    fontSize: 12.5,
    marginTop: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsCard: {
    marginTop: 12,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
  },
  settingsLabel: {
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 8,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  settingsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 10,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipCompact: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: {
    fontSize: 13,
    fontWeight: '500',
  },
  centerStage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 20,
  },
  orbTouch: {
    width: 220,
    height: 220,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ringOuter: {
    position: 'absolute',
    width: 152,
    height: 152,
    borderRadius: 76,
  },
  ringMid: {
    position: 'absolute',
    width: 136,
    height: 136,
    borderRadius: 68,
  },
  orbCore: {
    width: 122,
    height: 122,
    borderRadius: 61,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOpacity: 0.35,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 8 },
    elevation: 10,
  },
  phaseTitle: {
    marginTop: 28,
    fontSize: 22,
    fontWeight: '600',
    letterSpacing: -0.3,
  },
  phaseHint: {
    marginTop: 8,
    fontSize: 14,
    textAlign: 'center',
    paddingHorizontal: 24,
  },
  errorBanner: {
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: '90%',
  },
  errorText: {
    fontSize: 13,
    textAlign: 'center',
  },
  transcriptCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    marginBottom: 16,
  },
  captionBlock: {
    gap: 2,
  },
  captionRole: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  captionText: {
    fontSize: 14.5,
    lineHeight: 20,
  },
  controlsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingTop: 6,
  },
  controlCircle: {
    width: 58,
    height: 58,
    borderRadius: 29,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minWidth: 136,
    height: 48,
    paddingHorizontal: 20,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
  },
  primaryPillText: {
    fontSize: 15,
    fontWeight: '600',
  },
});
