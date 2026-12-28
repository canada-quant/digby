/**
 * ActionSheetModal — reusable Digby Frontier bottom-sheet action menu.
 *
 * Replaces multi-button `Alert.alert` calls across iOS & Android (Android's
 * native AlertDialog silently drops buttons beyond 3). Supports:
 *   - smooth slide-up + backdrop fade animation in both standalone & `inModal` modes
 *   - optional title + message header with a native iOS-style grab handle
 *   - unlimited scrollable rows with hairline dividers and destructive red tint
 *   - dedicated Cancel footer separated cleanly above the bottom safe area
 *   - post-dismiss action firing (`onDismiss` on iOS standalone `<Modal>`) so
 *     follow-up native pickers (PHPickerViewController / Camera / Alerts) are
 *     never dropped while the sheet's `<Modal>` is still dismissing
 *   - `inModal` overlay mode for rendering inside an already-open `<Modal>`
 *     (e.g. FrontierSidebar) without iOS nested-Modal dismissal races.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Files,
  LayoutTemplate,
  ListTodo,
  NotebookPen,
  Settings,
} from 'lucide-react-native';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import type { ActionSheetIconName, ActionSheetOption } from '../lib/action-sheet';

function OptionIcon({ name, color }: { name: ActionSheetIconName; color: string }) {
  const props = { size: 18, color, strokeWidth: 1.75 };
  switch (name) {
    case 'template':
      return <LayoutTemplate {...props} />;
    case 'tasks':
      return <ListTodo {...props} />;
    case 'notes':
      return <NotebookPen {...props} />;
    case 'files':
      return <Files {...props} />;
    case 'settings':
      return <Settings {...props} />;
  }
}

export interface ActionSheetModalProps {
  visible: boolean;
  title?: string;
  message?: string;
  options: ActionSheetOption[];
  cancelLabel?: string;
  onClose: () => void;
  /**
   * Render as an absolute-fill overlay inside a parent `<Modal>` instead of
   * opening a nested native `<Modal>`. The parent Modal's `onRequestClose`
   * should close this sheet before dismissing itself.
   */
  inModal?: boolean;
}

