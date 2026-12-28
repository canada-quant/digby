/**
 * MarkdownStatCardView — pure-native renderer for ```statcard blocks
 * (ticket 36d1f586): per-combatant HP/resource bars (with over-cap & low
 * warnings), stat tiles, secondary numbers, whose-turn highlight, and tappable
 * action buttons that post their label as the user's next message.
 */

import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  barPercent,
  formatBarNumbers,
  formatLevel,
  isBarLow,
  isBarOverCap,
  parseStatCardSpec,
  type StatCardBar,
  type StatCardCombatant,
} from '../../lib/statcard-spec';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';

function StatBar({ bar, primary }: { bar: StatCardBar; primary?: boolean }) {
  const { colors, dark } = useTheme();
  const over = isBarOverCap(bar);
  const low = !over && isBarLow(bar);
  const pct = barPercent(bar);

  const fillColor =
    over || low
      ? colors.warning
      : primary
        ? colors.success
        : dark
          ? '#669DF6'
          : '#2563EB';

  return (
    <View style={primary ? styles.barPrimary : styles.barSecondary}>
      <View style={styles.barHeader}>
        <Text
          style={[
            styles.barLabel,
            { color: primary ? colors.text : colors.textMuted, fontWeight: primary ? '500' : '400' },
          ]}
          numberOfLines={1}
        >
          {bar.label}
        </Text>
        <Text
          style={[
            styles.barNumbers,
            { color: over ? colors.warning : colors.textMuted, fontWeight: over ? '700' : '500' },
          ]}
        >
          {formatBarNumbers(bar)}
          {over ? ' — over cap' : low ? ' — low' : ''}
        </Text>
      </View>
      <View style={[styles.barTrack, { backgroundColor: colors.surfaceAlt }]}>
        <View style={[styles.barFill, { width: `${pct}%`, backgroundColor: fillColor }]} />
      </View>
    </View>
  );
}

function ActionButton({
  label,
  disabled,
  onPress,
}: {
  label: string;
  disabled: boolean;
  onPress?: (label: string) => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      disabled={disabled || !onPress}
      onPress={() => {
        void Haptics.selectionAsync().catch(() => {});
        onPress?.(label);
      }}
      style={({ pressed }) => [
        styles.actionBtn,
        {
          borderColor: colors.borderStrong,
          backgroundColor: pressed ? colors.hover : colors.bg2,
          opacity: disabled || !onPress ? 0.5 : 1,
        },
      ]}
      accessibilityRole="button"
    >
      <Text style={[styles.actionBtnText, { color: colors.text }]} numberOfLines={2}>
        {label}
      </Text>
    </Pressable>
  );
}

