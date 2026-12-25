'use client';

/**
 * SessionSettingsSection — the workspace panel's "Settings" tab.
 * Everything the floating ⋯ menu offered for a mounted session lives here as a
 * scrollable settings pane inside the right panel, backed by a single shared
 * GET /chats/:id?messageLimit=1(&include=settingsPolicy) read.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Check, GitBranch, Github, Ghost, Loader2, Lock, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import {
  digbyApi,
  type ChatSettingLockedReason,
  type EffectiveChatSettingsPolicy,
} from '@/lib/api/digby';
import { ghostRowReducer, GHOST_ROW_INITIAL } from '@/lib/ghost-composer';
import type { PermissionMode } from '@/lib/api/coding';
import { displayModelId } from '@/lib/model-alias';
import { useMinimalView } from '@/lib/view-mode';
import { Switch } from '@/components/ui/switch';
import type { CodingChrome } from './FloatingChrome';
import { SessionWorkspaceTargetGroup } from './WorkspaceTargetPicker';
import ChatCapabilitiesSection from './ChatCapabilitiesSection';

const AGENT_MODE_LABEL: Record<PermissionMode, string> = { auto: 'Auto', plan: 'Plan', ask: 'Ask' };
const AGENT_MODE_HINT: Record<PermissionMode, string> = {
  auto: 'Fully autonomous — workspace edits, commands, and platform actions. Deletes still ask.',
  plan: 'Proposes a plan and waits for your go-ahead before acting.',
  ask: 'Asks before every consequential action.',
};

export interface SessionSettingsProps {
  isLoggedIn: boolean;
  isKid?: boolean;
  /** The PLAIN flavor (workspace chats carry Agent mode): a kid sees the "Kids mode" note here. */
  showPatience?: boolean;
  /** The ONE power gesture on a satellite-less plain chat (User Space P3 §6.3). */
  onAttachWorkspace?: () => void;
  /** Per-chat Autonomy grant editor. */
  onOpenAutonomy?: () => void;
  /** Workspace chrome pushed up by the mounted session (null = no satellite). */
  coding?: CodingChrome | null;
  /** Standing-instructions editor: the chat whose per-chat systemPrompt this pane edits (owner-only; omit to hide). */
  instructionsChatId?: string | null;
  /** Ghost mode: the owner's own PLAIN chat the switch edits. Omit for coding sessions, supervisors and kids. */
  ghostChatId?: string | null;
  /** The host's view of that chat's posture (the sidebar row). */
  ghostMode?: boolean;
  /** Fired after a successful ghost-mode save so the host can patch its sidebar row. */
  onGhostChanged?: (chatId: string, ghostMode: boolean, saved?: unknown) => void;
  /** ENG-11: the coding session whose run target / network this pane edits (owner-only; omit to hide). */
  workspaceSessionId?: string | null;
  /** Chat capabilities: Template / Let others reach / Watch my inbox & calendar / Share with my team / Background. */
  capabilitiesChatId?: string | null;
  /** Phase 4: request server-computed EffectiveChatSettingsPolicy on the shared GET /chats/:id fetch. */
  includeSettingsPolicy?: boolean;
}

function lockedReasonText(setting: 'workspaceAttach' | 'ghostMode', reason: ChatSettingLockedReason | null): string | null {
  if (!reason) return null;
  if (setting === 'workspaceAttach') {
    switch (reason) {
      case 'ghost_mode_enabled':
        return 'Turn off Ghost mode first — workspace sessions do not run on the private Ghost endpoint.';
      case 'public_link_active':
        return 'Revoke this chat’s public share link first — workspace sessions cannot be shared publicly.';
      case 'channel_or_team_active':
        return 'Unavailable while this chat is linked to channels, inbox watch, or team publishing — start a separate workspace chat instead.';
      case 'supervisor_chat':
        return 'Supervisor chats orchestrate work and cannot attach a workspace.';
      case 'archived':
        return 'Restore this chat from the archive to attach a workspace.';
      default:
        return 'Unavailable for this chat.';
    }
  }
  switch (reason) {
    case 'workspace_attached':
      return 'Workspace-backed chats use the workspace model and cannot run in Ghost mode.';
    case 'public_link_active':
      return 'Revoke this chat’s public share link before turning on Ghost mode.';
    case 'channel_or_team_active':
      return 'Turn off channels, inbox watch, and team publishing before turning on Ghost mode.';
    case 'supervisor_chat':
      return 'Supervisor chats cannot run in Ghost mode.';
    case 'archived':
      return 'Restore this chat from the archive to change Ghost mode.';
    default:
      return 'Unavailable for this chat.';
  }
}