export function ActionSheetModal({
  visible,
  title,
  message,
  options,
  cancelLabel,
  onClose,
  inModal = false,
}: ActionSheetModalProps) {
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const tc = useT('common');
  const maxListHeight = Math.round(windowHeight * 0.54);

  const [mounted, setMounted] = useState(visible);
  const mountedRef = useRef(visible);
  const slideAnim = useRef(new Animated.Value(visible ? 0 : 280)).current;
  const fadeAnim = useRef(new Animated.Value(visible ? 1 : 0)).current;
  const pendingActionRef = useRef<(() => void) | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushPendingAction = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    const fn = pendingActionRef.current;
    pendingActionRef.current = null;
    if (fn) fn();
  }, []);

  useEffect(() => {
    return () => {
      if (fallbackTimerRef.current) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (visible) {
      mountedRef.current = true;
      setMounted(true);
      slideAnim.setValue(240);
      fadeAnim.setValue(0);
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: 0,
          duration: 210,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(fadeAnim, {
          toValue: 1,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start();
    } else if (mountedRef.current) {
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: 260,
          duration: 170,
          easing: Easing.in(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(fadeAnim, {
          toValue: 0,
          duration: 160,
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished) {
          mountedRef.current = false;
          setMounted(false);
          // For inModal (no native Modal unmount) or Android (no onDismiss callback),
          // fire the queued option action right after the slide-out completes.
          if (inModal || Platform.OS !== 'ios') {
            flushPendingAction();
          } else if (pendingActionRef.current) {
            // iOS standalone <Modal> fires onDismiss once UIKit finishes tearing
            // down the modal VC; keep a bounded fallback in case onDismiss is skipped.
            fallbackTimerRef.current = setTimeout(flushPendingAction, 320);
          }
        }
      });
    }
  }, [visible, inModal, slideAnim, fadeAnim, flushPendingAction]);

  const handleSelectOption = (opt: ActionSheetOption) => {
    pendingActionRef.current = opt.onPress;
    onClose();
  };

  if (!mounted) return null;

  const hasIcons = options.some((opt) => !!opt.icon);

  const shadowStyle =
    Platform.OS === 'ios'
      ? {
          shadowColor: '#000000',
          shadowOpacity: dark ? 0.48 : 0.16,
          shadowRadius: 20,
          shadowOffset: { width: 0, height: 8 },
        }
      : { elevation: 10 };

  const content = (
    <View style={[styles.root, inModal && styles.inlineRoot]} pointerEvents="box-none">
      <Animated.View style={[styles.backdrop, { backgroundColor: colors.backdrop, opacity: fadeAnim }]}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={cancelLabel || tc('cancel')}
        />
      </Animated.View>

      <Animated.View
        style={[
          styles.sheetWrap,
          {
            paddingBottom: Math.max(insets.bottom, 14),
            transform: [{ translateY: slideAnim }],
          },
        ]}
        pointerEvents="box-none"
      >
        <View
          style={[
            styles.groupCard,
            shadowStyle,
            {
              backgroundColor: colors.raised,
              borderColor: colors.border,
            },
          ]}
        >
          <View style={styles.grabberRow}>
            <View style={[styles.grabber, { backgroundColor: colors.borderStrong }]} />
          </View>

          {title || message ? (
            <View style={[styles.header, { borderBottomColor: colors.border }]}>
              {title ? (
                <Text style={[styles.title, { color: colors.text }]} numberOfLines={2}>
                  {title}
                </Text>
              ) : null}
              {message ? (
                <Text style={[styles.message, { color: colors.textFaint }]}>
                  {message}
                </Text>
              ) : null}
            </View>
          ) : null}

          <ScrollView
            style={{ maxHeight: maxListHeight }}
            bounces={false}
            showsVerticalScrollIndicator={options.length > 6}
          >
            {options.map((opt, idx) => (
              <React.Fragment key={opt.id ?? `${opt.label}-${idx}`}>
                {idx > 0 ? (
                  <View
                    style={[
                      opt.separatorBefore ? styles.groupDivider : styles.divider,
                      { backgroundColor: opt.separatorBefore ? colors.bg2 : colors.border, borderColor: colors.border },
                    ]}
                  />
                ) : null}
                <Pressable
                  disabled={opt.disabled}
                  onPress={() => handleSelectOption(opt)}
                  style={({ pressed }) => [
                    styles.optionRow,
                    hasIcons && styles.optionRowIconic,
                    pressed && !opt.disabled && { backgroundColor: colors.hover },
                    opt.disabled && { opacity: 0.45 },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={opt.label}
                  accessibilityState={{ disabled: !!opt.disabled }}
                >
                  {opt.icon ? (
                    <View style={styles.optionIconWrap}>
                      <OptionIcon name={opt.icon} color={opt.destructive ? colors.danger : colors.textMuted} />
                    </View>
                  ) : null}
                  <Text
                    style={[
                      styles.optionText,
                      hasIcons && styles.optionTextLeft,
                      { color: opt.destructive ? colors.danger : colors.text },
                      opt.destructive && styles.destructiveText,
                    ]}
                    numberOfLines={2}
                  >
                    {opt.label}
                  </Text>
                  {opt.badge !== undefined && opt.badge !== null && String(opt.badge).length > 0 ? (
                    <View style={[styles.optionBadge, { backgroundColor: colors.warningSoft }]}>
                      <Text style={[styles.optionBadgeText, { color: colors.warning }]}>
                        {String(opt.badge)}
                      </Text>
                    </View>
                  ) : null}
                </Pressable>
              </React.Fragment>
            ))}
          </ScrollView>
        </View>

        <Pressable
          onPress={onClose}
          style={({ pressed }) => [
            styles.cancelCard,
            shadowStyle,
            {
              backgroundColor: pressed ? colors.hover : colors.raised,
              borderColor: colors.border,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel={cancelLabel || tc('cancel')}
        >
          <Text style={[styles.cancelText, { color: colors.text }]}>
            {cancelLabel || tc('cancel')}
          </Text>
        </Pressable>
      </Animated.View>
    </View>
  );

  if (inModal) {
    return content;
  }

  return (
    <Modal
      visible={mounted}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
      onDismiss={flushPendingAction}
    >
      {content}
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  inlineRoot: {
    ...StyleSheet.absoluteFill,
    zIndex: 50,
    elevation: 24,
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
  },
  sheetWrap: {
    paddingHorizontal: 10,
    gap: 8,
    width: '100%',
    maxWidth: 480,
    alignSelf: 'center',
  },
  groupCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  grabberRow: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 2,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
    opacity: 0.65,
  },
  header: {
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    gap: 4,
  },
  title: {
    fontSize: 13.5,
    fontWeight: '600',
    textAlign: 'center',
  },
  message: {
    fontSize: 12.5,
    lineHeight: 17,
    textAlign: 'center',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  groupDivider: {
    height: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  optionRow: {
    minHeight: 52,
    paddingHorizontal: 18,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionRowIconic: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
    gap: 12,
    paddingHorizontal: 18,
  },
  optionIconWrap: {
    width: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionText: {
    fontSize: 16.5,
    fontWeight: '500',
    textAlign: 'center',
  },
  optionTextLeft: {
    flex: 1,
    fontSize: 16,
    textAlign: 'left',
  },
  optionBadge: {
    minWidth: 22,
    paddingHorizontal: 7,
    paddingVertical: 2.5,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionBadgeText: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  destructiveText: {
    fontWeight: '600',
  },
  cancelCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 52,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 18,
    paddingVertical: 14,
  },
  cancelText: {
    fontSize: 16.5,
    fontWeight: '600',
  },
});
