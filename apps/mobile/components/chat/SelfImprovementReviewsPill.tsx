/**
 * SelfImprovementReviewsPill — 100% pure native React Native collapsible
 * timeline note for post-turn self-improvement reviews on assistant replies.
 *
 * Parity with web `SelfImprovementReviewsPill`:
 *   - Renders nothing if `reviews` is empty or `isKid` is true.
 *   - Single review: quiet inline `💡 Self-improvement review  <actions> ▸`
 *     expanding to inspect reasons & tap `Undo` on reversible skill revisions.
 *   - 2+ reviews: collapsed by default as `💡 N self-improvement reviews ▾`
 *     expanding to a left-hairline list of each review row + tappable `Undo`
 *     buttons.
 *
 * Uses `useTheme()` tokens + pure React Native primitives only (zero WebViews,
 * zero raw UUIDs or internal hashes).
 */

import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  parseSelfImprovementReviews,
  rollbackSkillRevision,
  type SelfImprovementActionReceipt,
  type SelfImprovementReviewEntry,
} from '@digby/api';
import { useAuth } from '../../lib/auth-context';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';

export interface SelfImprovementReviewsPillProps {
  reviews?: ReadonlyArray<SelfImprovementReviewEntry> | null;
  isKid?: boolean;
  readOnly?: boolean;
  defaultOpen?: boolean;
}