const INSTRUCTIONS_MAX = 20000;
const GHOST_HINT = 'Runs on the private endpoint and stays out of memory and learning.';

interface SharedChatDetails {
  targetChatId: string | null;
  status: 'idle' | 'loading' | 'loaded' | 'error';
  data: any;
  generation: number;
  retry: () => void;
}

const ChatDetailsContext = createContext<SharedChatDetails | null>(null);

function useChatDetails(chatId: string): Omit<SharedChatDetails, 'targetChatId'> {
  const shared = useContext(ChatDetailsContext);
  const useShared = !!shared && shared.targetChatId === chatId;
  const [local, setLocal] = useState<{ chatId: string | null; status: 'idle' | 'loading' | 'loaded' | 'error'; data: any; generation: number }>({
    chatId: null, status: 'idle', data: null, generation: 0,
  });
  const [tick, setTick] = useState(0);
  const localRetry = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (useShared) return;
    let alive = true;
    setLocal((prev) => ({ chatId, status: 'loading', data: null, generation: prev.generation }));
    digbyApi.getChat(chatId, { messageLimit: 1 })
      .then((full: any) => {
        if (alive) setLocal((prev) => ({ chatId, status: 'loaded', data: full, generation: prev.generation + 1 }));
      })
      .catch(() => {
        if (alive) setLocal((prev) => ({ chatId, status: 'error', data: null, generation: prev.generation }));
      });
    return () => { alive = false; };
  }, [useShared, chatId, tick]);

  if (useShared) return shared;
  const status = local.chatId === chatId ? local.status : 'loading';
  const data = local.chatId === chatId ? local.data : null;
  return { status, data, generation: local.generation, retry: localRetry };
}

function GhostModeRow({
  chatId,
  hint,
  lockedReason,
  onChanged,
  onRefreshPolicy,
}: {
  chatId: string;
  hint?: boolean;
  lockedReason?: ChatSettingLockedReason | null;
  onChanged?: (ghostMode: boolean, saved?: unknown) => void;
  onRefreshPolicy?: () => void;
}) {
  const [row, dispatch] = useReducer(ghostRowReducer, GHOST_ROW_INITIAL);
  const { value } = row;
  const [saving, setSaving] = useState(false);
  const chatIdRef = useRef(chatId);
  const details = useChatDetails(chatId);

  useEffect(() => {
    chatIdRef.current = chatId;
    dispatch({ type: 'open' });
  }, [chatId]);

  useEffect(() => {
    if (details.status !== 'loaded') return;
    const full = details.data;
    dispatch({ type: 'loaded', ghostMode: !!full?.ghostMode, supervisor: !!(full?.isSupervisor || full?.isProjectSupervisor) });
  }, [chatId, details.status, details.data, details.generation]);

  useEffect(() => {
    dispatch({ type: 'hint', hint });
  }, [chatId, hint]);

  const loadError = details.status === 'error' && value === null;
  const lockedMessage = lockedReasonText('ghostMode', lockedReason ?? null);
  const hardLockedBothDirections =
    lockedReason === 'owner_required'
    || lockedReason === 'kid_account'
    || lockedReason === 'archived'
    || lockedReason === 'supervisor_chat';
  const blockedToggle = hardLockedBothDirections || (lockedReason != null && value !== true);

  const toggle = async (next: boolean) => {
    if (saving || value === null || hardLockedBothDirections || (next && lockedReason != null)) return;
    const savingFor = chatId;
    setSaving(true);
    try {
      const saved: unknown = await digbyApi.updateChat(savingFor, { ghostMode: next });
      if (chatIdRef.current === savingFor) dispatch({ type: 'saved', ghostMode: next });
      onChanged?.(next, saved);
      onRefreshPolicy?.();
      toast.success(next ? 'Ghost mode on for this chat' : 'Ghost mode off');
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.message || 'Could not change ghost mode');
    } finally {
      setSaving(false);
    }
  };
  if (row.supervisor) return null;
  return (
    <Group title="Ghost mode" hint={GHOST_HINT}>
      <div className="flex items-center justify-between gap-2 px-2 py-1">
        <span className="text-xs text-muted-foreground inline-flex items-start gap-1.5" data-testid="ghost-mode-row-status">
          <Ghost className="size-3.5 shrink-0 mt-px text-muted-foreground" />
          {loadError ? (
            <span className="text-destructive" role="alert">
              Couldn&apos;t load ghost mode.{' '}
              <button type="button" onClick={details.retry} className="underline underline-offset-2 hover:text-foreground" data-testid="ghost-mode-retry">
                Retry
              </button>
            </span>
          ) : (
            <span>
              {value === null ? 'Loading…' : value ? 'On — this chat runs on the admin’s private endpoint and stays out of memory and learning.' : 'Off'}
            </span>
          )}
        </span>
        <Switch
          aria-label="Ghost mode"
          checked={value === true}
          disabled={saving || value === null || blockedToggle}
          onCheckedChange={(v) => void toggle(v)}
          data-testid="ghost-mode-switch"
        />
      </div>
      {lockedMessage && (
        <p className="px-2 pt-0.5 text-[11px] leading-snug text-muted-foreground" data-testid="ghost-mode-locked-reason">
          {lockedMessage}
        </p>
      )}
    </Group>
  );
}

