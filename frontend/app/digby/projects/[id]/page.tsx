'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { absoluteDate } from '@/lib/relative-time';
import { useParams, useRouter } from 'next/navigation';
import NextLink from 'next/link';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Separator } from '@/components/ui/separator';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { toast } from 'sonner';
import {
  MessageSquare,
  Plus,
  FileText,
  Loader2,
  Trash2,
  Globe,
  UserPlus,
  X,
  Save,
  Upload,
  Link,
  GitBranch,
  FolderGit2,
  RefreshCw,
  Archive,
  ArchiveRestore,
  LogOut,
  ChevronDown,
  Github,
  Check,
} from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { authApi } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { digbyApi, projectsApi, filesApi, type ProjectDetail, type ProjectSessionRow } from '@/lib/api/digby';
import { receiptAgeLabel, splitSessionTitle } from '@/lib/session-title';
import { codingApi, type GithubAccountSummary, type GithubRepo } from '@/lib/api/coding';
import { GitHubRepoSourcePicker, formatAccountDisplay } from '../../components/GitHubRepoSourcePicker';
import { fleetApi, type FleetDigest } from '@/lib/api/fleet';
import { cn } from '@/lib/utils';
import { usePolling } from '@/lib/use-polling';
import { DocStatusBadge } from '../../components/badges';
import { ProjectPulse } from '../../components/ProjectPulse';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { PageBackButton } from '@/components/ui/page-back-button';
import { ScrollableTabBar } from '@/components/ui/scrollable-tab-bar';
import { useMinimalView } from '@/lib/view-mode';

type Tab = 'chats' | 'files' | 'workspace' | 'members' | 'settings';
const VALID_TABS: readonly Tab[] = ['chats', 'files', 'workspace', 'members', 'settings'];
function initialProjectTab(): Tab {
  if (typeof window === 'undefined') return 'chats';
  const raw = new URLSearchParams(window.location.search).get('tab')?.toLowerCase();
  if (raw === 'knowledge') return 'files';
  return (VALID_TABS as readonly string[]).includes(raw ?? '') ? (raw as Tab) : 'chats';
}
type ChatStatusFilter = 'all' | 'running' | 'scheduled' | 'idle';
type UnifiedProjectChatRow = ProjectSessionRow & {
  ownedByCaller?: boolean;
  isSynthesized?: boolean;
  mode?: string | null;
};

function MimeIcon({ mimeType }: { mimeType: string }) {
  if (mimeType === 'url') return <Globe className="size-4 text-ink-2" />;
  return <FileText className="size-4 text-brand-accent" />;
}

// ── Main page ─────────────────────────────────────────────────────────────────

