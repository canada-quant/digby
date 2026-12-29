/**
 * FrontierChatCapabilities — native twin of frontend/app/digby/components/ChatCapabilitiesSection.tsx
 * (F1 "everything is a chat"). Mounted inside FrontierWorkspacePanel → Settings tab:
 *   1. Template                     (started-from, save as template, share by email or org gallery)
 *   2. Let others reach this chat   (identity rename, Slack/Teams channels, Meetings auto-join + join now, account channels)
 *   3. Watch my inbox & calendar    (enable/disable + mail/calendar/documents source summary)
 *   4. Share with my team           (publish/unpublish to organization, everyone toggle)
 *   5. Background                   (active/paused status, pause/resume, jump to Schedules tab)
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  Bookmark,
  CalendarClock,
  Inbox,
  Pause,
  Play,
  Plus,
  Share2,
  Users,
  Video,
  X,
} from 'lucide-react-native';
import {
  ApiError,
  type CapabilityChangePayload,
  type ChatCapabilities,
} from '@digby/api';
import { useRouter } from 'expo-router';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { openExternalLink } from '../lib/external-links';

export interface FrontierChatCapabilitiesProps {
  chatId: string;
  onOpenSchedules: () => void;
}

export function FrontierChatCapabilities({ chatId, onOpenSchedules }: FrontierChatCapabilitiesProps) {
  const { workspace, serverUrl } = useAuth();
  const router = useRouter();
  const { colors } = useTheme();
  const tw = useT('workspace');
  const tc = useT('common');

  const [caps, setCaps] = useState<ChatCapabilities | null>(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);

  // Template forms
  const [templateFormOpen, setTemplateFormOpen] = useState(false);
  const [tplName, setTplName] = useState('');
  const [tplDesc, setTplDesc] = useState('');
  const [tplStarters, setTplStarters] = useState('');
  const [shareOpen, setShareOpen] = useState(false);
  const [shareEmail, setShareEmail] = useState('');

  // Reach forms
  const [renameOpen, setRenameOpen] = useState(false);
  const [identityDraft, setIdentityDraft] = useState('');
  const [addingChannel, setAddingChannel] = useState<'slack' | 'teams' | null>(null);
  const [wsId, setWsId] = useState('');
  const [chId, setChId] = useState('');
  const [chName, setChName] = useState('');
  const [meetingFormOpen, setMeetingFormOpen] = useState(false);
  const [meetingUrl, setMeetingUrl] = useState('');

  // Team publish form
  const [teamOrgId, setTeamOrgId] = useState('');
  const [teamEveryone, setTeamEveryone] = useState(true);

  const load = useCallback(async () => {
    setHidden(false);
    try {
      const data = await workspace.getCapabilities(chatId);
      setCaps(data);
      if (data.identity?.name) setIdentityDraft(data.identity.name);
      if (data.team?.targets?.length) setTeamOrgId(data.team.targets[0].id);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        setHidden(true);
      }
      setCaps(null);
    }
  }, [chatId, workspace]);

  useEffect(() => {
    void load();
  }, [load]);

  const apply = async (change: CapabilityChangePayload): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    try {
      const updated = await workspace.applyCapability(chatId, change);
      setCaps(updated);
      return true;
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : tc('errorGeneric'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (hidden || !caps || !caps.eligible) return null;

  const base = serverUrl.replace(/\/+$/, '');
  const showReach =
    caps.reach.slack.available ||
    caps.reach.slack.enabled ||
    caps.reach.teams.available ||
    caps.reach.teams.enabled ||
    caps.reach.meetings.available ||
    caps.reach.meetings.enabled ||
    caps.reach.email.enabled ||
    caps.reach.imessage.enabled;

  const accountProviders = (['email', 'imessage'] as const).filter(
    (p) => caps.reach[p].available || caps.reach[p].enabled
  );

  const showInbox = caps.inboxWatch.available || caps.inboxWatch.enabled;
  const showTeam = caps.team.available || caps.team.published;
  const showBg =
    caps.background.schedules.length > 0 ||
    caps.background.status === 'paused' ||
    caps.inboxWatch.enabled ||
    caps.reach.slack.enabled ||
    caps.reach.teams.enabled ||
    caps.reach.meetings.enabled;

  return (
    <View style={styles.wrap}>
      {/* ── 1. Template ── */}
      {caps.template.available || caps.template.startedFrom || caps.template.saved ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('capTemplateTitle')}</Text>
          <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            {caps.template.startedFrom ? (
              <Text style={[styles.mutedLine, { color: colors.textMuted }]}>
                {tw('capStartedFrom', { name: caps.template.startedFrom.name })}
              </Text>
            ) : null}

            {caps.template.saved ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.bodyLine, { color: colors.text }]}>
                  {tw('capSavedAs', { name: caps.template.saved.name })}
                </Text>
                {!shareOpen ? (
                  <Pressable
                    onPress={() => setShareOpen(true)}
                    disabled={busy}
                    style={({ pressed }) => [styles.rowBtn, pressed && { backgroundColor: colors.hover }]}
                  >
                    <Share2 size={14} color={colors.textMuted} strokeWidth={1.75} />
                    <Text style={[styles.rowBtnText, { color: colors.text }]}>{tw('capShareTemplate')}</Text>
                  </Pressable>
                ) : (
                  <View style={{ gap: 6 }}>
                    <TextInput
                      value={shareEmail}
                      onChangeText={setShareEmail}
                      placeholder={tw('capShareEmail')}
                      placeholderTextColor={colors.textFaint}
                      keyboardType="email-address"
                      autoCapitalize="none"
                      style={[styles.input, { color: colors.text, borderColor: colors.border }]}
                    />
                    <View style={styles.btnRow}>
                      <Pressable
                        disabled={busy || !shareEmail.trim()}
                        onPress={async () => {
                          if (await apply({ kind: 'template.share', email: shareEmail.trim() })) {
                            setShareEmail('');
                            setShareOpen(false);
                          }
                        }}
                        style={[styles.pillBtn, { backgroundColor: colors.send, opacity: !shareEmail.trim() ? 0.5 : 1 }]}
                      >
                        <Text style={[styles.pillBtnText, { color: colors.sendInk }]}>{tw('capSend')}</Text>
                      </Pressable>
                      {caps.template.saved.visibility !== 'org' ? (
                        <Pressable
                          disabled={busy}
                          onPress={() => void apply({ kind: 'template.share', gallery: true })}
                          style={[styles.pillBtnOutline, { borderColor: colors.border }]}
                        >
                          <Text style={[styles.pillBtnText, { color: colors.text }]}>{tw('capShareGallery')}</Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        onPress={() => setShareOpen(false)}
                        style={[styles.pillBtnOutline, { borderColor: colors.border }]}
                      >
                        <Text style={[styles.pillBtnText, { color: colors.textMuted }]}>{tc('cancel')}</Text>
                      </Pressable>
                    </View>
                  </View>
                )}
              </View>
            ) : null}

            {!templateFormOpen ? (
              <Pressable
                onPress={() => setTemplateFormOpen(true)}
                disabled={busy}
                style={({ pressed }) => [styles.rowBtn, pressed && { backgroundColor: colors.hover }]}
              >
                <Bookmark size={14} color={colors.textMuted} strokeWidth={1.75} />
                <Text style={[styles.rowBtnText, { color: colors.text }]}>
                  {caps.template.saved ? tw('capSaveAsNewTemplate') : tw('capSaveAsTemplate')}
                </Text>
              </Pressable>
            ) : (
              <View style={{ gap: 6 }}>
                <TextInput
                  value={tplName}
                  onChangeText={setTplName}
                  placeholder={tw('capTemplateName')}
                  placeholderTextColor={colors.textFaint}
                  style={[styles.input, { color: colors.text, borderColor: colors.border }]}
                />
                <TextInput
                  value={tplDesc}
                  onChangeText={setTplDesc}
                  placeholder={tw('capTemplateDesc')}
                  placeholderTextColor={colors.textFaint}
                  style={[styles.input, { color: colors.text, borderColor: colors.border }]}
                />
                <TextInput
                  value={tplStarters}
                  onChangeText={setTplStarters}
                  placeholder={tw('capTemplateStarters')}
                  placeholderTextColor={colors.textFaint}
                  multiline
                  style={[styles.input, { minHeight: 62, textAlignVertical: 'top', color: colors.text, borderColor: colors.border }]}
                />
                <View style={styles.btnRow}>
                  <Pressable
                    disabled={busy}
                    onPress={async () => {
                      const starters = tplStarters
                        .split('\n')
                        .map((l) => l.trim())
                        .filter(Boolean);
                      const ok = await apply({
                        kind: 'template.save',
                        ...(tplName.trim() ? { name: tplName.trim() } : {}),
                        ...(tplDesc.trim() ? { description: tplDesc.trim() } : {}),
                        ...(starters.length ? { starters } : {}),
                      });
                      if (ok) {
                        setTemplateFormOpen(false);
                        setTplName('');
                        setTplDesc('');
                        setTplStarters('');
                      }
                    }}
                    style={[styles.pillBtn, { backgroundColor: colors.send }]}
                  >
                    {busy ? (
                      <ActivityIndicator size="small" color={colors.sendInk} />
                    ) : (
                      <Text style={[styles.pillBtnText, { color: colors.sendInk }]}>{tc('save')}</Text>
                    )}
                  </Pressable>
                  <Pressable
                    onPress={() => setTemplateFormOpen(false)}
                    style={[styles.pillBtnOutline, { borderColor: colors.border }]}
                  >
                    <Text style={[styles.pillBtnText, { color: colors.textMuted }]}>{tc('cancel')}</Text>
                  </Pressable>
                </View>
              </View>
            )}
          </View>
        </View>
      ) : null}

      {/* ── 2. Let others reach this chat ── */}
      {showReach ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('capReachTitle')}</Text>
          <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            {caps.identity ? (
              <View style={{ gap: 4 }}>
                <Text style={[styles.subLabel, { color: colors.textFaint }]}>{tw('capNameOthersSee')}</Text>
                {!renameOpen ? (
                  <View style={styles.betweenRow}>
                    <Text style={[styles.bodyLine, { color: colors.text }]}>{caps.identity.name}</Text>
                    <Pressable
                      onPress={() => {
                        setIdentityDraft(caps.identity?.name ?? '');
                        setRenameOpen(true);
                      }}
                      style={[styles.pillBtnOutline, { borderColor: colors.border }]}
                    >
                      <Text style={[styles.pillBtnText, { color: colors.textMuted }]}>{tw('capRename')}</Text>
                    </Pressable>
                  </View>
                ) : (
                  <View style={styles.btnRow}>
                    <TextInput
                      value={identityDraft}
                      onChangeText={setIdentityDraft}
                      style={[styles.input, { flex: 1, color: colors.text, borderColor: colors.border }]}
                    />
                    <Pressable
                      disabled={busy || !identityDraft.trim()}
                      onPress={async () => {
                        if (await apply({ kind: 'identity.rename', name: identityDraft.trim() })) {
                          setRenameOpen(false);
                        }
                      }}
                      style={[styles.pillBtn, { backgroundColor: colors.send }]}
                    >
                      <Text style={[styles.pillBtnText, { color: colors.sendInk }]}>{tc('save')}</Text>
                    </Pressable>
                  </View>
                )}
              </View>
            ) : null}

            {/* Slack & Teams channel bindings */}
            {(['slack', 'teams'] as const).map((provider) => {
              const entry = caps.reach[provider];
              if (!entry.available && !entry.enabled) return null;
              const channels = entry.details.channels ?? [];
              return (
                <View key={provider} style={{ gap: 5 }}>
                  <Text style={[styles.subLabel, { color: colors.textMuted }]}>
                    {provider === 'slack' ? tw('capSlack') : tw('capTeams')}
                  </Text>
                  {channels.length === 0 ? (
                    <Text style={[styles.mutedLine, { color: colors.textFaint }]}>{tw('capNoChannels')}</Text>
                  ) : (
                    channels.map((ch) => (
                      <View key={ch.id} style={styles.betweenRow}>
                        <Text style={[styles.bodyLine, { color: colors.text }]} numberOfLines={1}>
                          #{ch.name} · {ch.mode}
                        </Text>
                        <Pressable
                          disabled={busy}
                          onPress={() => void apply({ kind: 'reach.disconnect', provider, bindingId: ch.id })}
                          hitSlop={6}
                        >
                          <X size={14} color={colors.textFaint} />
                        </Pressable>
                      </View>
                    ))
                  )}
                  {entry.available && addingChannel !== provider ? (
                    <Pressable
                      onPress={() => setAddingChannel(provider)}
                      style={({ pressed }) => [styles.rowBtn, pressed && { backgroundColor: colors.hover }]}
                    >
                      <Plus size={14} color={colors.textMuted} strokeWidth={2} />
                      <Text style={[styles.rowBtnText, { color: colors.text }]}>{tw('capAddChannel')}</Text>
                    </Pressable>
                  ) : null}
                  {addingChannel === provider ? (
                    <View style={{ gap: 6 }}>
                      <TextInput
                        value={wsId}
                        onChangeText={setWsId}
                        placeholder={tw('capWorkspaceId')}
                        placeholderTextColor={colors.textFaint}
                        style={[styles.input, { color: colors.text, borderColor: colors.border }]}
                      />
                      <TextInput
                        value={chId}
                        onChangeText={setChId}
                        placeholder={tw('capChannelId')}
                        placeholderTextColor={colors.textFaint}
                        style={[styles.input, { color: colors.text, borderColor: colors.border }]}
                      />
                      <TextInput
                        value={chName}
                        onChangeText={setChName}
                        placeholder={tw('capChannelName')}
                        placeholderTextColor={colors.textFaint}
                        style={[styles.input, { color: colors.text, borderColor: colors.border }]}
                      />
                      <View style={styles.btnRow}>
                        <Pressable
                          disabled={busy || !wsId.trim() || !chId.trim()}
                          onPress={async () => {
                            const ok = await apply({
                              kind: 'reach.connect',
                              provider,
                              workspaceId: wsId.trim(),
                              channelId: chId.trim(),
                              channelName: chName.trim().replace(/^#/, '') || null,
                              mode: 'mentions',
                            });
                            if (ok) {
                              setAddingChannel(null);
                              setWsId('');
                              setChId('');
                              setChName('');
                            }
                          }}
                          style={[
                            styles.pillBtn,
                            { backgroundColor: colors.send, opacity: !wsId.trim() || !chId.trim() ? 0.5 : 1 },
                          ]}
                        >
                          <Text style={[styles.pillBtnText, { color: colors.sendInk }]}>{tw('capConnect')}</Text>
                        </Pressable>
                        <Pressable
                          onPress={() => setAddingChannel(null)}
                          style={[styles.pillBtnOutline, { borderColor: colors.border }]}
                        >
                          <Text style={[styles.pillBtnText, { color: colors.textMuted }]}>{tc('cancel')}</Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })}

            {/* Meetings auto-join + join now */}
            {caps.reach.meetings.available || caps.reach.meetings.enabled ? (
              <View style={{ gap: 6 }}>
                <View style={styles.betweenRow}>
                  <View style={styles.iconLabelRow}>
                    <Video size={14.5} color={colors.textMuted} strokeWidth={1.75} />
                    <Text style={[styles.bodyLine, { color: colors.text }]}>{tw('capMeetings')}</Text>
                  </View>
                  <Switch
                    value={caps.reach.meetings.enabled}
                    disabled={busy || (!caps.reach.meetings.enabled && !caps.reach.meetings.available)}
                    onValueChange={(v) =>
                      void apply({ kind: v ? 'reach.connect' : 'reach.disconnect', provider: 'meetings' })
                    }
                    trackColor={{ true: colors.accent, false: colors.border }}
                  />
                </View>
                {caps.reach.meetings.available && !meetingFormOpen ? (
                  <Pressable
                    onPress={() => setMeetingFormOpen(true)}
                    style={({ pressed }) => [styles.rowBtn, pressed && { backgroundColor: colors.hover }]}
                  >
                    <Video size={14} color={colors.textMuted} strokeWidth={1.75} />
                    <Text style={[styles.rowBtnText, { color: colors.text }]}>{tw('capSendToMeeting')}</Text>
                  </Pressable>
                ) : null}
                {meetingFormOpen ? (
                  <View style={{ gap: 6 }}>
                    <TextInput
                      value={meetingUrl}
                      onChangeText={setMeetingUrl}
                      placeholder={tw('capMeetingLink')}
                      placeholderTextColor={colors.textFaint}
                      autoCapitalize="none"
                      autoCorrect={false}
                      keyboardType="url"
                      style={[styles.input, { color: colors.text, borderColor: colors.border }]}
                    />
                    <View style={styles.btnRow}>
                      <Pressable
                        disabled={busy || !meetingUrl.trim()}
                        onPress={async () => {
                          if (await apply({ kind: 'meeting.join', url: meetingUrl.trim() })) {
                            setMeetingUrl('');
                            setMeetingFormOpen(false);
                          }
                        }}
                        style={[styles.pillBtn, { backgroundColor: colors.send, opacity: !meetingUrl.trim() ? 0.5 : 1 }]}
                      >
                        <Text style={[styles.pillBtnText, { color: colors.sendInk }]}>{tw('capJoinMeeting')}</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => setMeetingFormOpen(false)}
                        style={[styles.pillBtnOutline, { borderColor: colors.border }]}
                      >
                        <Text style={[styles.pillBtnText, { color: colors.textMuted }]}>{tc('cancel')}</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* Account-level channels summary */}
            {accountProviders.length > 0 ? (
              <View style={{ gap: 3 }}>
                <Text style={[styles.subLabel, { color: colors.textFaint }]}>{tw('capAccountChannels')}</Text>
                <Text style={[styles.mutedLine, { color: colors.textMuted }]}>
                  {accountProviders
                    .map((p) => `${p[0].toUpperCase()}${p.slice(1)}: ${caps.reach[p].enabled ? 'On' : 'Off'}`)
                    .join(' · ')}
                </Text>
                <Pressable onPress={() => void openExternalLink(`${base}/account?tab=integrations`)}>
                  <Text style={[styles.linkText, { color: colors.textMuted }]}>{tw('capManageIntegrations')}</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* ── 3. Watch my inbox & calendar ── */}
      {showInbox ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('capInboxTitle')}</Text>
          <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            <Text style={[styles.mutedLine, { color: colors.textMuted }]}>{tw('capInboxAccountNote')}</Text>
            <Pressable onPress={() => router.push('/settings')}>
              <Text style={[styles.linkText, { color: colors.text }]}>{tw('capManageAmbientWatch')}</Text>
            </Pressable>
            <View style={styles.betweenRow}>
              <View style={styles.iconLabelRow}>
                <Inbox size={14.5} color={colors.textMuted} strokeWidth={1.75} />
                <Text style={[styles.bodyLine, { color: colors.text }]}>
                  {caps.inboxWatch.enabled ? tw('capInboxOn') : tw('capInboxOff')}
                </Text>
              </View>
              <Switch
                value={caps.inboxWatch.enabled}
                disabled={busy || (!caps.inboxWatch.enabled && !caps.inboxWatch.connected)}
                onValueChange={(v) =>
                  void apply({ kind: v ? 'inbox_watch.enable' : 'inbox_watch.disable' })
                }
                trackColor={{ true: colors.accent, false: colors.border }}
              />
            </View>
            {caps.inboxWatch.enabled && caps.inboxWatch.openItems > 0 ? (
              <Text style={[styles.mutedLine, { color: colors.textFaint }]}>
                {tw('capOpenItems', { count: caps.inboxWatch.openItems })}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* ── 4. Share with my team ── */}
      {showTeam ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('capTeamTitle')}</Text>
          <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            {caps.team.published ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.bodyLine, { color: colors.text }]}>
                  {tw('capTeamSharedWith', { org: caps.team.organization?.name ?? '' })}
                </Text>
                <Pressable
                  disabled={busy}
                  onPress={() => void apply({ kind: 'team.unpublish' })}
                  style={({ pressed }) => [styles.rowBtn, pressed && { backgroundColor: colors.hover }]}
                >
                  <X size={14} color={colors.textMuted} strokeWidth={1.75} />
                  <Text style={[styles.rowBtnText, { color: colors.text }]}>{tw('capTeamStop')}</Text>
                </Pressable>
              </View>
            ) : (
              <View style={{ gap: 8 }}>
                {caps.team.targets.length > 0 ? (
                  <View style={styles.btnRow}>
                    {caps.team.targets.map((org) => (
                      <Pressable
                        key={org.id}
                        onPress={() => setTeamOrgId(org.id)}
                        style={[
                          styles.pillBtnOutline,
                          {
                            borderColor: teamOrgId === org.id ? colors.accent : colors.border,
                            backgroundColor: teamOrgId === org.id ? colors.active : 'transparent',
                          },
                        ]}
                      >
                        <Text style={[styles.pillBtnText, { color: colors.text }]}>{org.name}</Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}
                <View style={styles.betweenRow}>
                  <Text style={[styles.mutedLine, { color: colors.textMuted }]}>{tw('capTeamEveryone')}</Text>
                  <Switch
                    value={teamEveryone}
                    onValueChange={setTeamEveryone}
                    trackColor={{ true: colors.accent, false: colors.border }}
                  />
                </View>
                <Pressable
                  disabled={busy || !teamOrgId}
                  onPress={() =>
                    void apply({ kind: 'team.publish', organizationId: teamOrgId, everyone: teamEveryone })
                  }
                  style={[styles.pillBtn, { backgroundColor: colors.send, alignSelf: 'flex-start', opacity: !teamOrgId ? 0.5 : 1 }]}
                >
                  <Users size={13.5} color={colors.sendInk} strokeWidth={1.75} />
                  <Text style={[styles.pillBtnText, { color: colors.sendInk }]}>{tw('capTeamPublish')}</Text>
                </Pressable>
              </View>
            )}
          </View>
        </View>
      ) : null}

      {/* ── 5. Background ── */}
      {showBg ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{tw('capBackgroundTitle')}</Text>
          <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            <Text style={[styles.bodyLine, { color: colors.text }]}>
              {caps.background.status === 'paused' ? tw('capBackgroundPaused') : tw('capBackgroundActive')}
            </Text>
            <Pressable
              disabled={busy}
              onPress={() =>
                void apply({
                  kind: caps.background.status === 'paused' ? 'background.resume' : 'background.pause',
                })
              }
              style={({ pressed }) => [styles.rowBtn, pressed && { backgroundColor: colors.hover }]}
            >
              {caps.background.status === 'paused' ? (
                <Play size={14} color={colors.textMuted} strokeWidth={1.75} />
              ) : (
                <Pause size={14} color={colors.textMuted} strokeWidth={1.75} />
              )}
              <Text style={[styles.rowBtnText, { color: colors.text }]}>
                {caps.background.status === 'paused' ? tw('capBackgroundResume') : tw('capBackgroundPause')}
              </Text>
            </Pressable>
            <Pressable
              onPress={onOpenSchedules}
              style={({ pressed }) => [styles.rowBtn, pressed && { backgroundColor: colors.hover }]}
            >
              <CalendarClock size={14} color={colors.textMuted} strokeWidth={1.75} />
              <Text style={[styles.rowBtnText, { color: colors.textMuted }]}>{tw('capManageSchedules')}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 14 },
  sectionBlock: { gap: 6 },
  sectionLabel: { fontSize: 11.5, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  subLabel: { fontSize: 12, fontWeight: '600' },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 12, gap: 10 },
  bodyLine: { fontSize: 13.5, fontWeight: '500', flexShrink: 1 },
  mutedLine: { fontSize: 12.5, lineHeight: 17 },
  betweenRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  iconLabelRow: { flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1 },
  rowBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingHorizontal: 4, borderRadius: 8 },
  rowBtnText: { fontSize: 13.5, fontWeight: '500' },
  input: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7, fontSize: 13 },
  btnRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  pillBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 },
  pillBtnOutline: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 11, paddingVertical: 5 },
  pillBtnText: { fontSize: 12.5, fontWeight: '600' },
  linkText: { fontSize: 12.5, textDecorationLine: 'underline', marginTop: 2 },
});