function StandingInstructions({ chatId }: { chatId: string }) {
  const details = useChatDetails(chatId);
  const [value, setValue] = useState('');
  const [saved, setSaved] = useState('');
  const [saving, setSaving] = useState(false);
  const syncedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    syncedKeyRef.current = null;
    setValue('');
    setSaved('');
  }, [chatId]);

  useEffect(() => {
    if (details.status !== 'loaded') return;
    const key = `${chatId}:${details.generation}`;
    if (syncedKeyRef.current === key) return;
    syncedKeyRef.current = key;
    const v = typeof details.data?.systemPrompt === 'string' ? details.data.systemPrompt : '';
    setValue(v);
    setSaved(v);
  }, [chatId, details.status, details.data, details.generation]);

  const loading = details.status === 'loading' || details.status === 'idle';
  const loadError = details.status === 'error';
  const dirty = !loadError && value.trim() !== saved.trim();
  const save = async () => {
    if (loadError || loading) return;
    setSaving(true);
    try {
      await digbyApi.updateChat(chatId, { systemPrompt: value.trim() ? value.trim() : null });
      setSaved(value.trim());
      toast.success(value.trim() ? 'Standing instructions saved' : 'Standing instructions cleared');
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err?.message || 'Could not save the instructions');
    } finally { setSaving(false); }
  };
  return (
    <Group
      title="Standing instructions"
      hint="Applied to every future turn of this chat, after the folder instructions. Digby can set these too when you ask — what you see here is what it wrote."
    >
      {loadError && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-[11px] text-destructive" role="alert" data-testid="standing-instructions-error">
          <span>Couldn&apos;t load standing instructions.</span>
          <button type="button" onClick={details.retry} className="underline underline-offset-2 hover:text-foreground shrink-0" data-testid="standing-instructions-retry">
            Retry
          </button>
        </div>
      )}
      <textarea
        id={`standing-instructions-${chatId}`}
        value={value}
        onChange={(e) => setValue(e.target.value.slice(0, INSTRUCTIONS_MAX))}
        disabled={loading || loadError || saving}
        placeholder={loading ? 'Loading…' : loadError ? 'Unavailable until loaded' : 'e.g. Always answer in French. Keep replies under 200 words.'}
        rows={4}
        className="w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 text-xs leading-snug text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-muted-foreground/80">{value.length.toLocaleString()} / {INSTRUCTIONS_MAX.toLocaleString()}</span>
        <button
          type="button"
          onClick={save}
          disabled={!dirty || loading || loadError || saving}
          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
        >
          {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
          {saved.trim() && !value.trim() ? 'Clear' : 'Save'}
        </button>
      </div>
    </Group>
  );
}

function Group({ title, children, hint }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="px-3 py-3 border-b border-border last:border-b-0">
      <h3 className="text-[12px] font-medium text-ink-3 mb-2">{title}</h3>
      <div className="space-y-1">{children}</div>
      {hint && <p className="mt-2 text-[11px] leading-snug text-muted-foreground/80">{hint}</p>}
    </section>
  );
}