export default function ProjectPage() {
  // Minimal view (2026-10-16): no receipt ages, spend or charter jargon for a user.
  const minimal = useMinimalView();
  const params = useParams();
  const router = useRouter();
  const projectId = params.id as string;

  const [user, setUser] = useState<any>(null);
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<Tab>(initialProjectTab);
  // One-Digby workspace tab state (Phase 2: includes immutable GitHub account binding)
  const [ws, setWs] = useState<{
    provider: string | null;
    repoUrl: string | null;
    defaultBranch: string;
    provisioned: boolean;
    knowledgeBranch: string | null;
    githubLabel?: string | null;
    githubUserId?: string | null;
    githubCredentialId?: string | null;
    githubRepoId?: string | null;
    githubAccount?: { id: string; label: string; username: string | null; githubUserId: string | null; tokenKind: string | null } | null;
    githubAccountDisconnected?: boolean;
  } | null | undefined>(undefined);
  const [wsLoadError, setWsLoadError] = useState(false);
  const [wsBusy, setWsBusy] = useState(false);
  const [wsRepoUrl, setWsRepoUrl] = useState('');
  const [githubRepos, setGithubRepos] = useState<GithubRepo[] | null>(null);
  const [githubAccounts, setGithubAccounts] = useState<GithubAccountSummary[]>([]);
  const [githubConnected, setGithubConnected] = useState(false);
  const [githubReposLoading, setGithubReposLoading] = useState(false);
  // Project Pulse (owner 2026-09-04): this project's hourly digest, picked
  // client-side out of GET /fleet/digests. undefined = loading or a failed
  // fetch (render NOTHING — incl. child accounts, which the fleet routes 403);
  // null = fetched but no digest row yet (honest "no pulse yet" state).
  const [pulse, setPulse] = useState<FleetDigest | null | undefined>(undefined);
  // Unified Chats + Sessions state: loaded eagerly on mount once user is ready;
  // archived rows only on request.
  const [sessions, setSessions] = useState<ProjectSessionRow[] | null>(null);
  const [sessionsPartial, setSessionsPartial] = useState(false);
  const [sessionsArchived, setSessionsArchived] = useState(false);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ChatStatusFilter>('all');
  const [archivingChatId, setArchivingChatId] = useState<string | null>(null);
  const [chatActionError, setChatActionError] = useState<string | null>(null);

  // Unified Session: "New Chat" in ANY folder (repo-backed or plain) opens the
  // unified project-scoped composer on the home page — never eagerly mints a
  // bare worktree branch before the user sends a message.
  const startNewChat = () => {
    router.push(`/?projectId=${projectId}`);
  };

  // ── Files state ───────────────────────────────────────────────────────────
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string>('');
  const [isDragging, setIsDragging] = useState(false);
  const [showUrlDialog, setShowUrlDialog] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [urlName, setUrlName] = useState('');
  const [addingUrl, setAddingUrl] = useState(false);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);

  // ── Members state ─────────────────────────────────────────────────────────
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'viewer' | 'editor'>('viewer');
  const [inviting, setInviting] = useState(false);
  const [leavingProject, setLeavingProject] = useState(false);
  const [leavingProjectBusy, setLeavingProjectBusy] = useState(false);
  const [hidingForMeBusy, setHidingForMeBusy] = useState(false);

  // ── Settings state ────────────────────────────────────────────────────────
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editSystemPrompt, setEditSystemPrompt] = useState('');
  const [editCrossProjectMemory, setEditCrossProjectMemory] = useState(true); // default-on (owner 2026-09-08); load overwrites
  const [editSupervised, setEditSupervised] = useState(true); // default-on (ticket 3217e287); load overwrites
  // Project supervisor (2026-09-14): immediate toggle, NOT part of the Save
  // form — it scaffolds/pauses a live agent, so it applies on flip. Defaults
  // false — checked only on explicit true.
  const [supervisorEnabled, setSupervisorEnabled] = useState(false);
  const [supervisorChatId, setSupervisorChatId] = useState<string | null>(null);
  const [autonomyBusy, setAutonomyBusy] = useState(false);
  // Auto-archive idle chats (ticket bb86cee8): immediate select, NOT part of
  // the Save form — like the project supervisor it applies on change. null =
  // off; otherwise the hourly backend job archives chats idle longer than
  // this. Defaults null — read back from the fetched project.
  const [autoArchiveDays, setAutoArchiveDays] = useState<number | null>(null);
  // Budget & merge policy (T4c, 2026-09-24): tool-settable before, now visible + editable here.
  const [spendCapInput, setSpendCapInput] = useState<string>('');
  const [spendCapSaved, setSpendCapSaved] = useState<number | null>(null);
  const [selfMerge, setSelfMerge] = useState<'on' | 'off' | 'default'>('default');
  const [autoIngestGmail, setAutoIngestGmail] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showDeleteProject, setShowDeleteProject] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);
  const [archivingProject, setArchivingProject] = useState(false);

  // ── Auth guard ────────────────────────────────────────────────────────────
  useEffect(() => {
    authApi.getCurrentUser()
      .then(setUser)
      .catch((err) => {
        // 05303f58: bounce only on a definitive 401 (refresh already failed) —
        // a network blip/5xx keeps the token and the loading state stays.
        if (isDefinitiveAuthFailure(err)) router.push('/login');
        else console.warn('getCurrentUser failed (non-auth) — staying put', err);
      });
  }, []);

  // ── Load project ──────────────────────────────────────────────────────────
  const loadProject = useCallback(async (opts?: { preserveSettings?: boolean }) => {
    try {
      const data = await projectsApi.get(projectId);
      setProject(data);
      if (!opts?.preserveSettings) {
        setEditName(data.name);
        setEditDescription(data.description ?? '');
        setEditSystemPrompt(data.systemPrompt ?? '');
        // Default-on (owner 2026-09-08): unset reads as enabled; only an explicit false isolates.
        setEditCrossProjectMemory(data.crossProjectMemory !== false);
        // Default-on (ticket 3217e287): unset reads as supervised; only an explicit false opts out.
        setEditSupervised(data.supervised !== false);
        // Defaults false: checked only when the backend explicitly says true.
        setSupervisorEnabled(data.projectSupervisorEnabled === true);
        setSupervisorChatId(data.projectSupervisorChatId ?? null);
        // Gmail auto-ingest (99145890): default-off, explicit true only.
        setAutoIngestGmail(data.autoIngestGmailAttachments === true);
        // null/absent = off; any stored integer selects that window.
        setAutoArchiveDays(data.autoArchiveIdleDays ?? null);
        setSpendCapSaved(data.spendCapUsdPerDay ?? null);
        setSpendCapInput(data.spendCapUsdPerDay != null ? String(data.spendCapUsdPerDay) : '');
        setSelfMerge(data.selfMerge === 'on' || data.selfMerge === 'off' ? data.selfMerge : 'default');
      }
      return data;
    } catch (err: any) {
      toast.error('Failed to load folder');
      router.push('/');
      return null;
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (user) loadProject();
  }, [user, loadProject]);

  // Project Pulse fetch — once per signed-in visit (the digest itself only
  // changes hourly; the management dashboard is the live-polling surface).
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    fleetApi.getDigests()
      .then((r) => { if (!cancelled) setPulse(r.digests.find((d) => d.projectId === projectId) ?? null); })
      .catch(() => { /* keep undefined — never render a wrong or empty-looking pulse over an outage */ });
    return () => { cancelled = true; };
  }, [user, projectId]);

  // Poll for processing documents — usePolling (P5): abortable ticks so a
  // slow response can never overwrite a fresher project detail; `enabled`
  // stops the poll the moment no document is processing (setProject flips it).
  const hasProcessingDocs = !!project?.documents.some(d => d.status === 'processing');
  usePolling(
    (signal) => projectsApi.get(projectId, { signal }),
    {
      intervalMs: 3000,
      enabled: hasProcessingDocs,
      pauseWhenHidden: false, // legacy behavior: ingestion progress keeps updating in a background tab
      onData: setProject,
    },
  );

  // ── Handlers ──────────────────────────────────────────────────────────────

  // ── Upload multiple files (from input or drag & drop) ────────────────────
  const uploadFiles = useCallback(async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setUploadingDoc(true);
    let successCount = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      setUploadProgress(files.length > 1 ? `Uploading ${i + 1}/${files.length}: ${file.name}` : file.name);
      try {
        // Read into safe buffer before any async gaps (avoids Chrome File permission revocation)
        const buffer = await file.arrayBuffer();
        const safeFile = new File([buffer], file.name, { type: file.type });
        await filesApi.uploadToProject(projectId, safeFile);
        successCount++;
      } catch (err: any) {
        toast.error(`Failed: "${file.name}" — ${err?.response?.data?.error || 'upload error'}`);
      }
    }

    setUploadProgress('');
    setUploadingDoc(false);

    if (successCount > 0) {
      await loadProject();
      toast.success(
        files.length === 1
          ? `"${files[0].name}" is being processed…`
          : `${successCount} of ${files.length} files are being processed…`
      );
    }
  }, [projectId, loadProject]);

  const handleFileInputChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    const input = e.target;
    if (!files || files.length === 0) return;
    // Snapshot files before clearing input (Chrome revokes access after clear)
    const snapshots = await Promise.all(
      Array.from(files).map(async (f) => {
        const buf = await f.arrayBuffer();
        return new File([buf], f.name, { type: f.type });
      })
    );
    input.value = ''; // safe to clear now
    await uploadFiles(snapshots);
  }, [uploadFiles]);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    await uploadFiles(files);
  }, [uploadFiles]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleAddUrl = useCallback(async () => {
    if (!urlInput.trim()) return;
    setAddingUrl(true);
    try {
      await filesApi.addUrlToProject(projectId, urlInput.trim(), urlName.trim() || undefined);
      await loadProject();
      setShowUrlDialog(false);
      setUrlInput('');
      setUrlName('');
      toast.success('URL is being analyzed by Digby…');
    } catch {
      toast.error('Failed to add URL');
    } finally {
      setAddingUrl(false);
    }
  }, [projectId, urlInput, urlName, loadProject]);

  const handleDeleteDoc = useCallback(async (docId: string) => {
    setDeletingDocId(null);
    try {
      await filesApi.deleteDocument(docId);
      setProject(prev => prev ? { ...prev, documents: prev.documents.filter(d => d.id !== docId) } : prev);
      toast.success('Document deleted');
    } catch {
      toast.error('Failed to delete document');
    }
  }, []);

  const handleInviteMember = useCallback(async () => {
    if (!inviteEmail.trim()) return;
    setInviting(true);
    try {
      // Normalize email to lowercase — backend also does this, but normalize early
      // to avoid case-sensitivity issues with PostgreSQL unique constraints
      const newMember = await projectsApi.addMember(projectId, { email: inviteEmail.trim().toLowerCase(), role: inviteRole });
      setProject(prev => prev ? { ...prev, members: [...prev.members, newMember] } : prev);
      setInviteEmail('');
      toast.success(`Invited ${inviteEmail}`);
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to invite member');
    } finally {
      setInviting(false);
    }
  }, [projectId, inviteEmail, inviteRole]);

  const handleRemoveMember = useCallback(async (memberId: string) => {
    try {
      await projectsApi.removeMember(projectId, memberId);
      setProject(prev => prev ? { ...prev, members: prev.members.filter(m => m.userId !== memberId) } : prev);
      toast.success('Member removed');
    } catch {
      toast.error('Failed to remove member');
    }
  }, [projectId]);

  const handleLeaveProject = useCallback(async () => {
    if (!user?.id) return;
    setLeavingProjectBusy(true);
    try {
      await projectsApi.removeMember(projectId, user.id);
      toast.success('You left the project');
      router.push('/');
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Could not leave the project');
      setLeavingProjectBusy(false);
      setLeavingProject(false);
    }
  }, [projectId, user?.id, router]);

  const handleToggleHiddenForMe = useCallback(async () => {
    const hidden = project?.memberHidden === true;
    setHidingForMeBusy(true);
    try {
      if (hidden) {
        await projectsApi.restore(projectId);
      } else {
        await projectsApi.archive(projectId);
      }
      setProject(prev => prev ? { ...prev, memberHidden: !hidden } : prev);
      toast.success(hidden ? 'Shown in your sidebar again' : 'Hidden from your sidebar — restore it from Archived');
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Could not update your sidebar');
    } finally {
      setHidingForMeBusy(false);
    }
  }, [project?.memberHidden, projectId]);

  const isAdmin = user?.role === 'ADMIN' || (user?.email ?? '').toLowerCase() === 'example-user@example.com';

  const handleSaveSettings = useCallback(async () => {
    setSaving(true);
    try {
      await projectsApi.update(projectId, {
        name: editName.trim() || project!.name,
        description: editDescription.trim() || undefined,
        systemPrompt: editSystemPrompt.trim() || undefined,
        crossProjectMemory: editCrossProjectMemory,
        ...(isAdmin ? { supervised: editSupervised } : {}),
        autoIngestGmailAttachments: autoIngestGmail,
      });
      await loadProject();
      toast.success('Folder updated');
    } catch {
      toast.error('Failed to update folder');
    } finally {
      setSaving(false);
    }
  }, [projectId, editName, editDescription, editSystemPrompt, editCrossProjectMemory, isAdmin, editSupervised, autoIngestGmail, project, loadProject]);

  /**
   * Project supervisor toggle (2026-09-14) — immediate (applies on flip, not via
   * Save Changes): ON scaffolds a dedicated supervisor agent for this folder
   * (within a minute, fire-and-forget ensure); OFF pauses it (hooks+schedules
   * disabled, history never deleted). Optimistic; revert + toast on failure.
   */
  /**
   * 4-state Autonomy selector for admins (represents every valid `(supervised, projectSupervisorEnabled)`
   * pair cleanly — NEVER silently flipping `supervised: false → true` when viewing or saving
   * a standalone dedicated Project Supervisor; framework projects stay permanently fleet-supervised).
   * Non-admin users do not have a Fleet Supervisor (ticket ddbf9bb7), so they see the 2 modes
   * that apply to them: Manual vs. Project supervisor (`dedicated_standalone`).
   */
  type AutonomyMode = 'manual' | 'fleet' | 'dedicated_standalone' | 'dedicated_with_fleet';
  const currentAutonomyMode: AutonomyMode = isAdmin
    ? (supervisorEnabled
      ? (editSupervised ? 'dedicated_with_fleet' : 'dedicated_standalone')
      : (editSupervised ? 'fleet' : 'manual'))
    : (supervisorEnabled ? 'dedicated_standalone' : 'manual');

  const applyAutonomyMode = useCallback(async (mode: AutonomyMode) => {
    if (!isAdmin && (mode === 'fleet' || mode === 'dedicated_with_fleet')) return;
    if (project?.isFrameworkProject && (mode === 'manual' || mode === 'dedicated_standalone')) return;
    const prevSupervised = editSupervised;
    const prevSupervisorEnabled = supervisorEnabled;
    const nextSupervised = project?.isFrameworkProject
      ? true
      : (mode === 'fleet' || mode === 'dedicated_with_fleet');
    const nextSupervisorEnabled = mode === 'dedicated_standalone' || mode === 'dedicated_with_fleet';
    setAutonomyBusy(true);
    if (isAdmin) setEditSupervised(nextSupervised);
    setSupervisorEnabled(nextSupervisorEnabled);
    try {
      await projectsApi.update(projectId, {
        ...(isAdmin && !project?.isFrameworkProject ? { supervised: nextSupervised } : {}),
        projectSupervisorEnabled: nextSupervisorEnabled,
      });
      toast.success(
        !isAdmin
          ? (nextSupervisorEnabled
            ? 'Project supervisor enabled for this folder.'
            : 'Folder set to Manual mode (no background supervisor).')
          : mode === 'dedicated_standalone'
            ? 'Standalone Project Supervisor enabled (opted out of Fleet supervision).'
            : mode === 'dedicated_with_fleet'
              ? 'Dedicated Project Supervisor + Fleet oversight enabled.'
              : mode === 'fleet'
                ? 'Folder set to Fleet-watched supervision.'
                : 'Folder set to Manual mode (no background supervision).',
      );
    } catch {
      if (isAdmin) setEditSupervised(prevSupervised);
      setSupervisorEnabled(prevSupervisorEnabled);
      toast.error('Could not update folder autonomy mode.');
    } finally {
      setAutonomyBusy(false);
    }
  }, [isAdmin, projectId, project?.isFrameworkProject, editSupervised, supervisorEnabled]);

  const toggleProjectSupervisor = useCallback(async (enabled: boolean) => {
    setSupervisorEnabled(enabled);
    try {
      await projectsApi.update(projectId, { projectSupervisorEnabled: enabled });
      toast.success(enabled
        ? 'Project supervisor enabled — ready within a minute.'
        : 'Project supervisor paused (history preserved).');
    } catch {
      setSupervisorEnabled(!enabled);
      toast.error('Could not update the project supervisor.');
    }
  }, [projectId]);

  /**
   * Auto-archive idle chats (ticket bb86cee8) — immediate select (applies on
   * change, not via Save Changes), same pattern as the supervisor toggle: the
   * hourly idle-chat archiver archives this folder's chats whose last
   * activity is older than the picked window; Off (null) disables it.
   * Optimistic; revert + toast on failure.
   */
  const updateAutoArchiveDays = useCallback(async (days: number | null) => {
    const previous = autoArchiveDays;
    setAutoArchiveDays(days);
    try {
      await projectsApi.update(projectId, { autoArchiveIdleDays: days });
      toast.success(days === null
        ? 'Auto-archive off — idle chats stay put.'
        : `Auto-archive on — chats idle over ${days} days move to Archived (checked hourly).`);
    } catch {
      setAutoArchiveDays(previous);
      toast.error('Could not update auto-archive.');
    }
  }, [projectId, autoArchiveDays]);

  /** Budget & merge policy (T4c): the spend cap saves on blur/Enter, the merge policy on change. */
  const saveSpendCap = useCallback(async () => {
    const raw = spendCapInput.trim();
    const next = raw === '' ? null : Number(raw);
    if (next !== null && (!Number.isFinite(next) || next <= 0 || next > 1_000_000)) {
      toast.error('Spend cap must be a positive number of USD per day (or empty for no cap).');
      setSpendCapInput(spendCapSaved != null ? String(spendCapSaved) : '');
      return;
    }
    if (next === spendCapSaved) return;
    try {
      await projectsApi.update(projectId, { spendCapUsdPerDay: next });
      setSpendCapSaved(next);
      toast.success(next === null ? 'Spend cap removed.' : `Spend cap set to $${next}/day.`);
    } catch {
      setSpendCapInput(spendCapSaved != null ? String(spendCapSaved) : '');
      toast.error('Could not update the spend cap.');
    }
  }, [projectId, spendCapInput, spendCapSaved]);
  const updateSelfMerge = useCallback(async (value: 'on' | 'off' | 'default') => {
    const previous = selfMerge;
    setSelfMerge(value);
    try {
      await projectsApi.update(projectId, { selfMerge: value === 'default' ? null : value });
      toast.success(value === 'default' ? 'Self-merge follows the platform default.' : value === 'on' ? 'Machine runs may merge their own PRs when the gates pass.' : 'Machine runs never merge — a human merges.');
    } catch {
      setSelfMerge(previous);
      toast.error('Could not update the merge policy.');
    }
  }, [projectId, selfMerge]);

  const handleDeleteProject = useCallback(async () => {
    setDeletingProject(true);
    try {
      await projectsApi.delete(projectId);
      router.push('/');
      toast.success('Folder deleted');
    } catch {
      toast.error('Failed to delete folder');
      setDeletingProject(false);
    }
  }, [projectId, router]);

  // Archive — the reversible de-clutter path above the Danger Zone: the folder
  // (and its chats/subfolders, implicitly) leaves the sidebar; restore from the
  // sidebar's Archived section brings everything back. No confirmation dialog —
  // archive is lossless; 409s (running sessions / enabled schedules) surface
  // with the backend's honest reason.
  const handleArchiveProject = useCallback(async () => {
    setArchivingProject(true);
    try {
      await projectsApi.archive(projectId);
      router.push('/');
      toast.success('Folder archived — restore it from the sidebar’s Archived section');
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(msg || 'Failed to archive folder');
      setArchivingProject(false);
    }
  }, [projectId, router]);

  // Restore — shown in place of Archive when the folder was opened by direct
  // link while archived (direct loads keep working; archive is not tombstoning).
  const handleRestoreProject = useCallback(async () => {
    setArchivingProject(true);
    try {
      await projectsApi.restore(projectId);
      toast.success('Folder restored');
      await loadProject();
    } catch {
      toast.error('Failed to restore folder');
    } finally {
      setArchivingProject(false);
    }
  }, [projectId, loadProject]);

  useEffect(() => {
    if (activeTab !== 'workspace' || ws !== undefined) return;
    // A failed fetch must NOT render as "No workspace yet" — track it separately.
    projectsApi.getWorkspace(projectId)
      .then((w) => { setWs(w); setWsLoadError(false); })
      .catch(() => { setWs(null); setWsLoadError(true); });
  }, [activeTab, ws, projectId]);

  useEffect(() => {
    if (activeTab !== 'workspace' || githubRepos !== null || githubReposLoading) return;
    setGithubReposLoading(true);
    codingApi.listGithubRepos()
      .then((r) => { setGithubConnected(r.connected); setGithubRepos(r.repos); setGithubAccounts(r.accounts ?? []); })
      .catch(() => { setGithubConnected(false); setGithubRepos([]); setGithubAccounts([]); })
      .finally(() => setGithubReposLoading(false));
  }, [activeTab, githubRepos, githubReposLoading]);

  // Unified Chats + Sessions view: load eagerly when Chats tab is active once user is ready,
  // and whenever the archived toggle flips.
  const loadSessions = useCallback((archived: boolean) => {
    setSessionsLoading(true);
    projectsApi.sessions(projectId, { archived })
      .then((r) => { setSessions(r.sessions); setSessionsPartial(r.partial); })
      .catch(() => { setSessions((prev) => prev ?? []); setSessionsPartial(true); })
      .finally(() => setSessionsLoading(false));
  }, [projectId]);
  useEffect(() => {
    if (!user || activeTab !== 'chats' || sessions !== null) return;
    loadSessions(sessionsArchived);
  }, [user, activeTab, sessions, sessionsArchived, loadSessions]);

  const handleToggleChatArchive = useCallback(async (row: UnifiedProjectChatRow) => {
    setArchivingChatId(row.chatId);
    setChatActionError(null);
    const isArchived = row.status === 'archived';
    try {
      if (isArchived) {
        await digbyApi.restoreChat(row.chatId);
        toast.success('Chat restored');
        // Optimistically flip the row in sessions before revalidation so UI never flashes stale state.
        setSessions((prev) =>
          prev
            ? prev.map((s) => (s.chatId === row.chatId ? { ...s, status: 'idle', archivedAt: null } : s))
            : prev,
        );
      } else {
        await digbyApi.archiveChat(row.chatId);
        toast.success('Chat archived');
        // Optimistically reconcile BOTH project.chats and sessions atomically so a
        // just-archived chat can never flash back as a synthesized row while refreshing.
        const nowIso = new Date().toISOString();
        setProject((prev) =>
          prev ? { ...prev, chats: prev.chats.filter((c) => c.id !== row.chatId) } : prev,
        );
        setSessions((prev) =>
          prev
            ? (sessionsArchived
                ? prev.map((s) => (s.chatId === row.chatId ? { ...s, status: 'archived', archivedAt: nowIso } : s))
                : prev.filter((s) => s.chatId !== row.chatId))
            : prev,
        );
      }
      const [, sessionsRes] = await Promise.all([
        loadProject({ preserveSettings: true }),
        projectsApi.sessions(projectId, { archived: sessionsArchived })
          .catch(() => null),
      ]);
      if (sessionsRes) {
        setSessions(sessionsRes.sessions);
        setSessionsPartial(sessionsRes.partial);
      } else {
        setSessionsPartial(true);
      }
    } catch (err: any) {
      const msg = err?.response?.data?.error || (isArchived ? 'Could not restore chat' : 'Could not archive chat');
      setChatActionError(msg);
      toast.error(msg);
    } finally {
      setArchivingChatId(null);
    }
  }, [loadProject, projectId, sessionsArchived]);

  // Merge GET /projects/:id/sessions rows with project.chats into ONE unified list:
  // - All non-archived rows from sessions (running → scheduled → idle, newest first)
  // - Any project.chats row missing from sessions (e.g. shared-folder chats owned by
  //   other members, or initial paint before sessions finishes loading)
  // - Archived rows appended at the end when Show archived is enabled
  const { unifiedRows, statusCounts, hasActiveStatuses } = useMemo(() => {
    const statusOrder: Record<ProjectSessionRow['status'], number> = {
      running: 0,
      scheduled: 1,
      idle: 2,
      archived: 3,
    };
    const sessionList = sessions ?? [];
    const projectChatsById = new Map((project?.chats ?? []).map((c) => [c.id, c]));
    const sessionOwnerIsCaller = Boolean(
      project?.role === 'owner' || (user?.id && project?.userId && project.userId === user.id),
    );
    const byId = new Map<string, UnifiedProjectChatRow>();
    const active: UnifiedProjectChatRow[] = [];
    const archived: UnifiedProjectChatRow[] = [];

    for (const s of sessionList) {
      const matchingChat = projectChatsById.get(s.chatId);
      const row: UnifiedProjectChatRow = {
        ...s,
        ownedByCaller: matchingChat?.userId
          ? Boolean(user?.id && matchingChat.userId === user.id)
          : sessionOwnerIsCaller,
        isSynthesized: false,
        mode: matchingChat?.mode ?? null,
      };
      byId.set(s.chatId, row);
      if (row.status === 'archived') {
        archived.push(row);
      } else {
        active.push(row);
      }
    }

    for (const chat of project?.chats ?? []) {
      if (byId.has(chat.id)) continue;
      const halves = splitSessionTitle(chat.title);
      active.push({
        chatId: chat.id,
        title: chat.title,
        goalHalf: halves.goal,
        stepHalf: halves.step,
        pinned: false,
        status: 'idle',
        lastReceiptAgeSec: null,
        spendTodayUsd: null,
        goalId: null,
        goalTitle: null,
        todoCounts: { open: 0 },
        runs14d: 0,
        enabledSchedules: 0,
        isSupervisor: Boolean((chat as any).isSupervisor),
        hasWorkspaceState: Boolean((chat as any).hasWorkspaceState || (chat as any).codingState),
        worktreeBranch: null,
        updatedAt: chat.updatedAt,
        archivedAt: null,
        ownedByCaller: Boolean(user?.id && chat.userId && chat.userId === user.id),
        isSynthesized: true,
        mode: (chat as any).mode ?? null,
      });
    }

    active.sort(
      (a, b) =>
        statusOrder[a.status] - statusOrder[b.status]
        || (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0),
    );
    archived.sort((a, b) => {
      const aTs = a.archivedAt ?? a.updatedAt;
      const bTs = b.archivedAt ?? b.updatedAt;
      return bTs > aTs ? 1 : bTs < aTs ? -1 : 0;
    });

    const counts = {
      all: active.length + (sessionsArchived ? archived.length : 0),
      running: active.filter((s) => s.status === 'running').length,
      scheduled: active.filter((s) => s.status === 'scheduled').length,
      idle: active.filter((s) => s.status === 'idle').length,
    };

    return {
      unifiedRows: sessionsArchived ? [...active, ...archived] : active,
      statusCounts: counts,
      hasActiveStatuses: counts.running > 0 || counts.scheduled > 0,
    };
  }, [sessions, project?.chats, project?.role, project?.userId, user?.id, sessionsArchived]);

  // Owner 2026-10-27 (stale-list sweep, finding C): this page loads ONCE and
  // its only poll is doc-processing-gated — a project renamed/archived/
  // deleted in another tab (or by the hourly auto-archiver) kept rendering the
  // old state until a manual reload. Reconcile on focus (BOTH focus and
  // visibilitychange — the app's convention, CodeSessionView resyncActive):
  // pull the detail so the header/tabs/counts repaint, and, when the Chats
  // tab is open, its unified lane roster. The EDITOR fields (editName/…, seeded only
  // by loadProject) are deliberately NOT re-seeded here (review round 1,
  // finding 5): a focus mid-edit must never clobber unsaved text — only the
  // read-only surfaces (header/counts/roster) reconcile. A generation counter
  // guards every async answer (finding 6): a stale roster/detail response can
  // never overwrite a newer one (same discipline as usePolling's abortable
  // ticks). Fail-open; a 404 (project gone) routes home quietly — loadProject's
  // own catch already toasts for the initial load.
  useEffect(() => {
    let gen = 0;
    const onFocus = () => {
      const myGen = ++gen;
      void projectsApi.get(projectId)
        .then((data) => { if (myGen === gen) setProject(data); })
        .catch((err: any) => {
          if (err?.response?.status === 404) router.push('/');
        });
      // Chats tab open → refresh the unified roster in place so lanes
      // deleted/archived elsewhere reconcile immediately.
      if (activeTab === 'chats') {
        setSessionsLoading(true);
        projectsApi.sessions(projectId, { archived: sessionsArchived })
          .then((r) => { if (myGen === gen) { setSessions(r.sessions); setSessionsPartial(r.partial); } })
          .catch(() => { /* keep the current roster — focus reconcile is fail-open */ })
          .finally(() => { if (myGen === gen) setSessionsLoading(false); });
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [projectId, activeTab, sessionsArchived, router]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-screen">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!project) return null;

  const isOwner = project.role === 'owner';
  const canEdit = project.role === 'owner' || project.role === 'admin' || project.role === 'editor';

  const projectTabs = [
    { id: 'chats' as const, label: `Chats (${project.chats.length})` },
    { id: 'files' as const, label: `Files (${project.documents.length})` },
    { id: 'workspace' as const, label: 'Workspace' },
    { id: 'members' as const, label: `Members (${project.members.length})` },
    ...(isOwner ? [{ id: 'settings' as const, label: 'Settings' }] : []),
  ];

  const showStatusFilters = hasActiveStatuses || !minimal;
  const effectiveStatusFilter: ChatStatusFilter = showStatusFilters ? statusFilter : 'all';
  const filteredRows = effectiveStatusFilter === 'all'
    ? unifiedRows
    : unifiedRows.filter((s) => s.status === effectiveStatusFilter);
  const primaryRepoLabel = project.repoUrl
    ? project.repoUrl.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '')
    : null;

  return (
    // h-dvh + internal scroll: globals.css disables body scroll app-wide, so a
    // min-h-screen root has no scroll container and everything below the fold
    // is unreachable (same bug class as app/login/page.tsx). The root IS the
    // scroll container so the sticky header sticks inside it; dialogs portal out.
    <div className="h-dvh overflow-y-auto bg-background">
      {/* Header */}
      <header className="border-b bg-card/80 sticky top-0 z-10" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <div className="max-w-4xl mx-auto px-4 py-3 flex items-center gap-3">
          <PageBackButton onClick={() => router.push('/')} label="Back to chats" />
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <div className="min-w-0">
              <h1 className="font-bold text-base truncate">{project.name}</h1>
              {project.description && (
                <p className="text-xs text-muted-foreground truncate">{project.description}</p>
              )}
            </div>
          </div>
          <Button
            size="sm"
            className="bg-send text-send-ink hover:opacity-90 border-0 gap-2 min-h-10"
            onClick={startNewChat}
          >
            <Plus className="size-3.5" />
            <span className="hidden sm:inline">New Chat</span>
          </Button>
        </div>
        <div className="max-w-4xl mx-auto px-4 border-t">
          <ScrollableTabBar
            ariaLabel="Project sections"
            value={activeTab}
            onChange={setActiveTab}
            tabs={projectTabs}
          />
        </div>
      </header>

      <main id="main" tabIndex={-1} className="max-w-4xl mx-auto px-4 py-6 outline-none">

        {/* ── PROJECT PULSE (owner 2026-09-04) — the hourly plain-English
            summary + goal-progress/ETA chips for THIS project, same shared
            block the management dashboard and the session Fleet tab render.
            Hidden entirely while loading / after a failed fetch. ── */}
        {pulse !== undefined && (
          <div className="mb-5 rounded-xl border bg-card/50 p-4">
            <ProjectPulse digest={pulse} title="Project pulse" />
          </div>
        )}

        {/* ── UNIFIED CHATS & SESSIONS TAB ── */}
        {activeTab === 'chats' && (
          <div className="space-y-4" data-sessions-view>
            {/* Compact toolbar: status filters, linked-repo shortcut, archived toggle, refresh */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                {showStatusFilters && (
                  <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter chats by status">
                    {([
                      { id: 'all' as const, label: 'All', count: statusCounts.all },
                      { id: 'running' as const, label: 'Running', count: statusCounts.running },
                      { id: 'scheduled' as const, label: 'Scheduled', count: statusCounts.scheduled },
                      { id: 'idle' as const, label: 'Idle', count: statusCounts.idle },
                    ]).map((opt) => {
                      const active = effectiveStatusFilter === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setStatusFilter(opt.id)}
                          className={cn(
                            'rounded-full px-2.5 py-1 text-xs transition-colors border',
                            active
                              ? 'bg-active text-ink border-border font-medium'
                              : 'bg-transparent text-muted-foreground border-transparent hover:bg-muted/50 hover:text-foreground',
                          )}
                        >
                          {opt.label}
                          {opt.id !== 'all' && opt.count > 0 && (
                            <span className="ml-1 tabular-nums text-[10px] opacity-80">{opt.count}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                {primaryRepoLabel && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('workspace')}
                    className="inline-flex items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-muted transition-colors max-w-[240px]"
                    title="Open Workspace tab"
                  >
                    <FolderGit2 className="size-3 text-brand-accent flex-shrink-0" />
                    <span className="font-mono truncate">{primaryRepoLabel}</span>
                  </button>
                )}

                {sessionsPartial && (
                  <span className="text-xs text-muted-foreground">Some session columns did not load.</span>
                )}
              </div>

              <div className="flex items-center gap-2 ml-auto">
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
                  <Switch
                    checked={sessionsArchived}
                    onCheckedChange={(v) => { setSessionsArchived(v); loadSessions(v); }}
                    aria-label="Show archived sessions"
                  />
                  Show archived
                </label>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => { void loadProject({ preserveSettings: true }); loadSessions(sessionsArchived); }}
                  disabled={sessionsLoading}
                  aria-label="Refresh sessions"
                >
                  <RefreshCw className={`size-4 ${sessionsLoading ? 'animate-spin' : ''}`} />
                </Button>
              </div>
            </div>

            {chatActionError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <span>{chatActionError}</span>
                <button
                  type="button"
                  onClick={() => setChatActionError(null)}
                  className="p-0.5 rounded hover:bg-destructive/10 flex-shrink-0"
                  aria-label="Dismiss error"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            )}

            {sessionsLoading && unifiedRows.length === 0 && project.chats.length === 0 ? (
              <div className="flex justify-center py-10">
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
              </div>
            ) : unifiedRows.length === 0 ? (
              <Empty className="py-16 border-none">
                <EmptyHeader>
                  <EmptyMedia>
                    <MessageSquare className="size-12 text-muted-foreground/40" />
                  </EmptyMedia>
                  <EmptyTitle>No chats yet</EmptyTitle>
                  <EmptyDescription>Start a conversation in this folder</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    className="bg-send text-send-ink hover:opacity-90 border-0"
                    onClick={startNewChat}
                  >
                    <Plus className="size-4 mr-2" />
                    New Chat
                  </Button>
                </EmptyContent>
              </Empty>
            ) : filteredRows.length === 0 ? (
              <Empty className="py-12 border-none">
                <EmptyHeader>
                  <EmptyMedia>
                    <MessageSquare className="size-10 text-muted-foreground/40" />
                  </EmptyMedia>
                  <EmptyTitle className="text-base">No matching chats</EmptyTitle>
                  <EmptyDescription>No conversations match the selected status filter.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button variant="outline" size="sm" onClick={() => setStatusFilter('all')}>
                    Show all
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <div className="space-y-2.5">
                {filteredRows.map((s) => {
                  const isSynthesizedMemberRow = Boolean(s.isSynthesized && !s.ownedByCaller);
                  const showStatusBadge = !isSynthesizedMemberRow && (s.status !== 'idle' || !minimal);
                  const canToggleArchive = Boolean(s.ownedByCaller) && s.status !== 'running';
                  const isBusy = archivingChatId === s.chatId;
                  const isArchived = s.status === 'archived';
                  return (
                    <div
                      key={s.chatId}
                      className="flex items-center gap-3 rounded-xl border p-3 hover:bg-muted/30 cursor-pointer transition-colors group"
                      onClick={() => router.push(`/?chatId=${s.chatId}`)}
                      data-session-row={s.status}
                      data-member-row={isSynthesizedMemberRow ? 'true' : undefined}
                    >
                      <MessageSquare className="size-4 text-muted-foreground flex-shrink-0" />
                      {showStatusBadge && (
                        <Badge
                          variant={s.status === 'running' ? 'default' : 'outline'}
                          className={`text-[10px] capitalize flex-shrink-0 ${s.status === 'running' ? '' : s.status === 'scheduled' ? 'text-brand-accent' : 'text-muted-foreground'}`}
                        >
                          {s.status}
                        </Badge>
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="text-sm truncate">
                          <span className="font-medium">{s.goalHalf}</span>
                          {s.stepHalf && <span className="text-muted-foreground"> · {s.stepHalf}</span>}
                          {s.pinned && <span className="ml-1 text-[10px] text-muted-foreground" title="Title pinned by a rename">pinned</span>}
                        </p>
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground mt-0.5">
                          <span>{absoluteDate(s.updatedAt)}</span>
                          {s.hasWorkspaceState && s.worktreeBranch && (
                            <span
                              className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground max-w-[180px]"
                              title={s.worktreeBranch}
                            >
                              <GitBranch className="size-2.5 flex-shrink-0" />
                              <span className="truncate">{s.worktreeBranch}</span>
                            </span>
                          )}
                          <span className="truncate">
                            {s.isSupervisor ? '· supervisor' : s.goalTitle ? `· goal: ${s.goalTitle}` : ''}
                            {s.todoCounts.open > 0 ? ` · ${s.todoCounts.open} open todo${s.todoCounts.open === 1 ? '' : 's'}` : ''}
                            {s.enabledSchedules > 0 ? ` · ${s.enabledSchedules} schedule${s.enabledSchedules === 1 ? '' : 's'}` : ''}
                            {!minimal && !isSynthesizedMemberRow && ` · last receipt ${receiptAgeLabel(s.lastReceiptAgeSec)}`}
                            {!minimal && s.spendTodayUsd != null ? ` · $${s.spendTodayUsd.toFixed(2)} today` : ''}
                          </span>
                        </div>
                      </div>
                      {canToggleArchive && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleToggleChatArchive(s);
                          }}
                          className="p-1.5 rounded-md opacity-60 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 hover:bg-muted text-muted-foreground hover:text-foreground transition-all flex-shrink-0 disabled:opacity-40"
                          aria-label={isArchived ? `Restore ${s.goalHalf}` : `Archive ${s.goalHalf}`}
                          title={isArchived ? 'Restore chat' : 'Archive chat'}
                        >
                          {isBusy ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : isArchived ? (
                            <ArchiveRestore className="size-3.5" />
                          ) : (
                            <Archive className="size-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ── FILES TAB ── */}
        {activeTab === 'files' && (
          <div className="space-y-4">
            {/* System prompt preview */}
            {project.systemPrompt && (
              <div className="rounded-xl border bg-brand-faint p-4">
                <p className="text-[12px] font-medium text-brand-text mb-1.5">Custom Instructions</p>
                <p className="text-sm text-muted-foreground whitespace-pre-wrap">{project.systemPrompt}</p>
              </div>
            )}

            {/* Upload toolbar */}
            {canEdit && (
              <div className="flex gap-2 flex-wrap items-center">
                <Label className="cursor-pointer">
                  <div className={cn(
                    'flex items-center gap-2 px-3 py-2 rounded-lg border transition-colors text-sm font-medium',
                    uploadingDoc ? 'opacity-60 cursor-not-allowed' : 'hover:bg-muted/60 cursor-pointer'
                  )}>
                    {uploadingDoc
                      ? <Loader2 className="size-4 animate-spin" />
                      : <Upload className="size-4" />
                    }
                    {uploadingDoc && uploadProgress
                      ? <span className="max-w-[200px] truncate text-xs text-muted-foreground">{uploadProgress}</span>
                      : 'Upload Files'
                    }
                  </div>
                  <input
                    type="file"
                    multiple
                    className="hidden"
                    accept=".pdf,.docx,.txt,.md,.jpg,.jpeg,.png,.webp,.gif,image/*,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown"
                    onChange={handleFileInputChange}
                    disabled={uploadingDoc}
                  />
                </Label>
                <Button variant="outline" size="sm" onClick={() => setShowUrlDialog(true)} disabled={uploadingDoc}>
                  <Link className="size-4 mr-2" />
                  Add URL
                </Button>
                <span className="text-xs text-muted-foreground hidden md:inline">or drag & drop files below</span>
              </div>
            )}

            {/* Drag & drop zone + file list */}
            <div
              onDrop={canEdit ? handleDrop : undefined}
              onDragOver={canEdit ? handleDragOver : undefined}
              onDragLeave={canEdit ? handleDragLeave : undefined}
              className={cn(
                'rounded-xl border-2 transition-colors min-h-[120px]',
                isDragging
                  ? 'border-brand-ring bg-brand-faint'
                  : 'border-dashed border-border'
              )}
            >
              {project.documents.length === 0 && !isDragging ? (
                <Empty className="py-12 border-none">
                  <EmptyHeader>
                    <EmptyMedia>
                      <FileText className="size-10 text-muted-foreground/40" />
                    </EmptyMedia>
                    <EmptyTitle className="text-base">No files yet</EmptyTitle>
                    <EmptyDescription>
                      Upload PDFs, Word docs, images, or add URLs to build your knowledge base.
                      {canEdit && <span className="block mt-1 text-xs">You can also drag & drop multiple files here.</span>}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : isDragging ? (
                <div className="flex flex-col items-center justify-center py-12 text-center">
                  <Upload className="size-10 mx-auto text-brand-accent mb-3 animate-bounce" />
                  <p className="text-sm font-medium text-brand-text">Drop files to upload</p>
                </div>
              ) : (
                <div className="p-2 space-y-1.5">
                  {project.documents.map(doc => (
                    <div key={doc.id} className="flex items-center gap-3 rounded-lg border bg-card/60 px-3 py-2 group hover:bg-muted/20 transition-colors">
                      <MimeIcon mimeType={doc.mimeType} />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium truncate">{doc.name}</p>
                        <div className="flex items-center gap-2 mt-0.5">
                          <DocStatusBadge status={doc.status} />
                          {doc.status === 'ready' && (
                            <span className="text-[10px] text-muted-foreground">{doc.chunkCount} chunks · {(doc.charCount / 1000).toFixed(1)}k chars</span>
                          )}
                          {doc.errorMsg && (
                            <span className="text-[10px] text-destructive truncate">{doc.errorMsg}</span>
                          )}
                        </div>
                      </div>
                      {canEdit && (
                        <button
                          onClick={() => setDeletingDocId(doc.id)}
                          className="p-1.5 rounded-md opacity-60 md:opacity-0 md:group-hover:opacity-100 hover:bg-muted text-muted-foreground hover:text-destructive transition-all"
                          title="Delete file"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── WORKSPACE TAB (One-Digby Phase 1) ── */}
        {activeTab === 'workspace' && (
          <div className="space-y-4 max-w-xl">
            {ws === undefined ? (
              <div className="py-12 text-center"><Loader2 className="size-5 animate-spin inline text-muted-foreground" /></div>
            ) : wsLoadError ? (
              <LoadErrorState
                message="Couldn't load the workspace status."
                onRetry={() => { setWsLoadError(false); setWs(undefined); }}
              />
            ) : !ws?.provider ? (
              isOwner ? (
                <details className="group rounded-xl border bg-card/40">
                  <summary className="flex items-center justify-between gap-2 px-4 py-3 text-sm font-medium cursor-pointer select-none list-none">
                    <span className="flex items-center gap-2">
                      <FolderGit2 className="size-4 text-muted-foreground" />
                      Dedicated git workspace (optional)
                    </span>
                    <ChevronDown className="size-4 text-muted-foreground transition-transform group-open:rotate-180" />
                  </summary>
                  <div className="px-4 pb-4 pt-2 space-y-3 border-t">
                    <p className="text-xs text-muted-foreground">
                      Pin a primary git repository or local bare workspace to this folder so uploaded docs can be committed as knowledge and new chats open directly in a git worktree.
                    </p>
                    <GitHubRepoSourcePicker
                      disabled={wsBusy}
                      preloaded={githubRepos !== null ? { connected: githubConnected, accounts: githubAccounts, repos: githubRepos } : null}
                      onSelect={async (sel) => {
                        setWsBusy(true);
                        try {
                          setWs(await projectsApi.configureWorkspace(projectId, {
                            repoUrl: sel.repoUrl,
                            provider: 'github',
                            defaultBranch: sel.defaultBranch,
                            githubLabel: sel.githubLabel,
                            githubCredentialId: sel.githubCredentialId,
                            githubUserId: sel.githubUserId,
                            githubRepoId: sel.githubRepoId,
                            githubRepoOwnerId: sel.githubRepoOwnerId,
                          }));
                          toast.success(`Connected ${sel.fullName}`);
                        } catch (e: any) {
                          toast.error(e?.response?.data?.error || 'Failed to connect repository');
                        } finally {
                          setWsBusy(false);
                        }
                      }}
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" disabled={wsBusy} onClick={async () => {
                        setWsBusy(true);
                        try { setWs(await projectsApi.configureWorkspace(projectId, {})); toast.success('Workspace initialized'); }
                        catch (e: any) { toast.error(e?.response?.data?.error || 'Failed to initialize'); }
                        finally { setWsBusy(false); }
                      }}>
                        {wsBusy ? <Loader2 className="size-3.5 mr-1.5 animate-spin" /> : <Plus className="size-3.5 mr-1.5" />}
                        Initialize local workspace
                      </Button>
                    </div>
                    <div className="flex items-center gap-2">
                      <Input placeholder="https://github.com/org/repo.git" value={wsRepoUrl} onChange={e => setWsRepoUrl(e.target.value)} className="text-sm h-9" />
                      <Button size="sm" variant="outline" className="h-9 flex-shrink-0" disabled={wsBusy || !wsRepoUrl.trim()} onClick={async () => {
                        setWsBusy(true);
                        try { setWs(await projectsApi.configureWorkspace(projectId, { repoUrl: wsRepoUrl.trim() })); toast.success('Repository connected'); }
                        catch (e: any) { toast.error(e?.response?.data?.error || 'Failed to connect'); }
                        finally { setWsBusy(false); }
                      }}>Connect by URL</Button>
                    </div>
                  </div>
                </details>
              ) : (
                <div className="text-center py-8 text-sm text-muted-foreground">No workspace configured yet.</div>
              )
            ) : (
              <div className="space-y-4">
                <div className="rounded-xl border p-4 space-y-2.5">
                  <div className="flex items-center gap-2">
                    <FolderGit2 className="size-4 text-brand-accent" />
                    <span className="font-medium text-sm capitalize">{ws.provider === 'local' ? 'Digby-hosted workspace' : `${ws.provider} repository`}</span>
                    <Badge variant={ws.provisioned ? 'default' : 'outline'} className="ml-auto text-xs">{ws.provisioned ? 'Provisioned' : 'Not provisioned'}</Badge>
                  </div>
                  {ws.repoUrl && <p className="text-xs text-muted-foreground font-mono truncate">{ws.repoUrl}</p>}
                  <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                    <GitBranch className="size-3" /> {ws.defaultBranch}
                    {ws.knowledgeBranch && <span className="text-muted-foreground/70">· knowledge → {ws.knowledgeBranch}</span>}
                  </p>
                  {ws.provider === 'github' && (
                    <div className="pt-2 border-t border-border/60 flex flex-wrap items-center gap-2 text-xs">
                      <Github className="size-3.5 text-muted-foreground flex-shrink-0" />
                      {ws.githubAccountDisconnected ? (
                        <span className="text-warn-ink font-medium">
                          Pinned GitHub account disconnected — reconnect in Account → Integrations or switch account below.
                        </span>
                      ) : ws.githubAccount ? (
                        <span className="text-muted-foreground">
                          Account: <span className="text-foreground font-medium">{formatAccountDisplay(ws.githubAccount)}</span>
                        </span>
                      ) : (
                        <span className="text-muted-foreground">Account: default connected GitHub account</span>
                      )}
                      {isOwner && githubAccounts.length > 0 && (githubAccounts.length > 1 || ws.githubAccountDisconnected) && (
                        <select
                          aria-label="Bound GitHub account"
                          disabled={wsBusy}
                          value={ws.githubAccount?.id ?? ''}
                          onChange={async (e) => {
                            const picked = githubAccounts.find((a) => (a.id ?? '') === e.target.value);
                            if (!picked) return;
                            setWsBusy(true);
                            try {
                              setWs(await projectsApi.configureWorkspace(projectId, {
                                githubCredentialId: picked.id ?? undefined,
                                githubUserId: picked.githubUserId ?? undefined,
                                githubLabel: picked.label,
                              }));
                              toast.success(`Switched GitHub account to ${formatAccountDisplay(picked)}`);
                            } catch (err: any) {
                              toast.error(err?.response?.data?.error || 'Could not switch GitHub account');
                            } finally {
                              setWsBusy(false);
                            }
                          }}
                          className="ml-auto h-7 rounded-md border bg-background px-2 text-xs"
                        >
                          {!ws.githubAccount?.id && <option value="">Select GitHub account…</option>}
                          {githubAccounts.map((a) => (
                            <option key={a.id || a.label} value={a.id || ''}>
                              {formatAccountDisplay(a)}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  )}
                </div>
                {isOwner && (
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" className="bg-send text-send-ink hover:opacity-90 border-0" disabled={wsBusy} onClick={startNewChat}>
                      <MessageSquare className="size-3.5 mr-1.5" /> New chat
                    </Button>
                    <Button size="sm" variant="outline" disabled={wsBusy} onClick={async () => {
                      setWsBusy(true);
                      try { const r = await projectsApi.syncWorkspace(projectId); toast.success(`Knowledge synced — ${r.committed} committed, ${r.skipped} skipped`); }
                      catch { toast.error('Sync failed'); }
                      finally { setWsBusy(false); }
                    }}>
                      <RefreshCw className="size-3.5 mr-1.5" /> Sync knowledge
                    </Button>
                  </div>
                )}
                <p className="text-xs text-muted-foreground">Documents uploaded to Files are committed under <code>knowledge/</code>{ws.knowledgeBranch ? ` on ${ws.knowledgeBranch}` : ''} and stay searchable in chat.</p>
              </div>
            )}
          </div>
        )}

        {/* ── MEMBERS TAB ── */}
        {activeTab === 'members' && (
          <div className="space-y-4">
            {!isOwner && (
              <div className="rounded-xl border p-4 space-y-3">
                <p className="text-sm font-semibold">Your membership</p>
                <p className="text-xs text-muted-foreground">
                  You have <span className="capitalize">{project.role}</span> access to this shared folder. Hide it from your own sidebar, or leave the project at any time — the owner and other members are not affected.
                </p>
                <div className="flex gap-2 flex-wrap">
                  <Button size="sm" variant="outline" className="min-h-10" onClick={handleToggleHiddenForMe} disabled={hidingForMeBusy}>
                    {hidingForMeBusy
                      ? <Loader2 className="size-3.5 animate-spin mr-1" />
                      : project.memberHidden
                        ? <ArchiveRestore className="size-3.5 mr-1" />
                        : <Archive className="size-3.5 mr-1" />}
                    {project.memberHidden ? 'Show in my sidebar' : 'Hide from my sidebar'}
                  </Button>
                  <Button size="sm" variant="destructive" className="min-h-10" onClick={() => setLeavingProject(true)}>
                    <LogOut className="size-3.5 mr-1" />
                    Leave project
                  </Button>
                </div>
              </div>
            )}
            {/* Invite */}
            {(isOwner || project.role === 'admin') && (
              <div className="rounded-xl border p-4 space-y-3">
                <p className="text-sm font-semibold">Invite member</p>
                <div className="flex gap-2 flex-wrap">
                  <Input
                    placeholder="Email address"
                    value={inviteEmail}
                    onChange={e => setInviteEmail(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && handleInviteMember()}
                    className="flex-1 min-w-[200px] h-9"
                  />
                  <select
                    value={inviteRole}
                    onChange={e => setInviteRole(e.target.value as 'viewer' | 'editor')}
                    className="h-9 rounded-md border bg-background px-3 text-sm"
                  >
                    <option value="viewer">Viewer</option>
                    <option value="editor">Editor</option>
                  </select>
                  <Button size="sm" className="h-9" onClick={handleInviteMember} disabled={!inviteEmail.trim() || inviting}>
                    {inviting ? <Loader2 className="size-4 animate-spin mr-1" /> : <UserPlus className="size-4 mr-1" />}
                    Invite
                  </Button>
                </div>
              </div>
            )}

            {/* Owner row */}
            <div className="space-y-2">
              <div className="flex items-center gap-3 rounded-xl border p-3">
                <div className="size-8 rounded-full bg-send flex items-center justify-center text-send-ink text-xs font-bold flex-shrink-0">
                  {(project.userId.charAt(0) || 'O').toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium">You (owner)</p>
                </div>
                <Badge className="text-xs bg-active text-ink border-0">Owner</Badge>
              </div>

              {project.members.map(member => (
                <div key={member.userId} className="flex items-center gap-3 rounded-xl border p-3 group">
                  <div className="size-8 rounded-full bg-muted flex items-center justify-center text-xs font-bold flex-shrink-0">
                    {(member.user.name ?? member.user.email).charAt(0).toUpperCase()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{member.user.name ?? member.user.email}</p>
                    <p className="text-xs text-muted-foreground truncate">{member.user.email}</p>
                  </div>
                  <Badge variant="outline" className="text-xs capitalize flex-shrink-0">{member.role}</Badge>
                  {isOwner && (
                    <button
                      onClick={() => handleRemoveMember(member.userId)}
                      className="p-1.5 rounded-md opacity-60 md:opacity-0 md:group-hover:opacity-100 hover:bg-muted text-muted-foreground hover:text-destructive transition-all flex-shrink-0"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ── SETTINGS TAB ── */}
        {activeTab === 'settings' && isOwner && (
          <div className="space-y-6 max-w-lg">
            {/* Emoji + Name */}
            <div className="space-y-3">
              <h3 className="font-semibold text-sm">Folder details</h3>
              {/* Emoji picker removed 2026-07-14 (owner: "too busy") — the emoji
                  column persists in the DB but is no longer displayed or edited. */}
              <div className="space-y-1.5">
                <Label className="text-xs">Name</Label>
                <Input value={editName} onChange={e => setEditName(e.target.value)} className="h-9" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">Description (optional)</Label>
                <Textarea value={editDescription} onChange={e => setEditDescription(e.target.value)} rows={2} className="resize-none" />
              </div>
            </div>

            <Separator />

            {/* System prompt */}
            <div className="space-y-2">
              <h3 className="font-semibold text-sm">Custom Instructions</h3>
              <p className="text-xs text-muted-foreground">These instructions are prepended to every chat in this folder.</p>
              <Textarea
                value={editSystemPrompt}
                onChange={e => setEditSystemPrompt(e.target.value)}
                rows={5}
                placeholder="e.g. You are a marketing expert focused on B2B SaaS. Always provide data-backed answers..."
                className="resize-none"
              />
            </div>

            <Separator />

            {/* Gmail attachment auto-ingest toggle (ticket 99145890) */}
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <h3 className="font-semibold text-sm">Auto-save Gmail attachments</h3>
                <p className="text-xs text-muted-foreground">
                  When on, every Gmail attachment Digby reads in this folder is automatically filed into the
                  folder's knowledge base (text extracted; images described by the vision model — same pipeline
                  as uploaded files). Off by default — turn it on for folders where mail attachments are
                  reference material. Duplicates are skipped (same email + filename = one document), and you
                  can also add one manually from an attachment in chat.
                </p>
              </div>
              <Switch
                checked={autoIngestGmail}
                onCheckedChange={setAutoIngestGmail}
                className="mt-0.5 flex-shrink-0"
              />
            </div>

            {/* Cross-project memory toggle */}
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <h3 className="font-semibold text-sm">Draw on my other folders</h3>
                <p className="text-xs text-muted-foreground">
                  When on, chats in this folder can pull in <span className="font-medium">relevant</span> knowledge
                  from your other folders' documents. Only highly-relevant matches are used, and each is clearly
                  labeled with its source folder. On by default — turn off to keep this folder isolated.
                </p>
              </div>
              <Switch
                checked={editCrossProjectMemory}
                onCheckedChange={setEditCrossProjectMemory}
                className="mt-0.5 flex-shrink-0"
              />
            </div>

            <Separator />

            {/* Autonomy selector: 4 states for admins, 2 states (Manual vs. Project supervisor) for regular users */}
            <div className="space-y-3">
              <div className="space-y-1">
                <h3 className="font-semibold text-sm">Autonomy &amp; Supervision</h3>
                <p className="text-xs text-muted-foreground">
                  Choose how much background oversight Digby runs for this folder. Changes apply immediately.
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" aria-label="Folder autonomy mode">
                {([
                  {
                    id: 'manual' as const,
                    label: 'Manual',
                    desc: 'You drive chats directly; no background supervisor.',
                    disabled: !!project?.isFrameworkProject,
                  },
                  {
                    id: 'fleet' as const,
                    label: 'Fleet-watched',
                    desc: 'Included in Fleet Supervisor digests and failure alerts.',
                    disabled: false,
                  },
                  {
                    id: 'dedicated_standalone' as const,
                    label: isAdmin ? 'Dedicated (standalone)' : 'Project supervisor',
                    desc: isAdmin
                      ? 'Runs its own Project Supervisor only — opted out of Fleet supervision.'
                      : 'Runs a dedicated Project Supervisor to coordinate sessions and long-running work inside this folder.',
                    disabled: !!project?.isFrameworkProject,
                  },
                  {
                    id: 'dedicated_with_fleet' as const,
                    label: 'Dedicated + Fleet',
                    desc: 'Dedicated Project Supervisor with Fleet digests and escalation.',
                    disabled: false,
                  },
                ]).filter((opt) => isAdmin || opt.id === 'manual' || opt.id === 'dedicated_standalone').map((opt) => {
                  const active = currentAutonomyMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={autonomyBusy || opt.disabled}
                      onClick={() => void applyAutonomyMode(opt.id)}
                      className={cn(
                        'text-left rounded-lg border p-2.5 transition-colors disabled:opacity-50',
                        active
                          ? 'border-brand-accent bg-brand-soft ring-1 ring-brand-accent/30'
                          : 'border-border hover:bg-muted/40',
                      )}
                    >
                      <p className="text-xs font-semibold flex items-center justify-between gap-1">
                        <span>{opt.label}</span>
                        {active && <Check className="size-3.5 text-brand-accent shrink-0" aria-hidden="true" />}
                      </p>
                      <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">{opt.desc}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            <Separator />

            {/* Fleet-supervision toggle (ticket 3217e287) — admin-only and hidden
                on framework project (permanently fleet-supervised, ticket dca83b85). */}
            {isAdmin && !project?.isFrameworkProject && (
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <h3 className="font-semibold text-sm">Fleet supervision</h3>
                  <p className="text-xs text-muted-foreground">
                    Include this folder in the Fleet Supervisor&apos;s digests and alerts when runs fail
                    or get blocked. Turn off to keep this folder managed only on its own.
                  </p>
                </div>
                <Switch
                  checked={editSupervised}
                  onCheckedChange={setEditSupervised}
                  className="mt-0.5 flex-shrink-0"
                />
              </div>
            )}

            <Button
              className="w-full bg-send text-send-ink hover:opacity-90 border-0"
              onClick={handleSaveSettings}
              disabled={saving}
            >
              {saving ? <Loader2 className="size-4 animate-spin mr-2" /> : <Save className="size-4 mr-2" />}
              Save Changes
            </Button>

            <Separator />

            {/* Project supervisor — immediate toggle (applies on flip, not via
                Save Changes). Distinct from fleet supervision: this folder gets
                its OWN dedicated agent. */}
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <h3 className="font-semibold text-sm">Project supervisor</h3>
                <p className="text-xs text-muted-foreground">
                  A dedicated agent that coordinates sessions and long-running work inside this
                  project. Pausing keeps its history.
                </p>
                {supervisorChatId && (
                  <p className="text-xs">
                    <span className={supervisorEnabled ? 'text-success' : 'text-muted-foreground'}>
                      {supervisorEnabled ? 'Supervised' : 'Paused'}
                    </span>
                    {' · '}
                    <NextLink href={`/?chatId=${supervisorChatId}`} className="underline underline-offset-2 hover:text-foreground">
                      Open the supervisor chat
                    </NextLink>
                  </p>
                )}
              </div>
              <Switch
                checked={supervisorEnabled}
                onCheckedChange={toggleProjectSupervisor}
                className="mt-0.5 flex-shrink-0"
                aria-label="Project supervisor (dedicated agent for this project)"
                title="Project supervisor (dedicated agent for this project)"
              />
            </div>

            <Separator />

            {/* Auto-archive idle chats (ticket bb86cee8) — immediate select
                (applies on change, not via Save Changes), same pattern as the
                supervisor toggle above. Sits next to Archive: this is the
                automatic hourly version of that manual de-clutter. */}
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <h3 className="font-semibold text-sm">Auto-archive idle chats</h3>
                <p className="text-xs text-muted-foreground">
                  Chats with no activity for this long are archived automatically (checked hourly).
                  Chats with schedules, running coding sessions, or active share links — and
                  supervisor chats — are skipped, and anything archived can be restored from the
                  sidebar’s Archived view.
                </p>
              </div>
              <Select
                value={autoArchiveDays === null ? 'off' : String(autoArchiveDays)}
                onValueChange={(v) => updateAutoArchiveDays(v === 'off' ? null : Number(v))}
              >
                <SelectTrigger
                  className="w-[130px] mt-0.5 flex-shrink-0"
                  aria-label="Auto-archive idle chats"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">Off</SelectItem>
                  <SelectItem value="7">7 days</SelectItem>
                  <SelectItem value="14">14 days</SelectItem>
                  <SelectItem value="30">30 days</SelectItem>
                  <SelectItem value="90">90 days</SelectItem>
                  {/* Read-back honesty: a window set outside the presets (the
                      backend accepts any integer 1..365) still displays. */}
                  {autoArchiveDays !== null && ![7, 14, 30, 90].includes(autoArchiveDays) && (
                    <SelectItem value={String(autoArchiveDays)}>{autoArchiveDays} days</SelectItem>
                  )}
                </SelectContent>
              </Select>
            </div>

            <Separator />

            {/* Budget & merge policy (capability gap audit #34, 2026-09-24):
                update_project could set both for a while; the owner could not
                see or change them anywhere. Immediate-apply like the rows above. */}
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <h3 className="font-semibold text-sm">Daily spend cap</h3>
                <p className="text-xs text-muted-foreground">
                  USD per trailing 24 hours for this folder’s machine runs. When the cap is reached,
                  scheduled and hook-driven runs wait; your own messages still run. Empty = no cap.
                </p>
              </div>
              <div className="flex items-center gap-1 mt-0.5 flex-shrink-0">
                <span className="text-xs text-muted-foreground">$</span>
                <input
                  id="project-spend-cap"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step="1"
                  value={spendCapInput}
                  onChange={(e) => setSpendCapInput(e.target.value)}
                  onBlur={saveSpendCap}
                  onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                  placeholder="no cap"
                  aria-label="Daily spend cap in USD"
                  className="w-[110px] rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring"
                />
              </div>
            </div>

            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <h3 className="font-semibold text-sm">Machine self-merge</h3>
                <p className="text-xs text-muted-foreground">
                  Whether unattended runs in this folder may merge their own pull requests once the
                  deterministic gates pass. Default follows the platform setting.
                </p>
              </div>
              <Select value={selfMerge} onValueChange={(v) => updateSelfMerge(v as 'on' | 'off' | 'default')}>
                <SelectTrigger className="w-[130px] mt-0.5 flex-shrink-0" aria-label="Machine self-merge policy">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">Default</SelectItem>
                  <SelectItem value="on">Allowed</SelectItem>
                  <SelectItem value="off">Never</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <Separator />

            {/* Archive — reversible de-clutter, deliberately ABOVE the Danger
                Zone (archive first, delete only when it really must go). */}
            <div className="space-y-2">
              <h3 className="font-semibold text-sm">Archive</h3>
              <p className="text-xs text-muted-foreground">
                {project.archivedAt
                  ? 'This folder is archived — hidden from the sidebar, nothing deleted.'
                  : 'Hide this folder and its chats from the sidebar without deleting anything. Restore it any time from the sidebar’s Archived section.'}
              </p>
              <Button
                variant="outline"
                className="w-full"
                onClick={project.archivedAt ? handleRestoreProject : handleArchiveProject}
                disabled={archivingProject}
              >
                {archivingProject
                  ? <Loader2 className="size-4 animate-spin mr-2" />
                  : project.archivedAt ? <ArchiveRestore className="size-4 mr-2" /> : <Archive className="size-4 mr-2" />}
                {project.archivedAt ? 'Restore Folder' : 'Archive Folder'}
              </Button>
            </div>

            <Separator />

            {/* Danger zone */}
            <div className="space-y-2">
              <h3 className="font-semibold text-sm text-destructive">Danger Zone</h3>
              <p className="text-xs text-muted-foreground">Permanently delete this folder and all its chats, documents, and chunks.</p>
              <Button
                variant="outline"
                className="w-full text-destructive hover:text-destructive border-destructive/40 hover:border-destructive"
                onClick={() => setShowDeleteProject(true)}
              >
                <Trash2 className="size-4 mr-2" />
                Delete Folder
              </Button>
            </div>
          </div>
        )}
      </main>

      {/* ── Delete Document Confirmation ── */}
      <AlertDialog open={!!deletingDocId} onOpenChange={open => !open && setDeletingDocId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this document?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the document and all its chunks from the knowledge base.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deletingDocId && handleDeleteDoc(deletingDocId)}
              className="bg-destructive hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Leave Shared Folder Confirmation ── */}
      <AlertDialog open={leavingProject} onOpenChange={(open) => { if (!open && !leavingProjectBusy) setLeavingProject(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave &quot;{project.name}&quot;?</AlertDialogTitle>
            <AlertDialogDescription>
              You will lose access to this folder and its chats. The owner can invite you again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={leavingProjectBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void handleLeaveProject(); }}
              className="bg-destructive hover:bg-destructive/90"
              disabled={leavingProjectBusy}
            >
              {leavingProjectBusy ? <Loader2 className="size-4 animate-spin mr-1" /> : null}
              Leave project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Delete Folder Confirmation ── */}
      <AlertDialog open={showDeleteProject} onOpenChange={setShowDeleteProject}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{project.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the folder, all {project.chats.length} chats, and all {project.documents.length} documents. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteProject}
              className="bg-destructive hover:bg-destructive/90"
              disabled={deletingProject}
            >
              {deletingProject ? <Loader2 className="size-4 animate-spin mr-1" /> : null}
              Delete Folder
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Add URL Dialog ── */}
      <Dialog open={showUrlDialog} onOpenChange={setShowUrlDialog}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Globe className="size-4 text-ink-2" />
              Add URL to Knowledge Base
            </DialogTitle>
            <DialogDescription>
              Digby will analyze this URL and store the extracted content in your knowledge base.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1.5">
              <Label className="text-xs">URL</Label>
              <Input
                autoFocus
                placeholder="https://example.com/article"
                value={urlInput}
                onChange={e => setUrlInput(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleAddUrl()}
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Display name (optional)</Label>
              <Input
                placeholder="e.g. Company Blog Post"
                value={urlName}
                onChange={e => setUrlName(e.target.value)}
              />
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" onClick={() => setShowUrlDialog(false)}>Cancel</Button>
            <Button
              className="flex-1 bg-send text-send-ink hover:opacity-90 border-0"
              onClick={handleAddUrl}
              disabled={!urlInput.trim() || addingUrl}
            >
              {addingUrl ? <Loader2 className="size-4 animate-spin mr-2" /> : null}
              Analyze
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