export function SelfImprovementReviewsPill({
  reviews,
  isKid = false,
  readOnly = false,
  defaultOpen = false,
}: SelfImprovementReviewsPillProps) {
  const { api } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');

  const [open, setOpen] = useState(defaultOpen);
  const [reverting, setReverting] = useState<Record<string, boolean>>({});
  const [reverted, setReverted] = useState<Record<string, boolean>>({});

  const validReviews = useMemo(
    () => (reviews && reviews.length > 0 ? parseSelfImprovementReviews(reviews) : []),
    [reviews],
  );

  if (isKid || validReviews.length === 0) return null;

  const isMulti = validReviews.length >= 2;
  const singleReview = !isMulti ? validReviews[0] : null;
  const singleSummary = singleReview
    ? singleReview.actions.map((a) => a.label).join(' · ')
    : '';

  const toggleOpen = () => {
    setOpen((prev) => !prev);
  };

  const handleUndo = async (action: SelfImprovementActionReceipt) => {
    const revId = action.revId;
    if (!revId || readOnly || reverting[revId] || reverted[revId]) return;
    setReverting((cur) => ({ ...cur, [revId]: true }));
    try {
      await rollbackSkillRevision(api, revId);
      setReverted((cur) => ({ ...cur, [revId]: true }));
    } catch {
      Alert.alert(tc('errorTitle'), t('selfImprovementRevertFailed'));
    } finally {
      setReverting((cur) => {
        const next = { ...cur };
        delete next[revId];
        return next;
      });
    }
  };

  const renderUndoButton = (action: SelfImprovementActionReceipt) => {
    const revId = action.revId;
    if (readOnly || !revId) return null;
    const isBusy = !!reverting[revId];
    const isDone = !!reverted[revId];

    if (isDone) {
      return (
        <View style={styles.revertedBadge}>
          <Text style={[styles.revertedText, { color: colors.success }]}>
            ✓ {t('selfImprovementReverted')}
          </Text>
        </View>
      );
    }

    return (
      <Pressable
        disabled={isBusy}
        onPress={() => void handleUndo(action)}
        style={({ pressed }) => [
          styles.undoBtn,
          {
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surfaceAlt : 'transparent',
            opacity: isBusy ? 0.55 : 1,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel={t('selfImprovementUndoAria', { label: action.label })}
        hitSlop={6}
      >
        {isBusy ? (
          <ActivityIndicator size="small" color={colors.textMuted} />
        ) : (
          <Text style={[styles.undoIcon, { color: colors.textMuted }]}>↺</Text>
        )}
        <Text style={[styles.undoText, { color: colors.textMuted }]}>
          {isBusy ? t('selfImprovementUndoing') : t('selfImprovementUndo')}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={styles.wrap}>
      <Pressable
        onPress={toggleOpen}
        style={({ pressed }) => [styles.toggleRow, pressed && { opacity: 0.72 }]}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={6}
      >
        <Text style={[styles.bulbGlyph, { color: colors.warning }]} aria-hidden>💡</Text>
        {isMulti ? (
          <Text style={[styles.toggleTitle, { color: colors.textMuted }]} numberOfLines={1}>
            {t('selfImprovementCount', { count: validReviews.length })}
          </Text>
        ) : (
          <View style={styles.singleHeaderTextWrap}>
            <Text style={[styles.toggleTitle, { color: colors.textMuted }]} numberOfLines={1}>
              {t('selfImprovementSingleTitle')}
            </Text>
            {singleSummary ? (
              <Text style={[styles.summaryInline, { color: colors.textFaint }]} numberOfLines={1}>
                {'  '}
                {singleSummary}
              </Text>
            ) : null}
          </View>
        )}
        <Text style={[styles.chevronGlyph, { color: colors.textFaint }]} aria-hidden>
          {open ? '▾' : '▸'}
        </Text>
      </Pressable>

      {open ? (
        <View style={[styles.detailsRail, { borderLeftColor: colors.border }]}>
          {isMulti ? (
            validReviews.map((review) => {
              const summaryText = review.actions.map((a) => a.label).join(' · ');
              const detailActions = review.actions.filter((a) => (!readOnly && !!a.revId) || !!a.reason);
              return (
                <View key={review.id} style={styles.reviewEntry}>
                  <View style={styles.reviewEntryHeader}>
                    <Text style={[styles.bulbGlyph, { color: colors.warning }]} aria-hidden>💡</Text>
                    <Text style={[styles.reviewEntryText, { color: colors.textFaint }]}>
                      <Text style={[styles.reviewEntryLabel, { color: colors.textMuted }]}>
                        {t('selfImprovementSingleTitle')}
                      </Text>
                      {'  '}
                      {summaryText}
                    </Text>
                  </View>
                  {detailActions.length > 0 ? (
                    <View style={styles.actionDetailsWrap}>
                      {detailActions.map((action, idx) => (
                        <View key={`${review.id}-det-${idx}`} style={styles.actionDetailRow}>
                          <Text style={[styles.reasonText, { color: colors.textFaint }]}>
                            {action.reason ? action.reason : action.label}
                          </Text>
                          {renderUndoButton(action)}
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              );
            })
          ) : singleReview ? (
            <View style={styles.singleActionsWrap}>
              {singleReview.actions.map((action, idx) => (
                <View key={`${singleReview.id}-act-${idx}`} style={styles.singleActionItem}>
                  <View style={styles.actionDetailRow}>
                    <Text style={[styles.actionLabelText, { color: colors.textMuted }]}>
                      {action.label}
                    </Text>
                    {renderUndoButton(action)}
                  </View>
                  {action.reason ? (
                    <Text style={[styles.reasonText, { color: colors.textFaint }]}>
                      {action.reason}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginTop: 6,
    marginBottom: 2,
    gap: 4,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 3,
    alignSelf: 'flex-start',
    maxWidth: '100%',
  },
  bulbGlyph: {
    fontSize: 12,
  },
  chevronGlyph: {
    fontSize: 11,
  },
  singleHeaderTextWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    minWidth: 0,
  },
  toggleTitle: {
    fontSize: 12,
    fontWeight: '500',
    flexShrink: 0,
  },
  summaryInline: {
    fontSize: 12,
    flexShrink: 1,
  },
  detailsRail: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    marginLeft: 6,
    paddingLeft: 11,
    paddingVertical: 2,
    gap: 8,
  },
  reviewEntry: {
    gap: 4,
  },
  reviewEntryHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
  },
  reviewEntryLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  reviewEntryText: {
    fontSize: 12,
    lineHeight: 17,
    flex: 1,
  },
  actionDetailsWrap: {
    paddingLeft: 18,
    gap: 4,
  },
  singleActionsWrap: {
    gap: 6,
  },
  singleActionItem: {
    gap: 2,
  },
  actionDetailRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  actionLabelText: {
    fontSize: 12,
    lineHeight: 17,
    flexShrink: 1,
  },
  reasonText: {
    fontSize: 11.5,
    lineHeight: 16,
    flexShrink: 1,
  },
  undoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
  },
  undoIcon: {
    fontSize: 11,
  },
  undoText: {
    fontSize: 11,
    fontWeight: '500',
  },
  revertedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  revertedText: {
    fontSize: 11,
    fontWeight: '500',
  },
});