function ActionRow({ icon, label, onClick, disabled }: { icon: React.ReactNode; label: string; onClick?: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
    >
      <span className="text-muted-foreground shrink-0 [&_svg]:size-4">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

function ChoiceRow({ label, hint, selected, onSelect }: { label: string; hint?: string; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        'w-full flex items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
        selected ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
      )}
    >
      <span className={cn('mt-0.5 size-3.5 shrink-0 rounded-full border flex items-center justify-center', selected ? 'border-ink bg-ink text-background' : 'border-border')}>
        {selected && <Check className="size-2.5" />}
      </span>
      <span className="min-w-0">
        <span className="block truncate">{label}</span>
        {hint && <span className="block text-[11px] text-muted-foreground/80 leading-snug">{hint}</span>}
      </span>
    </button>
  );
}

export default function SessionSettingsSection(props: SessionSettingsProps) {
  const minimal = useMinimalView();
  const {
    isLoggedIn, isKid, showPatience, onAttachWorkspace, onOpenAutonomy, coding, instructionsChatId, ghostChatId, ghostMode, onGhostChanged,
    workspaceSessionId, capabilitiesChatId, includeSettingsPolicy,
  } = props;
  const showAutonomy = isLoggedIn && !isKid && !!onOpenAutonomy;

  const sharedChatId = isLoggedIn && !isKid
    ? (instructionsChatId || ghostChatId || capabilitiesChatId || null)
    : null;
  const [chatState, setChatState] = useState<{ chatId: string | null; status: 'idle' | 'loading' | 'loaded' | 'error'; data: any; generation: number }>({
    chatId: null, status: 'idle', data: null, generation: 0,
  });
  const [reloadTick, setReloadTick] = useState(0);
  const retryChat = useCallback(() => setReloadTick((n) => n + 1), []);

  useEffect(() => {
    if (!sharedChatId) {
      setChatState({ chatId: null, status: 'idle', data: null, generation: 0 });
      return;
    }
    let alive = true;
    setChatState((prev) => ({ chatId: sharedChatId, status: 'loading', data: null, generation: prev.generation }));
    const fetchOpts = includeSettingsPolicy
      ? { messageLimit: 1, include: 'settingsPolicy' as const }
      : { messageLimit: 1 };
    digbyApi.getChat(sharedChatId, fetchOpts)
      .then((full: any) => {
        if (alive) setChatState((prev) => ({ chatId: sharedChatId, status: 'loaded', data: full, generation: prev.generation + 1 }));
      })
      .catch(() => {
        if (alive) setChatState((prev) => ({ chatId: sharedChatId, status: 'error', data: null, generation: prev.generation }));
      });
    return () => { alive = false; };
  }, [sharedChatId, includeSettingsPolicy, reloadTick]);

  const sharedContext = useMemo<SharedChatDetails>(() => ({
    targetChatId: sharedChatId,
    status: !sharedChatId ? 'idle' : chatState.chatId === sharedChatId ? chatState.status : 'loading',
    data: chatState.chatId === sharedChatId ? chatState.data : null,
    generation: chatState.generation,
    retry: retryChat,
  }), [sharedChatId, chatState, retryChat]);

  const policy: EffectiveChatSettingsPolicy | undefined = sharedContext.data?.settingsPolicy;
  const attachLockedReason: ChatSettingLockedReason | null =
    (policy?.workspaceAttach && !policy.workspaceAttach.editable ? policy.workspaceAttach.lockedReason : null)
    ?? (ghostMode === true ? 'ghost_mode_enabled' : null);
  const attachLockedMessage = lockedReasonText('workspaceAttach', attachLockedReason);
  const ghostLockedReason: ChatSettingLockedReason | null =
    policy?.ghostMode && !policy.ghostMode.editable ? policy.ghostMode.lockedReason : null;
  const workspacePrivacyLocked = !!coding && (
    policy?.ghostMode.lockedReason === 'workspace_attached'
    || policy?.publicShare.lockedReason === 'workspace_attached'
    || policy?.reachAndTeam.lockedReason === 'workspace_attached'
  );
  const hideCapabilitiesForWorkspace = policy?.reachAndTeam.lockedReason === 'workspace_attached';

  return (
    <ChatDetailsContext.Provider value={sharedContext}>
      <div className="h-full min-h-0 overflow-y-auto bg-background" data-slot="session-settings">
        {(onAttachWorkspace || showAutonomy) && (
          <Group title="Chat">
            {onAttachWorkspace && (
              <>
                <ActionRow
                  icon={<GitBranch />}
                  label="Attach a workspace"
                  onClick={onAttachWorkspace}
                  disabled={attachLockedReason !== null}
                />
                {attachLockedMessage && (
                  <p className="px-2 pt-0.5 text-[11px] leading-snug text-muted-foreground" data-testid="workspace-attach-locked-reason">
                    {attachLockedMessage}
                  </p>
                )}
              </>
            )}
            {showAutonomy && <ActionRow icon={<ShieldCheck />} label="Autonomy…" onClick={onOpenAutonomy!} />}
          </Group>
        )}

        {isLoggedIn && !isKid && instructionsChatId && <StandingInstructions chatId={instructionsChatId} />}

        {isLoggedIn && !isKid && capabilitiesChatId && !hideCapabilitiesForWorkspace && (
          <ChatCapabilitiesSection chatId={capabilitiesChatId} />
        )}

        {isLoggedIn && !isKid && ghostChatId && (
          <GhostModeRow
            chatId={ghostChatId}
            hint={ghostMode}
            lockedReason={ghostLockedReason}
            onChanged={(v, saved) => onGhostChanged?.(ghostChatId, v, saved)}
            onRefreshPolicy={includeSettingsPolicy ? retryChat : undefined}
          />
        )}

        {showPatience && isKid && (
          <Group title="Patience">
            <p className="px-2 text-xs text-muted-foreground">🧒 Kids mode</p>
          </Group>
        )}

        {coding && (
          <>
            <Group title="Workspace">
              <div className="px-2 pb-1">
                <span className="flex items-center gap-1.5 min-w-0">
                  <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="font-mono text-xs truncate">{coding.branch}</span>
                </span>
                <span className="block text-[11px] text-muted-foreground truncate mt-0.5">
                  {!minimal && displayModelId(coding.model)}
                  {coding.status === 'provisioning' && (minimal ? 'Setting up…' : ' · provisioning…')}
                  {coding.status === 'error' && ` · error: ${coding.errorMessage || 'provisioning failed'}`}
                </span>
              </div>
              <ActionRow
                icon={coding.publishing === 'push' ? <Loader2 className="animate-spin" /> : <GitBranch />}
                label="Push branch"
                disabled={coding.publishing !== null}
                onClick={() => coding.actions.push()}
              />
              <ActionRow
                icon={coding.publishing === 'pr' ? <Loader2 className="animate-spin" /> : <Github />}
                label="Open pull request"
                disabled={coding.publishing !== null}
                onClick={() => coding.actions.openPr()}
              />
            </Group>
            {isLoggedIn && !isKid && workspaceSessionId && <SessionWorkspaceTargetGroup sessionId={workspaceSessionId} />}
            <Group
              title="Agent mode"
              hint="Auto grants this chat’s Autonomy automatically while selected; leaving Auto revokes it. Plain chats use the Autonomy grant above instead."
            >
              <div role="radiogroup" aria-label="Agent mode">
                {(['auto', 'plan', 'ask'] as PermissionMode[]).map((m) => (
                  <ChoiceRow
                    key={m}
                    label={AGENT_MODE_LABEL[m]}
                    hint={AGENT_MODE_HINT[m]}
                    selected={coding.permissionMode === m}
                    onSelect={() => coding.actions.setPermissionMode(m)}
                  />
                ))}
              </div>
            </Group>
            {workspacePrivacyLocked && (
              <Group title="Privacy & sharing">
                <div className="flex items-start gap-2 px-2 py-1 text-xs text-muted-foreground" data-testid="settings-privacy-locked">
                  <Lock className="size-3.5 shrink-0 mt-0.5 text-muted-foreground" />
                  <span>
                    Ghost mode, public share links, and channel or team publishing are unavailable on workspace-backed chats.
                  </span>
                </div>
              </Group>
            )}
          </>
        )}
      </div>
    </ChatDetailsContext.Provider>
  );
}
