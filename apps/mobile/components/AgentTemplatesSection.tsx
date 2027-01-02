/**
 * Hermes-Plus (P1) — the templates gallery and "Import pack" control shown at
 * the top of the Agents screen.
 *
 *  - ready-made templates (GET /named-agents/templates): a horizontal card
 *    list with emoji, category, description, pinned-skill chips, weekly/watch
 *    badges and "Use template" (POST …/templates/:templateId/use → Alert with
 *    the summary, Open goes to the new agent);
 *  - "Import pack": a modal textarea (or Paste from clipboard) → POST
 *    /named-agents/import → Alert with skill / pending-credential / schedule /
 *    proactive summary, Open goes to the new agent; a 422 shows the server's
 *    own sentence inside the modal.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import {
  agentPackErrorMessage,
  agentPacksApi,
  type AgentTemplateSummary,
} from '../lib/agent-packs';
import { Button, Chip } from './ui';
import { packSummaryText } from './agent-pack-summary';

export default function AgentTemplatesSection({ onOpenAgent }: { onOpenAgent: (agentId: string) => void }) {
  const { api } = useAuth();
  const packs = useMemo(() => agentPacksApi(api), [api]);
  const { colors } = useTheme();
  const t = useT('agents');
  const tc = useT('common');
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [templates, setTemplates] = useState<AgentTemplateSummary[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState('loading');
    try {
      const gallery = await packs.templates();
      setTemplates(gallery.templates ?? []);
      setState('ready');
    } catch {
      setState('error');
    }
  }, [packs]);

  useEffect(() => {
    void load();
  }, [load]);

  const useTemplate = async (tpl: AgentTemplateSummary) => {
    if (busyId) return;
    setBusyId(tpl.id);
    try {
      const res = await packs.useTemplate(tpl.id);
      Alert.alert(t('templateCreated', { name: res.agent.name }), packSummaryText(t, res.imported) || undefined, [
        { text: t('close'), style: 'cancel' },
        { text: t('openAgent'), onPress: () => onOpenAgent(res.agent.id) },
      ]);
    } catch (err) {
      Alert.alert(t('templateUseFailed'), agentPackErrorMessage(err, t('templateUseFailed')));
    } finally {
      setBusyId(null);
    }
  };

  const pasteFromClipboard = async () => {
    try {
      const clip = (await Clipboard.getStringAsync()).trim();
      if (clip) setImportText(clip);
    } catch {
      /* clipboard unavailable — the textarea still takes pasted text */
    }
  };

  const submitImport = async () => {
    const raw = importText.trim();
    if (!raw || importBusy) return;
    setImportBusy(true);
    setImportError(null);
    try {
      const res = await packs.importPack(raw);
      setImportOpen(false);
      setImportText('');
      Alert.alert(t('templateCreated', { name: res.agent.name }), packSummaryText(t, res.imported, res.warnings) || undefined, [
        { text: t('close'), style: 'cancel' },
        { text: t('openAgent'), onPress: () => onOpenAgent(res.agent.id) },
      ]);
    } catch (err) {
      setImportError(agentPackErrorMessage(err, t('importPackFailed')));
    } finally {
      setImportBusy(false);
    }
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.titleRow}>
        <Text style={[styles.title, { color: colors.text }]} accessibilityRole="header">
          {t('templatesTitle')}
        </Text>
        <Pressable
          onPress={() => {
            setImportError(null);
            setImportOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel={t('importPack')}
          style={[styles.pill, { backgroundColor: colors.surfaceAlt }]}
        >
          <Text style={[styles.pillText, { color: colors.accent }]}>{t('importPack')}</Text>
        </Pressable>
      </View>
      <Text style={[styles.hint, { color: colors.textFaint }]}>{t('templatesHint')}</Text>

      {state === 'loading' ? (
        <Text style={[styles.hint, { color: colors.textMuted }]}>{tc('loading')}</Text>
      ) : null}

      {state === 'error' ? (
        <View style={styles.errorRow}>
          <Text style={[styles.hint, { color: colors.danger }]}>{t('templatesLoadFailed')}</Text>
          <Button label={tc('retry')} variant="secondary" onPress={() => void load()} />
        </View>
      ) : null}

      {state === 'ready' && templates.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.cards}>
          {templates.map((tpl) => (
            <View key={tpl.id} style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
              <View style={styles.cardTop}>
                <Text style={styles.emoji}>{tpl.emoji}</Text>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[styles.name, { color: colors.text }]} numberOfLines={2}>
                    {tpl.name}
                  </Text>
                  <Text style={[styles.category, { color: colors.textFaint }]}>{tpl.category}</Text>
                </View>
              </View>
              <Text style={[styles.desc, { color: colors.textMuted }]} numberOfLines={3}>
                {tpl.description}
              </Text>
              <View style={styles.chips}>
                {tpl.schedule ? <Chip label={t('badgeWeekly')} /> : null}
                {tpl.proactive ? <Chip label={t('badgeWatch')} /> : null}
                {tpl.pinnedLibrarySkills.map((skill) => (
                  <Chip key={skill} label={skill} tone="accent" />
                ))}
              </View>
              <Button
                label={busyId === tpl.id ? t('usingTemplate') : t('useTemplate')}
                onPress={() => void useTemplate(tpl)}
                busy={busyId === tpl.id}
                disabled={Boolean(busyId)}
                accessibilityLabel={`${t('useTemplate')}: ${tpl.name}`}
              />
            </View>
          ))}
        </ScrollView>
      ) : null}

      <Modal visible={importOpen} animationType="slide" transparent onRequestClose={() => { if (!importBusy) setImportOpen(false); }}>
        <View style={[styles.backdrop, { backgroundColor: colors.backdrop }]}>
          <View style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[styles.sheetTitle, { color: colors.text }]} accessibilityRole="header">
              {t('importPackTitle')}
            </Text>
            <Text style={[styles.hint, { color: colors.textMuted }]}>{t('importPackHint')}</Text>
            <TextInput
              value={importText}
              onChangeText={setImportText}
              placeholder={t('importPackPlaceholder')}
              placeholderTextColor={colors.textFaint}
              multiline
              editable={!importBusy}
              accessibilityLabel={t('importPackTitle')}
              style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
            />
            {importError ? (
              <Text style={[styles.errorText, { color: colors.danger }]} accessibilityRole="alert">
                {importError}
              </Text>
            ) : null}
            <View style={styles.actions}>
              <Button label={t('importPackPaste')} variant="secondary" onPress={() => void pasteFromClipboard()} disabled={importBusy} />
              <Button
                label={importBusy ? t('importPackImporting') : t('importPackSubmit')}
                onPress={() => void submitImport()}
                busy={importBusy}
                disabled={!importText.trim()}
              />
              <Button
                label={t('cancel')}
                variant="ghost"
                onPress={() => {
                  setImportOpen(false);
                  setImportError(null);
                }}
                disabled={importBusy}
              />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  title: { fontSize: 17, fontWeight: '600' },
  pill: { borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 },
  pillText: { fontSize: 13.5, fontWeight: '600' },
  hint: { fontSize: 13, lineHeight: 18 },
  errorRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  cards: { gap: 10, paddingRight: 4, paddingVertical: 2 },
  card: { width: 250, borderWidth: 1, borderRadius: 16, padding: 12, gap: 8 },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  emoji: { fontSize: 22 },
  name: { fontSize: 15.5, fontWeight: '600' },
  category: { fontSize: 12.5 },
  desc: { fontSize: 13.5, lineHeight: 18, minHeight: 36 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: 20, borderTopRightRadius: 20, borderWidth: StyleSheet.hairlineWidth, padding: 16, gap: 10, maxHeight: '85%' },
  sheetTitle: { fontSize: 17, fontWeight: '600' },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, minHeight: 150, fontSize: 14, textAlignVertical: 'top', fontFamily: 'monospace' },
  errorText: { fontSize: 13.5, lineHeight: 19 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
