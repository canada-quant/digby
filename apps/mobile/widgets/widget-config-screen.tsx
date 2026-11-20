/**
 * Android widget configuration: "Which agent?" — shown when a widget is
 * reconfigured (long-press → configure). Lists the agents from the stored
 * snapshot (names only); the pick is saved per widget id in SharedPreferences.
 */

import React from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import type { WidgetConfigurationScreenProps } from 'react-native-android-widget';
import { renderAgentWidget, widgetAgentKey } from './agent-widget-render';
import { readWidgetSnapshot, writeSharedString } from '../lib/widget-storage';
import { translate } from '../lib/i18n';
import { useTheme } from '../lib/theme';

export function WidgetConfigScreen({ widgetInfo, renderWidget, setResult }: WidgetConfigurationScreenProps) {
  const { colors } = useTheme();
  const snap = readWidgetSnapshot();
  const pick = (agentId: string) => {
    writeSharedString(widgetAgentKey(widgetInfo.widgetId), agentId);
    renderWidget(renderAgentWidget(widgetInfo.widgetId));
    setResult('ok');
  };
  return (
    <View style={[styles.container, { backgroundColor: colors.bg }]}>
      <Text style={[styles.title, { color: colors.text }]} accessibilityRole="header">
        {translate('widget', 'configureTitle')}
      </Text>
      <FlatList
        data={snap.signedIn ? snap.agents : []}
        keyExtractor={(a) => a.id}
        ListEmptyComponent={<Text style={{ color: colors.textMuted }}>{translate('widget', 'configureEmpty')}</Text>}
        renderItem={({ item }) => (
          <Pressable
            onPress={() => pick(item.id)}
            style={[styles.row, { borderBottomColor: colors.border }]}
            accessibilityRole="button"
            accessibilityLabel={item.name}
          >
            <Text style={[styles.rowText, { color: colors.text }]}>{`${item.emoji ? `${item.emoji} ` : ''}${item.name}`}</Text>
          </Pressable>
        )}
      />
      <Pressable onPress={() => setResult('cancel')} style={styles.cancel} accessibilityRole="button">
        <Text style={{ color: colors.accent, fontWeight: '600' }}>{translate('common', 'cancel')}</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 20, gap: 12 },
  title: { fontSize: 22, fontWeight: '700' },
  row: { paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  rowText: { fontSize: 17 },
  cancel: { paddingVertical: 14, alignItems: 'center' },
});
