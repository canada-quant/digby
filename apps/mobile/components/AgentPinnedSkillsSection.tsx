/**
 * Hermes-Plus (P1) — the agent detail screen's "Pinned skills" panel.
 *
 * Lists the agent's pinned SKILL.md definitions (GET /named-agents/:id/skills)
 * and lets the owner pin a skill (built-in library name, a pasted complete
 * SKILL.md, or name + description + body), edit description/body, and unpin
 * with a confirm dialog. The safety scan's verdict is surfaced after a pin or
 * edit, and a refused content (422) shows the server's own sentence.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import {
  agentPackErrorMessage,
  agentPacksApi,
  type AgentSkillDto,
  type AgentSkillPinInput,
  type AgentSkillScan,
} from '../lib/agent-packs';
import { Button, Chip } from './ui';

type AddMode = 'library' | 'skillMd' | 'manual';

export default function AgentPinnedSkillsSection({ agentId }: { agentId: string }) {
  const { api } = useAuth();
  const packs = useMemo(() => agentPacksApi(api), [api]);
  const { colors } = useTheme();
  const t = useT('agents');
  const tc = useT('common');
  const [skills, setSkills] = useState<AgentSkillDto[] | null>(null);
  const [limit, setLimit] = useState(20);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [adding, setAdding] = useState(false);
  const [mode, setMode] = useState<AddMode>('library');
  const [libraryName, setLibraryName] = useState('');
  const [skillMd, setSkillMd] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [editDescription, setEditDescription] = useState('');
  const [editBody, setEditBody] = useState('');

  const scanNotice = (scan: AgentSkillScan | null | undefined): string | undefined =>
    scan && scan.verdict && scan.verdict !== 'clean' && scan.summary ? t('pinnedSkillsScanWarning', { summary: scan.summary }) : undefined;

  const load = useCallback(async () => {
    setLoadError(undefined);
    try {
      const res = await packs.skills(agentId);
      setSkills(res.skills ?? []);
      setLimit(res.limit ?? 20);
    } catch (err) {
      setLoadError(agentPackErrorMessage(err, t('pinnedSkillsLoadFailed')));
      setSkills((prev) => prev ?? []);
    }
  }, [agentId, packs, t]);

  useEffect(() => {
    setSkills(null);
    setEditing(null);
    setNotice(undefined);
    setFormError(undefined);
    setAdding(false);
    void load();
  }, [load]);

  const submitPin = async () => {
    if (busy) return;
    let input: AgentSkillPinInput;
    if (mode === 'library') {
      const value = libraryName.trim();
      if (!value) return;
      input = { librarySkill: value };
    } else if (mode === 'skillMd') {
      if (!skillMd.trim()) return;
      input = { skillMd };
    } else {
      if (!name.trim() || !description.trim() || !body.trim()) return;
      input = { name: name.trim(), description: description.trim(), body };
    }
    setBusy('add');
    setFormError(undefined);
    try {
      const res = await packs.pinSkill(agentId, input);
      setSkills((prev) => [...(prev ?? []).filter((s) => s.name !== res.skill.name), res.skill]);
      setNotice(scanNotice(res.scan));
      setAdding(false);
      setLibraryName('');
      setSkillMd('');
      setName('');
      setDescription('');
      setBody('');
    } catch (err) {
      setFormError(agentPackErrorMessage(err, t('pinnedSkillsPinFailed')));
    } finally {
      setBusy(null);
    }
  };

  const saveEdit = async (skill: AgentSkillDto) => {
    if (busy) return;
    setBusy(`edit:${skill.name}`);
    setFormError(undefined);
    try {
      const res = await packs.updateSkill(agentId, skill.name, { description: editDescription.trim(), body: editBody });
      setSkills((prev) => (prev ?? []).map((s) => (s.name === skill.name ? res.skill : s)));
      setNotice(scanNotice(res.scan));
      setEditing(null);
    } catch (err) {
      setFormError(agentPackErrorMessage(err, t('pinnedSkillsUpdateFailed')));
    } finally {
      setBusy(null);
    }
  };

  const unpin = async (skill: AgentSkillDto) => {
    if (busy) return;
    setBusy(`unpin:${skill.name}`);
    setFormError(undefined);
    try {
      await packs.unpinSkill(agentId, skill.name);
      setSkills((prev) => (prev ?? []).filter((s) => s.name !== skill.name));
      setNotice(t('pinnedSkillsUnpinned'));
    } catch (err) {
      setFormError(agentPackErrorMessage(err, t('pinnedSkillsUpdateFailed')));
    } finally {
      setBusy(null);
    }
  };

  const askUnpin = (skill: AgentSkillDto) => {
    Alert.alert(t('pinnedSkillsUnpinConfirm', { name: skill.name }), undefined, [
      { text: t('cancel'), style: 'cancel' },
      { text: t('pinnedSkillsUnpin'), style: 'destructive', onPress: () => void unpin(skill) },
    ]);
  };

  const inputStyle = [styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }];

  return (
    <View style={[styles.panel, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <View style={styles.titleRow}>
        <Text style={[styles.h2, { color: colors.text }]} accessibilityRole="header">
          {t('pinnedSkillsTitle')}
        </Text>
        {skills && skills.length > 0 ? (
          <Text style={[styles.count, { color: colors.textFaint }]}>{t('pinnedSkillsCount', { count: skills.length, limit })}</Text>
        ) : null}
      </View>

      {skills === null && !loadError ? (
        <Text style={[styles.note, { color: colors.textMuted }]}>{tc('loading')}</Text>
      ) : loadError ? (
        <View style={styles.errorRow}>
          <Text style={[styles.note, { color: colors.danger, flex: 1 }]} accessibilityRole="alert">
            {loadError}
          </Text>
          <Button label={tc('retry')} variant="secondary" onPress={() => void load()} />
        </View>
      ) : skills && skills.length === 0 ? (
        <Text style={[styles.note, { color: colors.textMuted }]}>{t('pinnedSkillsEmpty')}</Text>
      ) : null}

      {notice ? (
        <Text style={[styles.note, { color: colors.warning }]} accessibilityLiveRegion="polite">
          {notice}
        </Text>
      ) : null}
      {formError ? (
        <Text style={[styles.note, { color: colors.danger }]} accessibilityRole="alert">
          {formError}
        </Text>
      ) : null}

      {(skills ?? []).map((skill) => {
        const isEditing = editing === skill.name;
        return (
          <View key={skill.name} style={[styles.skillRow, { borderColor: colors.border }]}>
            {isEditing ? (
              <View style={{ gap: 8 }}>
                <Text style={[styles.skillName, { color: colors.text }]}>{skill.name}</Text>
                <Text style={[styles.label, { color: colors.textFaint }]}>{t('pinnedSkillsDescriptionLabel')}</Text>
                <TextInput
                  value={editDescription}
                  onChangeText={setEditDescription}
                  editable={!busy}
                  accessibilityLabel={t('pinnedSkillsDescriptionLabel')}
                  style={inputStyle}
                />
                <Text style={[styles.label, { color: colors.textFaint }]}>{t('pinnedSkillsBodyLabel')}</Text>
                <TextInput
                  value={editBody}
                  onChangeText={setEditBody}
                  multiline
                  editable={!busy}
                  accessibilityLabel={t('pinnedSkillsBodyLabel')}
                  style={[inputStyle, styles.multiline]}
                />
                <View style={styles.actions}>
                  <Button
                    label={busy === `edit:${skill.name}` ? t('pinnedSkillsSavingEdit') : t('pinnedSkillsSave')}
                    variant="secondary"
                    onPress={() => void saveEdit(skill)}
                    busy={busy === `edit:${skill.name}`}
                    disabled={Boolean(busy)}
                  />
                  <Button label={t('cancel')} variant="ghost" onPress={() => setEditing(null)} disabled={Boolean(busy)} />
                </View>
              </View>
            ) : (
              <>
                <Text style={[styles.skillName, { color: colors.text }]}>{skill.name}</Text>
                <Text style={[styles.note, { color: colors.textMuted }]}>{skill.description}</Text>
                <View style={styles.actions}>
                  <Button
                    label={t('pinnedSkillsEdit')}
                    variant="secondary"
                    onPress={() => {
                      setEditing(skill.name);
                      setEditDescription(skill.description);
                      setEditBody(skill.body);
                      setFormError(undefined);
                    }}
                    disabled={Boolean(busy)}
                    accessibilityLabel={t('pinnedSkillsEditTitle', { name: skill.name })}
                  />
                  <Button
                    label={t('pinnedSkillsUnpin')}
                    variant="ghost"
                    onPress={() => askUnpin(skill)}
                    disabled={Boolean(busy)}
                    accessibilityLabel={`${t('pinnedSkillsUnpin')}: ${skill.name}`}
                  />
                </View>
              </>
            )}
          </View>
        );
      })}

      {adding ? (
        <View style={[styles.form, { borderColor: colors.border }]}>
          <View style={styles.modes}>
            {(['library', 'skillMd', 'manual'] as AddMode[]).map((m) => (
              <Pressable
                key={m}
                onPress={() => setMode(m)}
                accessibilityRole="radio"
                accessibilityState={{ checked: mode === m }}
                disabled={Boolean(busy)}
              >
                <Chip label={m === 'library' ? t('pinnedSkillsModeLibrary') : m === 'skillMd' ? t('pinnedSkillsModeSkillMd') : t('pinnedSkillsModeManual')} tone={mode === m ? 'accent' : 'neutral'} />
              </Pressable>
            ))}
          </View>
          {mode === 'library' ? (
            <>
              <Text style={[styles.label, { color: colors.textFaint }]}>{t('pinnedSkillsLibraryLabel')}</Text>
              <TextInput
                value={libraryName}
                onChangeText={setLibraryName}
                placeholder={t('pinnedSkillsLibraryPlaceholder')}
                placeholderTextColor={colors.textFaint}
                autoCapitalize="none"
                editable={!busy}
                accessibilityLabel={t('pinnedSkillsLibraryLabel')}
                style={inputStyle}
              />
            </>
          ) : null}
          {mode === 'skillMd' ? (
            <>
              <Text style={[styles.label, { color: colors.textFaint }]}>{t('pinnedSkillsSkillMdLabel')}</Text>
              <TextInput
                value={skillMd}
                onChangeText={setSkillMd}
                placeholder={t('pinnedSkillsSkillMdPlaceholder')}
                placeholderTextColor={colors.textFaint}
                multiline
                editable={!busy}
                accessibilityLabel={t('pinnedSkillsSkillMdLabel')}
                style={[inputStyle, styles.multiline]}
              />
            </>
          ) : null}
          {mode === 'manual' ? (
            <>
              <Text style={[styles.label, { color: colors.textFaint }]}>{t('pinnedSkillsNameLabel')}</Text>
              <TextInput
                value={name}
                onChangeText={setName}
                placeholder={t('pinnedSkillsNamePlaceholder')}
                placeholderTextColor={colors.textFaint}
                autoCapitalize="none"
                editable={!busy}
                accessibilityLabel={t('pinnedSkillsNameLabel')}
                style={inputStyle}
              />
              <Text style={[styles.label, { color: colors.textFaint }]}>{t('pinnedSkillsDescriptionLabel')}</Text>
              <TextInput
                value={description}
                onChangeText={setDescription}
                placeholder={t('pinnedSkillsDescriptionPlaceholder')}
                placeholderTextColor={colors.textFaint}
                editable={!busy}
                accessibilityLabel={t('pinnedSkillsDescriptionLabel')}
                style={inputStyle}
              />
              <Text style={[styles.label, { color: colors.textFaint }]}>{t('pinnedSkillsBodyLabel')}</Text>
              <TextInput
                value={body}
                onChangeText={setBody}
                multiline
                editable={!busy}
                accessibilityLabel={t('pinnedSkillsBodyLabel')}
                style={[inputStyle, styles.multiline]}
              />
            </>
          ) : null}
          <View style={styles.actions}>
            <Button
              label={busy === 'add' ? t('pinnedSkillsSaving') : t('pinnedSkillsSubmit')}
              onPress={() => void submitPin()}
              busy={busy === 'add'}
              disabled={Boolean(busy)}
            />
            <Button
              label={t('cancel')}
              variant="ghost"
              onPress={() => {
                setAdding(false);
                setFormError(undefined);
              }}
              disabled={Boolean(busy)}
            />
          </View>
        </View>
      ) : (
        <Button
          label={t('pinnedSkillsAdd')}
          variant="secondary"
          onPress={() => {
            setAdding(true);
            setFormError(undefined);
          }}
          disabled={Boolean(busy) || loadError !== undefined}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, gap: 10 },
  titleRow: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  h2: { fontSize: 17, fontWeight: '600' },
  count: { fontSize: 12.5 },
  note: { fontSize: 14, lineHeight: 20 },
  errorRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  skillRow: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10, gap: 6 },
  skillName: { fontSize: 15, fontWeight: '600', fontFamily: 'monospace' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  form: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10, gap: 6 },
  modes: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  label: { fontSize: 12.5 },
  input: { borderWidth: 1, borderRadius: 10, padding: 10, fontSize: 15 },
  multiline: { minHeight: 90, textAlignVertical: 'top', fontFamily: 'monospace' },
});
