/**
 * Memory Studio (/memory) — pure native twin of frontend/app/digby/account/MemoryTab.tsx.
 * Four views: Facts (with per-fact bi-temporal history), Knowledge Graph,
 * Procedural Learnings, and Writing Style.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Redirect, useFocusEffect } from 'expo-router';
import {
  Check,
  History,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react-native';
import type {
  StudioFactVersion,
  StudioKnowledgeGraphData,
  StudioLearningsData,
  StudioProceduralLearning,
  WritingStyleConciseness,
  WritingStyleProfile,
  WritingStyleTone,
} from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { Button, CenteredState } from '../components/ui';
import {
  filterVisibleMemoryFacts,
  groupStudioLearnings,
  shortMemoryDate,
} from '../lib/memory-studio';

type StudioTab = 'facts' | 'graph' | 'learnings' | 'style';

const TONE_OPTIONS: ReadonlyArray<{ id: WritingStyleTone; key: 'styleToneDirect' | 'styleToneWarm' | 'styleToneFormal' }> = [
  { id: 'direct', key: 'styleToneDirect' },
  { id: 'warm', key: 'styleToneWarm' },
  { id: 'formal', key: 'styleToneFormal' },
];

const LENGTH_OPTIONS: ReadonlyArray<{ id: WritingStyleConciseness; key: 'styleLengthConcise' | 'styleLengthBalanced' | 'styleLengthDetailed' }> = [
  { id: 'concise', key: 'styleLengthConcise' },
  { id: 'balanced', key: 'styleLengthBalanced' },
  { id: 'detailed', key: 'styleLengthDetailed' },
];

export default function MemoryScreen() {
  const { user, memory } = useAuth();
  const { colors } = useTheme();
  const t = useT('memory');
  const tc = useT('common');

  const [tab, setTab] = useState<StudioTab>('facts');
  const [refreshing, setRefreshing] = useState(false);

  // ── Facts state ──
  const [facts, setFacts] = useState<Array<[string, string]> | null>(null);
  const [factsError, setFactsError] = useState<string | undefined>();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editKey, setEditKey] = useState('');
  const [editValue, setEditValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);

  // Per-fact bi-temporal history modal
  const [historyKey, setHistoryKey] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | undefined>();
  const [historyVersions, setHistoryVersions] = useState<StudioFactVersion[]>([]);

  // ── Knowledge Graph state ──
  const [kg, setKg] = useState<StudioKnowledgeGraphData | null>(null);
  const [kgError, setKgError] = useState<string | undefined>();
  const [kgQuery, setKgQuery] = useState('');
  const [kgIncludeExpired, setKgIncludeExpired] = useState(false);
  const [kgBusyEdgeId, setKgBusyEdgeId] = useState<string | null>(null);

  // ── Procedural Learnings state ──
  const [learnings, setLearnings] = useState<StudioLearningsData | null>(null);
  const [learningsError, setLearningsError] = useState<string | undefined>();
  const [learningBusyId, setLearningBusyId] = useState<string | null>(null);
  const [showArchivedLearnings, setShowArchivedLearnings] = useState(false);

  // ── Writing Style state ──
  const [styleProfile, setStyleProfile] = useState<WritingStyleProfile | null>(null);
  const [styleError, setStyleError] = useState<string | undefined>();
  const [tone, setTone] = useState<WritingStyleTone | null>(null);
  const [conciseness, setConciseness] = useState<WritingStyleConciseness | null>(null);
  const [signOff, setSignOff] = useState('');
  const [customNotes, setCustomNotes] = useState('');
  const [styleSaving, setStyleSaving] = useState(false);
  const [styleSaved, setStyleSaved] = useState(false);

  const loadFacts = useCallback(async () => {
    try {
      const map = await memory.get();
      setFacts(filterVisibleMemoryFacts(map));
      setFactsError(undefined);
    } catch {
      setFactsError(t('loadFailed'));
    }
  }, [memory, t]);

  const loadKg = useCallback(
    async (opts?: { q?: string; includeExpired?: boolean }) => {
      try {
        const data = await memory.getKnowledgeGraph({
          q: opts?.q ?? kgQuery,
          includeExpired: opts?.includeExpired ?? kgIncludeExpired,
          limit: 60,
        });
        setKg(data);
        setKgError(undefined);
      } catch {
        setKgError(t('kgLoadFailed'));
      }
    },
    [memory, kgQuery, kgIncludeExpired, t]
  );

  const loadLearnings = useCallback(async () => {
    try {
      const data = await memory.listLearnings('all');
      setLearnings(data);
      setLearningsError(undefined);
    } catch {
      setLearningsError(t('learningsLoadFailed'));
    }
  }, [memory, t]);

  const applyStyleProfile = (p: WritingStyleProfile) => {
    setStyleProfile(p);
    setTone(p.tone ?? null);
    setConciseness(p.conciseness ?? null);
    setSignOff(p.signOff ?? '');
    setCustomNotes(p.customNotes ?? '');
  };

  const loadStyle = useCallback(async () => {
    try {
      const data = await memory.getWritingStyle();
      applyStyleProfile(data);
      setStyleError(undefined);
    } catch {
      setStyleError(t('styleLoadFailed'));
    }
  }, [memory, t]);

  const loadActiveTab = useCallback(async () => {
    if (tab === 'facts') await loadFacts();
    else if (tab === 'graph') await loadKg();
    else if (tab === 'learnings') await loadLearnings();
    else await loadStyle();
  }, [tab, loadFacts, loadKg, loadLearnings, loadStyle]);

  useFocusEffect(
    useCallback(() => {
      if (user) void loadActiveTab();
    }, [loadActiveTab, user])
  );

  useEffect(() => {
    if (!user) return;
    if (tab === 'graph' && kg === null) void loadKg();
    else if (tab === 'learnings' && learnings === null) void loadLearnings();
    else if (tab === 'style' && styleProfile === null) void loadStyle();
  }, [tab, user, kg, learnings, styleProfile, loadKg, loadLearnings, loadStyle]);

  const groupedLearnings = useMemo(
    () => groupStudioLearnings(learnings?.items ?? []),
    [learnings]
  );

  if (user === undefined) return <Redirect href="/sign-in" />;

  const onRefresh = async () => {
    setRefreshing(true);
    await loadActiveTab();
    setRefreshing(false);
  };

  // ── Facts handlers ──
  const openEditor = (k = '', v = '') => {
    setEditKey(k);
    setEditValue(v);
    setEditorOpen(true);
  };

  const openHistory = async (k: string) => {
    setHistoryKey(k);
    setHistoryLoading(true);
    setHistoryError(undefined);
    setHistoryVersions([]);
    try {
      const res = await memory.getFactHistory({ key: k, limit: 20 });
      setHistoryVersions(res.versions ?? []);
    } catch {
      setHistoryError(t('historyLoadFailed'));
    } finally {
      setHistoryLoading(false);
    }
  };

  const saveFact = async () => {
    const k = editKey.trim();
    const v = editValue.trim();
    if (!k || !v || saving) return;
    setSaving(true);
    try {
      await memory.putFact(k, v);
      setEditorOpen(false);
      await loadFacts();
    } catch {
      Alert.alert(tc('errorTitle'), t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const deleteFact = async (k: string) => {
    try {
      await memory.deleteFact(k);
      setFacts((prev) => (prev ?? []).filter(([key]) => key !== k));
    } catch {
      Alert.alert(tc('errorTitle'), t('deleteFailed'));
    }
  };

  const handleRebuild = async () => {
    if (rebuilding) return;
    setRebuilding(true);
    try {
      const res = await memory.rebuild();
      Alert.alert(t('title'), res.message || t('rebuildStarted'));
    } catch {
      Alert.alert(tc('errorTitle'), t('rebuildFailed'));
    } finally {
      setRebuilding(false);
    }
  };

  const handleClearAll = () => {
    Alert.alert(t('clearTitle'), t('clearBody'), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: t('clearAll'),
        style: 'destructive',
        onPress: async () => {
          try {
            await memory.clear();
            setFacts([]);
          } catch {
            Alert.alert(tc('errorTitle'), t('clearFailed'));
          }
        },
      },
    ]);
  };

  // ── Knowledge Graph handlers ──
  const handleForgetEdge = async (edgeId: string) => {
    setKgBusyEdgeId(edgeId);
    try {
      await memory.expireKnowledgeGraphEdge(edgeId);
      setKg((prev) =>
        prev
          ? {
              ...prev,
              edges: prev.edges.filter((e) => e.id !== edgeId),
            }
          : prev
      );
    } catch {
      Alert.alert(tc('errorTitle'), t('kgForgetFailed'));
    } finally {
      setKgBusyEdgeId(null);
    }
  };

  const toggleExpiredEdges = () => {
    const next = !kgIncludeExpired;
    setKgIncludeExpired(next);
    void loadKg({ q: kgQuery, includeExpired: next });
  };

  // ── Learnings handlers ──
  const handleLearningStatus = async (item: StudioProceduralLearning, status: 'active' | 'archived') => {
    setLearningBusyId(item.id);
    try {
      const res = await memory.patchLearning(item.id, {
        status,
        scopeType: item.scopeType,
        scopeId: item.scopeId,
      });
      setLearnings((prev) => {
        if (!prev) return prev;
        const nextItems = prev.items.map((x) => (x.id === item.id ? res.learning : x));
        return {
          items: nextItems,
          counts: {
            proposed: nextItems.filter((x) => x.status === 'proposed').length,
            active: nextItems.filter((x) => x.status === 'active').length,
            archived: nextItems.filter((x) => x.status === 'archived').length,
          },
        };
      });
    } catch {
      Alert.alert(tc('errorTitle'), t('learningsActionFailed'));
    } finally {
      setLearningBusyId(null);
    }
  };

  // ── Style handlers ──
  const handleSaveStyle = async () => {
    if (styleSaving) return;
    setStyleSaving(true);
    setStyleSaved(false);
    try {
      const updated = await memory.saveWritingStyle({
        tone,
        conciseness,
        signOff: signOff.trim(),
        customNotes: customNotes.trim(),
      });
      applyStyleProfile(updated);
      setStyleSaved(true);
    } catch {
      Alert.alert(tc('errorTitle'), t('styleSaveFailed'));
    } finally {
      setStyleSaving(false);
    }
  };

  const handlePromoteSignal = async (signalId: string) => {
    setStyleSaving(true);
    try {
      const updated = await memory.saveWritingStyle({ promoteSignalId: signalId });
      applyStyleProfile(updated);
    } catch {
      Alert.alert(tc('errorTitle'), t('styleSaveFailed'));
    } finally {
      setStyleSaving(false);
    }
  };

  const handleDismissSignal = async (signalId: string) => {
    setStyleSaving(true);
    try {
      const updated = await memory.saveWritingStyle({ dismissSignalIds: [signalId] });
      applyStyleProfile(updated);
    } catch {
      Alert.alert(tc('errorTitle'), t('styleSaveFailed'));
    } finally {
      setStyleSaving(false);
    }
  };

  const tabBar = (
    <View style={[styles.tabRow, { borderBottomColor: colors.border, backgroundColor: colors.bg }]}>
      {(
        [
          ['facts', t('tabFacts')],
          ['graph', t('tabGraph')],
          ['learnings', t('tabLearnings')],
          ['style', t('tabStyle')],
        ] as Array<[StudioTab, string]>
      ).map(([id, label]) => {
        const active = tab === id;
        return (
          <Pressable
            key={id}
            onPress={() => setTab(id)}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            style={[
              styles.tabPill,
              active
                ? { backgroundColor: colors.send, borderColor: colors.send }
                : { backgroundColor: colors.surfaceAlt, borderColor: colors.border },
            ]}
          >
            <Text style={[styles.tabPillText, { color: active ? colors.sendInk : colors.text }]}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  const renderLearningCard = (item: StudioProceduralLearning) => {
    const busy = learningBusyId === item.id;
    const scopeLabel = item.scopeName || t('learningsPersonal');
    return (
      <View
        key={item.id}
        style={[styles.blockCard, { backgroundColor: colors.raised, borderColor: colors.border }]}
      >
        <Text style={[styles.metaLabel, { color: colors.textFaint }]}>
          {scopeLabel}
          {item.trigger ? ` · ${item.trigger}` : ''}
        </Text>
        <Text style={[styles.factVal, { color: colors.text }]}>{item.rule}</Text>
        <View style={styles.inlineActions}>
          {item.status === 'proposed' ? (
            <>
              <Pressable
                disabled={busy}
                onPress={() => void handleLearningStatus(item, 'active')}
                style={[styles.smallBtn, { backgroundColor: colors.send }]}
              >
                <Check size={13} color={colors.sendInk} strokeWidth={2.2} />
                <Text style={[styles.smallBtnText, { color: colors.sendInk }]}>{t('learningsApprove')}</Text>
              </Pressable>
              <Pressable
                disabled={busy}
                onPress={() => void handleLearningStatus(item, 'archived')}
                style={[styles.smallBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border, borderWidth: 1 }]}
              >
                <X size={13} color={colors.textMuted} strokeWidth={2} />
                <Text style={[styles.smallBtnText, { color: colors.text }]}>{t('learningsDismiss')}</Text>
              </Pressable>
            </>
          ) : item.status === 'active' ? (
            <Pressable
              disabled={busy}
              onPress={() => void handleLearningStatus(item, 'archived')}
              style={[styles.smallBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border, borderWidth: 1 }]}
            >
              <Text style={[styles.smallBtnText, { color: colors.text }]}>{t('learningsArchive')}</Text>
            </Pressable>
          ) : (
            <Pressable
              disabled={busy}
              onPress={() => void handleLearningStatus(item, 'active')}
              style={[styles.smallBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border, borderWidth: 1 }]}
            >
              <Text style={[styles.smallBtnText, { color: colors.text }]}>{t('learningsRestore')}</Text>
            </Pressable>
          )}
        </View>
      </View>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {tabBar}

      {tab === 'facts' ? (
        <FlatList
          data={facts ?? []}
          keyExtractor={([k]) => k}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
          contentContainerStyle={facts?.length ? styles.list : styles.grow}
          ListHeaderComponent={
            <View style={styles.headerBlock}>
              <Text style={[styles.intro, { color: colors.textMuted }]}>{t('intro')}</Text>
              <View style={styles.headerActions}>
                <Pressable onPress={() => openEditor()} style={[styles.pillBtn, { backgroundColor: colors.send }]}>
                  <Plus size={15} color={colors.sendInk} strokeWidth={2.25} />
                  <Text style={[styles.pillBtnText, { color: colors.sendInk }]}>{t('addFact')}</Text>
                </Pressable>
                <Pressable
                  onPress={() => void handleRebuild()}
                  disabled={rebuilding}
                  style={[styles.pillBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border, borderWidth: 1 }]}
                >
                  <RefreshCw size={14} color={colors.textMuted} strokeWidth={1.75} />
                  <Text style={[styles.pillBtnText, { color: colors.text }]}>{t('rebuild')}</Text>
                </Pressable>
                {(facts?.length ?? 0) > 0 ? (
                  <Pressable onPress={handleClearAll} style={[styles.pillBtn, { backgroundColor: colors.dangerSoft }]}>
                    <Text style={[styles.pillBtnText, { color: colors.danger }]}>{t('clearAll')}</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          }
          ListEmptyComponent={
            factsError && facts === null ? (
              <CenteredState title={tc('errorTitle')} body={factsError} actionLabel={tc('retry')} onAction={() => void loadFacts()} />
            ) : facts === null ? (
              <CenteredState loading />
            ) : (
              <CenteredState title={t('emptyTitle')} body={t('emptyBody')} />
            )
          }
          renderItem={({ item: [k, v] }) => (
            <Pressable
              onPress={() => openEditor(k, v)}
              style={({ pressed }) => [
                styles.card,
                { backgroundColor: colors.raised, borderColor: colors.border, opacity: pressed ? 0.85 : 1 },
              ]}
            >
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[styles.factKey, { color: colors.textFaint }]}>{k}</Text>
                <Text style={[styles.factVal, { color: colors.text }]}>{v}</Text>
              </View>
              <Pressable
                onPress={() => void openHistory(k)}
                hitSlop={8}
                accessibilityLabel={t('history')}
                style={styles.delBtn}
              >
                <History size={16} color={colors.textFaint} strokeWidth={1.75} />
              </Pressable>
              <Pressable onPress={() => void deleteFact(k)} hitSlop={8} style={styles.delBtn}>
                <Trash2 size={16} color={colors.textFaint} strokeWidth={1.75} />
              </Pressable>
            </Pressable>
          )}
        />
      ) : tab === 'graph' ? (
        <FlatList
          data={kg?.edges ?? []}
          keyExtractor={(edge) => edge.id}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
          contentContainerStyle={kg?.edges.length ? styles.list : styles.grow}
          ListHeaderComponent={
            <View style={styles.headerBlock}>
              <Text style={[styles.intro, { color: colors.textMuted }]}>{t('kgIntro')}</Text>
              <View style={[styles.searchBox, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                <Search size={15} color={colors.textFaint} strokeWidth={1.75} />
                <TextInput
                  value={kgQuery}
                  onChangeText={setKgQuery}
                  onSubmitEditing={() => void loadKg({ q: kgQuery, includeExpired: kgIncludeExpired })}
                  returnKeyType="search"
                  placeholder={t('kgSearchPlaceholder')}
                  placeholderTextColor={colors.textFaint}
                  style={[styles.searchInput, { color: colors.text }]}
                />
              </View>
              <View style={styles.headerActions}>
                <Pressable
                  onPress={toggleExpiredEdges}
                  style={[styles.pillBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border, borderWidth: 1 }]}
                >
                  <Text style={[styles.pillBtnText, { color: colors.text }]}>
                    {kgIncludeExpired ? t('kgHideExpired') : t('kgShowExpired')}
                  </Text>
                </Pressable>
              </View>
            </View>
          }
          ListEmptyComponent={
            kgError && kg === null ? (
              <CenteredState title={tc('errorTitle')} body={kgError} actionLabel={tc('retry')} onAction={() => void loadKg()} />
            ) : kg === null ? (
              <CenteredState loading />
            ) : (
              <CenteredState title={t('kgEmptyTitle')} body={t('kgEmptyBody')} />
            )
          }
          renderItem={({ item: edge }) => {
            const since = shortMemoryDate(edge.validFrom);
            const until = shortMemoryDate(edge.validUntil);
            const pct = Math.round((edge.confidence ?? 0) * 100);
            return (
              <View style={[styles.blockCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
                <Text style={[styles.factKey, { color: colors.textFaint }]}>
                  {edge.subjectName} · {edge.predicate}
                </Text>
                <Text style={[styles.factVal, { color: colors.text }]}>{edge.factText || edge.objectName}</Text>
                <View style={styles.edgeFooter}>
                  <Text style={[styles.metaLabel, { color: colors.textMuted }]}>
                    {since ? t('kgSince', { date: since }) : ''}
                    {until ? ` · ${t('kgExpired', { date: until })}` : ''}
                    {pct > 0 ? ` · ${t('kgConfidence', { pct: String(pct) })}` : ''}
                  </Text>
                  {!edge.validUntil ? (
                    <Pressable
                      disabled={kgBusyEdgeId === edge.id}
                      onPress={() => void handleForgetEdge(edge.id)}
                      style={[styles.smallBtn, { backgroundColor: colors.dangerSoft }]}
                    >
                      <Text style={[styles.smallBtnText, { color: colors.danger }]}>{t('kgForget')}</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            );
          }}
        />
      ) : tab === 'learnings' ? (
        <ScrollView
          contentContainerStyle={styles.scrollBody}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
        >
          <Text style={[styles.intro, { color: colors.textMuted }]}>{t('learningsIntro')}</Text>
          {learningsError && learnings === null ? (
            <CenteredState title={tc('errorTitle')} body={learningsError} actionLabel={tc('retry')} onAction={() => void loadLearnings()} />
          ) : learnings === null ? (
            <CenteredState loading />
          ) : learnings.items.length === 0 ? (
            <CenteredState title={t('learningsEmptyTitle')} body={t('learningsEmptyBody')} />
          ) : (
            <>
              {groupedLearnings.proposed.length > 0 ? (
                <View style={styles.sectionBlock}>
                  <Text style={[styles.sectionHeading, { color: colors.text }]}>
                    {t('learningsProposed', { count: String(groupedLearnings.proposed.length) })}
                  </Text>
                  {groupedLearnings.proposed.map(renderLearningCard)}
                </View>
              ) : null}

              {groupedLearnings.active.length > 0 ? (
                <View style={styles.sectionBlock}>
                  <Text style={[styles.sectionHeading, { color: colors.text }]}>
                    {t('learningsActive', { count: String(groupedLearnings.active.length) })}
                  </Text>
                  {groupedLearnings.active.map(renderLearningCard)}
                </View>
              ) : null}

              {groupedLearnings.archived.length > 0 ? (
                <View style={styles.sectionBlock}>
                  <Pressable onPress={() => setShowArchivedLearnings((v) => !v)}>
                    <Text style={[styles.sectionHeading, { color: colors.textMuted }]}>
                      {t('learningsArchived', { count: String(groupedLearnings.archived.length) })}
                    </Text>
                  </Pressable>
                  {showArchivedLearnings ? groupedLearnings.archived.map(renderLearningCard) : null}
                </View>
              ) : null}
            </>
          )}
        </ScrollView>
      ) : (
        <ScrollView
          contentContainerStyle={styles.scrollBody}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
        >
          <Text style={[styles.intro, { color: colors.textMuted }]}>{t('styleIntro')}</Text>
          {styleError && styleProfile === null ? (
            <CenteredState title={tc('errorTitle')} body={styleError} actionLabel={tc('retry')} onAction={() => void loadStyle()} />
          ) : styleProfile === null ? (
            <CenteredState loading />
          ) : (
            <>
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionHeading, { color: colors.text }]}>{t('styleTone')}</Text>
                <View style={styles.headerActions}>
                  {TONE_OPTIONS.map((opt) => {
                    const selected = tone === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        onPress={() => {
                          setTone(selected ? null : opt.id);
                          setStyleSaved(false);
                        }}
                        style={[
                          styles.pillBtn,
                          selected
                            ? { backgroundColor: colors.send }
                            : { backgroundColor: colors.surfaceAlt, borderColor: colors.border, borderWidth: 1 },
                        ]}
                      >
                        <Text style={[styles.pillBtnText, { color: selected ? colors.sendInk : colors.text }]}>
                          {t(opt.key)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionHeading, { color: colors.text }]}>{t('styleLength')}</Text>
                <View style={styles.headerActions}>
                  {LENGTH_OPTIONS.map((opt) => {
                    const selected = conciseness === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        onPress={() => {
                          setConciseness(selected ? null : opt.id);
                          setStyleSaved(false);
                        }}
                        style={[
                          styles.pillBtn,
                          selected
                            ? { backgroundColor: colors.send }
                            : { backgroundColor: colors.surfaceAlt, borderColor: colors.border, borderWidth: 1 },
                        ]}
                      >
                        <Text style={[styles.pillBtnText, { color: selected ? colors.sendInk : colors.text }]}>
                          {t(opt.key)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionHeading, { color: colors.text }]}>{t('styleSignOff')}</Text>
                <TextInput
                  value={signOff}
                  onChangeText={(v) => {
                    setSignOff(v);
                    setStyleSaved(false);
                  }}
                  maxLength={120}
                  placeholder={t('styleSignOffPlaceholder')}
                  placeholderTextColor={colors.textFaint}
                  style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.raised }]}
                />
              </View>

              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionHeading, { color: colors.text }]}>{t('styleNotes')}</Text>
                <TextInput
                  value={customNotes}
                  onChangeText={(v) => {
                    setCustomNotes(v);
                    setStyleSaved(false);
                  }}
                  maxLength={600}
                  multiline
                  placeholder={t('styleNotesPlaceholder')}
                  placeholderTextColor={colors.textFaint}
                  style={[styles.input, styles.textarea, { color: colors.text, borderColor: colors.border, backgroundColor: colors.raised }]}
                />
              </View>

              <Button label={t('styleSave')} onPress={() => void handleSaveStyle()} busy={styleSaving} />
              {styleSaved ? <Text style={[styles.metaLabel, { color: colors.accent }]}>{t('styleSaved')}</Text> : null}

              {(styleProfile.learnedSignals ?? []).length > 0 ? (
                <View style={styles.sectionBlock}>
                  <Text style={[styles.sectionHeading, { color: colors.text }]}>{t('styleLearnedTitle')}</Text>
                  {styleProfile.learnedSignals.map((sig) => (
                    <View
                      key={sig.id}
                      style={[styles.blockCard, { backgroundColor: colors.raised, borderColor: colors.border }]}
                    >
                      <Text style={[styles.factVal, { color: colors.text }]}>{sig.hint}</Text>
                      <View style={styles.inlineActions}>
                        <Pressable
                          disabled={styleSaving}
                          onPress={() => void handlePromoteSignal(sig.id)}
                          style={[styles.smallBtn, { backgroundColor: colors.send }]}
                        >
                          <Text style={[styles.smallBtnText, { color: colors.sendInk }]}>{t('stylePromote')}</Text>
                        </Pressable>
                        <Pressable
                          disabled={styleSaving}
                          onPress={() => void handleDismissSignal(sig.id)}
                          style={[styles.smallBtn, { backgroundColor: colors.surfaceAlt, borderColor: colors.border, borderWidth: 1 }]}
                        >
                          <Text style={[styles.smallBtnText, { color: colors.text }]}>{t('styleDismiss')}</Text>
                        </Pressable>
                      </View>
                    </View>
                  ))}
                </View>
              ) : null}
            </>
          )}
        </ScrollView>
      )}

      {/* Fact Add / Edit Modal */}
      <Modal visible={editorOpen} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setEditorOpen(false)}>
        <KeyboardAvoidingView style={[styles.dialogBackdrop, { backgroundColor: colors.backdrop }]} behavior="padding">
          <View style={[styles.dialogCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            <Text style={[styles.dialogTitle, { color: colors.text }]}>{t('addFact')}</Text>
            <TextInput
              value={editKey}
              onChangeText={setEditKey}
              placeholder={t('keyPlaceholder')}
              placeholderTextColor={colors.textFaint}
              style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
            />
            <TextInput
              value={editValue}
              onChangeText={setEditValue}
              placeholder={t('valuePlaceholder')}
              placeholderTextColor={colors.textFaint}
              multiline
              style={[styles.input, styles.textarea, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
            />
            <View style={styles.dialogActions}>
              <Button label={tc('cancel')} variant="secondary" onPress={() => setEditorOpen(false)} />
              <Button label={tc('save')} onPress={() => void saveFact()} busy={saving} disabled={!editKey.trim() || !editValue.trim()} />
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Bi-temporal Fact History Modal */}
      <Modal visible={historyKey !== null} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setHistoryKey(null)}>
        <View style={[styles.dialogBackdrop, { backgroundColor: colors.backdrop }]}>
          <View style={[styles.dialogCard, { backgroundColor: colors.raised, borderColor: colors.border, maxHeight: '75%' }]}>
            <Text style={[styles.dialogTitle, { color: colors.text }]} numberOfLines={2}>
              {historyKey ? t('historyTitle', { key: historyKey }) : t('history')}
            </Text>
            {historyLoading ? (
              <CenteredState loading />
            ) : historyError ? (
              <Text style={[styles.intro, { color: colors.danger }]}>{historyError}</Text>
            ) : historyVersions.length === 0 ? (
              <Text style={[styles.intro, { color: colors.textMuted }]}>{t('historyEmpty')}</Text>
            ) : (
              <ScrollView style={{ maxHeight: 320 }} contentContainerStyle={{ gap: 10 }}>
                {historyVersions.map((ver) => {
                  const since = shortMemoryDate(ver.validFrom);
                  const ended = shortMemoryDate(ver.validTo);
                  return (
                    <View
                      key={ver.id}
                      style={[styles.historyRow, { borderLeftColor: ver.validTo ? colors.border : colors.accent }]}
                    >
                      <Text style={[styles.factVal, { color: colors.text }]}>{ver.value}</Text>
                      <Text style={[styles.metaLabel, { color: colors.textMuted }]}>
                        {!ver.validTo
                          ? t('historyCurrent')
                          : ver.endedReason === 'consolidated'
                            ? t('historyConsolidated', { date: ended })
                            : t('historyReplaced', { date: ended })}
                        {since ? ` · ${t('historySince', { date: since })}` : ''}
                      </Text>
                    </View>
                  );
                })}
              </ScrollView>
            )}
            <View style={styles.dialogActions}>
              <Button label={tc('close')} variant="secondary" onPress={() => setHistoryKey(null)} />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flexGrow: 1 },
  list: { padding: 14, gap: 10, paddingBottom: 32 },
  scrollBody: { padding: 14, gap: 14, paddingBottom: 40 },
  tabRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  tabPill: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 6,
  },
  tabPillText: { fontSize: 13, fontWeight: '600' },
  headerBlock: { paddingBottom: 6, gap: 10 },
  intro: { fontSize: 14, lineHeight: 20 },
  headerActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  pillBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 999, paddingHorizontal: 13, paddingVertical: 8 },
  pillBtnText: { fontSize: 13.5, fontWeight: '600' },
  card: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, borderWidth: 1, borderRadius: 14, padding: 14 },
  blockCard: { borderWidth: 1, borderRadius: 14, padding: 14, gap: 6 },
  factKey: { fontSize: 12, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.3 },
  factVal: { fontSize: 14.5, lineHeight: 20 },
  metaLabel: { fontSize: 12.5, lineHeight: 17 },
  delBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  searchInput: { flex: 1, fontSize: 14.5, padding: 0 },
  edgeFooter: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 },
  sectionBlock: { gap: 8 },
  sectionHeading: { fontSize: 13.5, fontWeight: '600' },
  inlineActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  smallBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, borderRadius: 999, paddingHorizontal: 11, paddingVertical: 6 },
  smallBtnText: { fontSize: 12.5, fontWeight: '600' },
  historyRow: { borderLeftWidth: 2, paddingLeft: 10, gap: 2 },
  dialogBackdrop: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20 },
  dialogCard: { width: '100%', maxWidth: 380, borderRadius: 16, borderWidth: 1, padding: 18, gap: 12 },
  dialogTitle: { fontSize: 17, fontWeight: '600' },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  textarea: { minHeight: 88, textAlignVertical: 'top' },
  dialogActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
});