function CombatantBlock({
  combatant,
  isTurn,
  disabled,
  onAction,
}: {
  combatant: StatCardCombatant;
  isTurn: boolean;
  disabled: boolean;
  onAction?: (label: string) => void;
}) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.combatantCard,
        {
          borderColor: isTurn ? colors.borderStrong : colors.border,
          backgroundColor: isTurn ? colors.bg2 : colors.bg,
        },
      ]}
    >
      <View style={styles.combatantHeader}>
        {isTurn ? <Text style={[styles.turnArrow, { color: colors.textMuted }]}>▸</Text> : null}
        <Text style={[styles.combatantName, { color: colors.text }]} numberOfLines={1}>
          {combatant.name}
        </Text>
        {combatant.role ? (
          <Text style={[styles.combatantRole, { color: colors.textFaint }]} numberOfLines={1}>
            {combatant.role}
          </Text>
        ) : null}
        {combatant.level !== undefined ? (
          <View style={[styles.levelPill, { backgroundColor: colors.surfaceAlt }]}>
            <Text style={[styles.levelText, { color: colors.textMuted }]}>
              {formatLevel(combatant.level)}
            </Text>
          </View>
        ) : null}
      </View>

      {combatant.hp ? <StatBar bar={combatant.hp} primary /> : null}
      {combatant.resources.map((bar, i) => (
        <StatBar key={`${i}-${bar.label}`} bar={bar} />
      ))}

      {combatant.stats.length > 0 ? (
        <View style={styles.tilesGrid}>
          {combatant.stats.map((tile, i) => (
            <View
              key={`${i}-${tile.label}`}
              style={[styles.tile, { backgroundColor: colors.surfaceAlt }]}
            >
              <Text style={[styles.tileLabel, { color: colors.textFaint }]} numberOfLines={1}>
                {tile.label}
              </Text>
              <Text style={[styles.tileVal, { color: colors.text }]} numberOfLines={1}>
                {tile.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {combatant.numbers.length > 0 ? (
        <View style={styles.numbersRow}>
          {combatant.numbers.map((pair, i) => (
            <Text key={`${i}-${pair.label}`} style={[styles.numberItem, { color: colors.textFaint }]}>
              <Text style={{ color: colors.textMuted, fontWeight: '500' }}>{pair.label}:</Text>{' '}
              {pair.value}
            </Text>
          ))}
        </View>
      ) : null}

      {combatant.actions.length > 0 ? (
        <View style={styles.actionsWrap}>
          {combatant.actions.map((label) => (
            <ActionButton key={label} label={label} disabled={disabled} onPress={onAction} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

export interface MarkdownStatCardViewProps {
  source: string;
  disabled?: boolean;
  onAction?: (label: string) => void;
}

export const MarkdownStatCardView = React.memo(function MarkdownStatCardView({
  source,
  disabled = false,
  onAction,
}: MarkdownStatCardViewProps) {
  const { colors } = useTheme();
  const t = useT('chat');
  const parsed = useMemo(() => parseStatCardSpec(source), [source]);

  if (!parsed.ok) {
    return (
      <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
        <Text style={[styles.fallbackHeader, { color: colors.textMuted }]}>
          {t('statCardUnavailable')} — {parsed.reason}
        </Text>
        <Text style={[styles.rawCode, { color: colors.textFaint, backgroundColor: colors.bg2 }]} selectable>
          {source}
        </Text>
      </View>
    );
  }

  const { spec } = parsed;
  const turnKey = spec.turn?.trim().toLowerCase();

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      {spec.title ? (
        <Text style={[styles.title, { color: colors.text }]}>{spec.title}</Text>
      ) : null}
      {spec.turn ? (
        <Text style={[styles.turnLine, { color: colors.textFaint }]}>
          {t('statCardTurn')}: <Text style={{ color: colors.text, fontWeight: '600' }}>{spec.turn}</Text>
        </Text>
      ) : null}

      <View style={styles.combatantsList}>
        {spec.combatants.map((combatant, i) => (
          <CombatantBlock
            key={`${i}-${combatant.name}`}
            combatant={combatant}
            isTurn={!!turnKey && combatant.name.toLowerCase() === turnKey}
            disabled={disabled}
            onAction={onAction}
          />
        ))}
      </View>

      {spec.actions.length > 0 ? (
        <View style={[styles.footerActions, { borderTopColor: colors.border }]}>
          {spec.actions.map((label) => (
            <ActionButton key={label} label={label} disabled={disabled} onPress={onAction} />
          ))}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    marginVertical: 8,
    borderRadius: 14,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  title: {
    fontSize: 14,
    fontWeight: '600',
  },
  turnLine: {
    fontSize: 12,
  },
  combatantsList: {
    gap: 8,
  },
  combatantCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 11,
  },
  combatantHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  turnArrow: {
    fontSize: 12,
  },
  combatantName: {
    fontSize: 14,
    fontWeight: '600',
  },
  combatantRole: {
    fontSize: 12,
  },
  levelPill: {
    marginLeft: 'auto',
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  levelText: {
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  barPrimary: {
    marginTop: 8,
  },
  barSecondary: {
    marginTop: 6,
  },
  barHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 8,
  },
  barLabel: {
    fontSize: 12,
    flexShrink: 1,
  },
  barNumbers: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  barTrack: {
    marginTop: 4,
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    borderRadius: 3,
  },
  tilesGrid: {
    marginTop: 9,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  tile: {
    minWidth: 64,
    flexGrow: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
    alignItems: 'center',
  },
  tileLabel: {
    fontSize: 10,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  tileVal: {
    fontSize: 13,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  numbersRow: {
    marginTop: 8,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  numberItem: {
    fontSize: 11.5,
  },
  actionsWrap: {
    marginTop: 9,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
  },
  footerActions: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
  },
  actionBtn: {
    borderRadius: 9,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  actionBtnText: {
    fontSize: 13,
    fontWeight: '500',
  },
  fallbackHeader: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  rawCode: {
    fontFamily: 'Menlo',
    fontSize: 11.5,
    padding: 8,
    borderRadius: 8,
  },
});
