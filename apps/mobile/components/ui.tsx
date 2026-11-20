/**
 * Shared UI pieces (SUP-8): theme-aware (light / dark), accessible (roles,
 * labels, 44 pt touch targets) and dynamic-type friendly (no fixed text
 * heights; text wraps instead of truncating where it matters).
 */

import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';

export function OfflineBanner({ visible }: { visible: boolean }) {
  const { colors } = useTheme();
  const t = useT('common');
  if (!visible) return null;
  return (
    <View style={[styles.banner, { backgroundColor: colors.bannerBg }]} accessibilityRole="alert" accessibilityLiveRegion="polite">
      <Text style={[styles.bannerText, { color: colors.bannerText }]}>{t('offlineBanner')}</Text>
    </View>
  );
}

export function Button({
  label,
  onPress,
  variant = 'primary',
  busy = false,
  disabled = false,
  accessibilityLabel,
  accessibilityHint,
  style,
}: {
  label: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  busy?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors } = useTheme();
  const bg = variant === 'primary' ? colors.accent : variant === 'danger' ? colors.danger : variant === 'secondary' ? colors.surfaceAlt : 'transparent';
  const fg = variant === 'primary' ? colors.onAccent : variant === 'danger' ? '#FFFFFF' : colors.accent;
  const off = disabled || busy;
  return (
    <Pressable
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: off, busy }}
      style={({ pressed }) => [styles.button, { backgroundColor: bg, opacity: off ? 0.6 : pressed ? 0.85 : 1 }, style]}
    >
      {busy ? <ActivityIndicator size="small" color={fg} /> : <Text style={[styles.buttonText, { color: fg }]}>{label}</Text>}
    </Pressable>
  );
}

export function CenteredState({
  title,
  body,
  actionLabel,
  onAction,
  loading = false,
}: {
  title?: string;
  body?: string;
  actionLabel?: string;
  onAction?: () => void;
  loading?: boolean;
}) {
  const { colors } = useTheme();
  const t = useT('common');
  return (
    <View style={styles.centered}>
      {loading ? <ActivityIndicator size="large" color={colors.accent} accessibilityLabel={t('loading')} /> : null}
      {title ? (
        <Text style={[styles.stateTitle, { color: colors.text }]} accessibilityRole="header">
          {title}
        </Text>
      ) : null}
      {body ? <Text style={[styles.stateBody, { color: colors.textMuted }]}>{body}</Text> : null}
      {actionLabel && onAction ? <Button label={actionLabel} onPress={onAction} style={{ marginTop: 12 }} /> : null}
    </View>
  );
}

export function SectionHeader({ title }: { title: string }) {
  const { colors } = useTheme();
  return (
    <Text style={[styles.sectionHeader, { color: colors.textFaint }]} accessibilityRole="header">
      {title}
    </Text>
  );
}

export function Card({ children, style }: { children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
  const { colors } = useTheme();
  return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }, style]}>{children}</View>;
}

export function ToggleRow({
  label,
  hint,
  value,
  onValueChange,
  disabled,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onValueChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View style={styles.toggleRow}>
      <View style={{ flex: 1 }}>
        <Text style={[styles.toggleLabel, { color: colors.text }]}>{label}</Text>
        {hint ? <Text style={[styles.toggleHint, { color: colors.textMuted }]}>{hint}</Text> : null}
      </View>
      <Switch
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        trackColor={{ true: colors.accent, false: colors.border }}
        accessibilityLabel={label}
        accessibilityHint={hint}
      />
    </View>
  );
}

export function Chip({ label, tone = 'neutral' }: { label: string; tone?: 'neutral' | 'accent' | 'warning' | 'danger' }) {
  const { colors } = useTheme();
  const bg = tone === 'accent' ? colors.accentSoft : tone === 'danger' ? colors.dangerSoft : colors.surfaceAlt;
  const fg = tone === 'accent' ? colors.accent : tone === 'warning' ? colors.warning : tone === 'danger' ? colors.danger : colors.textMuted;
  return (
    <View style={[styles.chip, { backgroundColor: bg }]}>
      <Text style={[styles.chipText, { color: fg }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { paddingHorizontal: 16, paddingVertical: 8 },
  bannerText: { fontSize: 14, fontWeight: '500' },
  button: { minHeight: 44, borderRadius: 10, paddingHorizontal: 16, paddingVertical: 10, alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontSize: 16, fontWeight: '600', textAlign: 'center' },
  centered: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 8 },
  stateTitle: { fontSize: 18, fontWeight: '600', textAlign: 'center' },
  stateBody: { fontSize: 15, textAlign: 'center', lineHeight: 21 },
  sectionHeader: { fontSize: 13, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5, paddingHorizontal: 16, paddingTop: 20, paddingBottom: 6 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, gap: 8 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44, paddingVertical: 6 },
  toggleLabel: { fontSize: 16 },
  toggleHint: { fontSize: 13, lineHeight: 18, marginTop: 2 },
  chip: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 3, alignSelf: 'flex-start' },
  chipText: { fontSize: 13, fontWeight: '600' },
});
