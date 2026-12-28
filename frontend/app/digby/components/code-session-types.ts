/**
 * CodeSessionView's shapes — the live run (workers, processes, loop, context, verify, usage) and the plain
 * session props. Split out of CodeSessionView.tsx (SEC-10, 2026-11-20; a pure move); CodeSessionView.tsx
 * re-exports PlainSessionProps.
 */

import { CodingMessage, MessagePart } from '@/lib/api/coding';
import { type PendingQuestion } from '@/lib/ask-user-question';
import { PlainAttachmentRef } from '../plain-session';
import { type LiveRunSource } from '../depth-ux-seams';
import type { PlainModeSource } from '@/lib/depth-ux';
import { type CheckState, type DepthQuotaView } from '@/lib/depth-ux';
import { type WorkspaceSection } from './WorkspacePanel';
import { CanvasItem } from './CanvasPanel';

interface PendingApproval { approvalId: string; tool: string; args: any; }
interface LiveWorker { role: string; title: string; done: boolean; }
export interface ProcRow { handle: string; name: string; command: string; status: 'running' | 'exited'; exitCode: string | null; port?: number; startedAt?: number; }
export interface LiveLoop { kind: string; round: number; max: number; detail?: string; }
interface AgentUsageRow { agent: string; role?: string; model: string; inTokens: number; outTokens: number; costUsd: number; turns: number; estimated: boolean; }
export interface RunUsage { runId?: string; totalInTokens: number; totalOutTokens: number; totalCostUsd: number; turns: number; estimated: boolean; agents: AgentUsageRow[]; }
/** Durable whole-session totals — computed and persisted server-side. */
export interface SessionUsage { inTokens: number; outTokens: number; costUsd: number; turns: number; runs: number; estimated: boolean; agents: AgentUsageRow[]; }
export interface LiveContext { chars: number; budget: number; compactions: number; usage?: RunUsage; }
interface VerifyStage { key: string; passed: boolean; }
interface LiveVerify { stages: VerifyStage[]; running: boolean; passed?: boolean; failedStage?: string | null; }
export interface LiveRun {
  parts: MessagePart[];
  pendingApproval: PendingApproval | null;
  pendingQuestion?: PendingQuestion | null;
  running: boolean;
  /** What backs `running` (depth-ux-seams.ts LiveRunSource): unset/'stream' =
   *  a live SSE stream is attached in this tab; 'poll' = a polled resume
   *  (guest-resume.ts) — nothing attached here, so the composer shows no
   *  Stop / queue chrome (owner 2026-09-27). Only guestResumeLiveState() sets it. */
  source?: LiveRunSource;
  stopping?: boolean;
  workers?: LiveWorker[];
  context?: LiveContext;
  status?: string;
  /** Digby Frontier thinking steps: the distinct progress lines this turn has
   *  shown, oldest first (capped) — the "Thinking" step list before the first
   *  token. Reset with `status`. */
  steps?: string[];
  verify?: LiveVerify;
  /** Background processes/monitors — OUTLIVE runs (a dev server keeps serving). */
  processes?: ProcRow[];
  loop?: LiveLoop;
  /** Depth UX (2026-09-26): the harness's last `check_state` for the streaming
   *  turn — the pill under the live bubble; folded into the appended
   *  message's plainMeta.check at complete (the normalizer carries it).
   *  Cleared at every run start / full-replay attach / complete reset so the
   *  PREVIOUS turn's pill never renders under the next streaming answer. */
  check?: CheckState;
}

/** One-Session Platform P2 (chat 2922e8f6): plain-chat mode — when set, the view
    renders a NON-coding chat (no ChatCodingState satellite): transcript loads via
    digbyApi.getChat, sends ride the legacy chat SSE (normalized into the
    coding event vocabulary by plain-session.ts), and coding-only chrome
    (branch/publish, vision paperclip, Overview section) is hidden. The
    workspace panel mounts IN-VIEW for plain too (C3 blocker 2) with the
    page-owned sections passed via panelSections. */
export interface PlainSessionProps {
  /** Pipeline mode (fast/thinking/auto/…) from the page's patience state. */
  mode: string;
  /** Patience plan 1a label window (2026-09-26): how the page's `mode` was
      chosen — 'picked' | 'default' | 'restored' (lib/depth-ux.ts PlainModeSource). Forwarded
      verbatim on every plain send (both the live send and the busy-queue
      passthrough); undefined (Auto, kids) sends nothing. */
  modeSource?: PlainModeSource;
  webSearch: boolean;
  /** The page knows a run is already live for this chat at mount — attach immediately. */
  attachOnLoad?: boolean;
  /** Plain ask_user answers go through the page's endpoint, not codingApi. */
  onAnswerQuestion?(
    questionId: string,
    answerOrPayload: string | { answer?: string; answers?: Record<string, string | string[]> },
  ): void;
  /** Canvas events are a page-level feature (canvas panel) — forwarded. */
  onCanvas?: (data: any) => void;
  /** Digby Frontier: the chat's canvases (page-owned) — each renders as an
   *  inline card under the answer that produced it (lib/canvas-attach.ts). */
  canvases?: CanvasItem[];
  /** Open one canvas in the side panel (the inline card's click). */
  onOpenCanvas?: (id: string) => void;
  /**
   * iMessage confirm-before-send card (page-level dialog) — forwarded. The
   * plain bridge dropped 'imessage-draft' since the 2026-07-23 cutover, so the
   * page's dialog never opened; E5 (2026-09-25) re-wires it and the payload
   * now carries `decisionId` for the send-intent gate's outcome label.
   */
  onImessageDraft?: (data: any) => void;
  /** Admin gate for the More-info panel (per-model responses are admin-only). */
  isAdmin?: boolean;
  /** Self-host setup hardening (2026-10-20): false on an instance with no search backend —
      the transparency pill then says the search was not possible instead of "searched the web". */
  webSearchConfigured?: boolean;
  /** Shared-project author attribution (58ffcf86 → C2 port, ticket 71b1fec6):
      the signed-in viewer's user id — a stored user row stamped with a
      DIFFERENT metadata.authorId renders as a teammate message (tinted bubble
      + "From: <name>" footnote). Undefined → every row renders as the
      viewer's own, exactly as before. */
  viewerId?: string | null;
  /** Plain attachments (P2 increment 2): the upload endpoint + bar state live in
      the PAGE (legacy machinery) — the view renders the page's bar into the
      composer's topContent slot, routes paperclip/drop/paste gestures to
      onAttachFiles, and at send time snapshots+clears the bar via
      takeAttachments (the legacy send() semantics). hasAttachments keeps the
      send button enabled for an attachment-only message. */
  hasAttachments?: boolean;
  /** True while a picked file is still being read or uploaded so the composer
      stays closed until every upload settles instead of sending text-only. */
  attachmentsUploading?: boolean;
  takeAttachments?: () => PlainAttachmentRef[];
  /** Re-stage attachments a FAILED send already snapshotted (audit 2026-11-10
      #3): takeAttachments empties the page's bar before the URL build, so a
      throw has to put the chips back — otherwise the retry is text-only. */
  restoreAttachments?: (atts: PlainAttachmentRef[], targetChatId?: string | null) => void;
  attachmentsBar?: React.ReactNode;
  onAttachFiles?: (files: File[]) => void;
  /** bg-ES handoff: the view opened its own SSE for this chat — the page must
      close any page-level EventSource it still holds for it (agent attach pipe
      or a backgrounded foreground stream), so exactly one consumer remains. */
  onStreamClaim?: (chatId: string) => void;
  /** Unified Session: notify page of the newest spawned coding sub-session id
   *  in this unified chat so the Files tab can render its WorktreeTree additively. */
  onActiveChildSessionChange?: (childChatId: string | null) => void;
  /** C3 (ticket 71b1fec6): ANONYMOUS GUEST mode — the owner's limited-guest
      directive ("very limited features and push cta to sign up for that
      access"). Guests always mount chatId-less (chatId null): no transcript
      GET, no attach, no panel sections, no attachments, patience levels 1–3
      (default Ensemble — owner 2026-09-23), and canvas
      events are folded into the answer as text (content preservation) instead
      of opening a panel. Sign-up CTAs live in the guest sidebar card (the
      top-of-transcript GuestBanner was removed — owner 2026-09-23) and in the
      answer itself when a request needs an account. The signed-in
      createChat-failure FALLBACK shares the chatId-less transport but keeps guest:false (full features, no CTAs). */
  guest?: boolean;
  /** Guest sessions (ticket 63bb607f): the guest's NAMED server-side context
      key (a client-minted UUID). Threaded into the chatId-less stream URL so
      every turn of this conversation rides the same 24h Redis cm_session:<id>
      context — reopening a stored guest session keeps its server-side memory.
      Guest-only; undefined for authed/fallback mounts. */
  guestSessionId?: string;
  /** Guest location getter ("City, Country" from browser geolocation, or
      undefined when denied/unknown — the server then falls back to an
      approximate IP lookup). Read at send time so a permission granted
      mid-conversation applies to the next turn. Guest-only. */
  guestLocation?: () => string | undefined;
  /** Ghost mode (2026-10-22): the OPEN conversation's flag. Guests: the
      page-owned mirror of the browser-local per-session store (plain-state,
      so a flip mid-conversation reaches the NEXT send without remounting),
      threaded as ghost=true on EVERY chatId-less send of the session (the
      signed-in createChat-failure fallback carries the home toggle's ARMED
      posture the same way). Signed-in, own plain chats: the chat row's
      ghostMode — the composer toggle's pressed state. It also rides that
      chat's send, where the server IGNORES it: a chat with a row runs on the
      row's STORED flag (chat-agent ghostRun), never a per-send opt-in. */
  ghost?: boolean;
  /** Flip the OPEN conversation's ghost posture — the ONE composer toggle.
      Guests: persists the browser-local per-session flag. Signed-in, own
      plain chats: writes the chat row (PUT /chats/:id; the page patches the
      sidebar row so the header badge and the side-panel switch flip with
      it). Undefined hides the composer toggle (kids, coding sessions,
      supervisor lanes, other people's chats, a posture not yet known, and —
      signed-in only — NEXT_PUBLIC_GHOST_COMPOSER_TOGGLE_DISABLED=1). */
  onToggleGhost?: () => void;
  /** A signed-in flip is in flight — the toggle dims (never disabled: a
      disabled button swallows its tooltip) and the page ignores a second
      click. */
  ghostSaving?: boolean;
  /** CHAT-3: the chat whose per-chat model the composer's picker edits — the
      page passes the signed-in viewer's OWN plain chat (the same eligibility
      rule as the ghost controls: never guests, kids, coding sessions,
      supervisor chats or someone else's chat). The view renders the picker
      only when this equals the mounted chatId and its own transcript read
      says the chat is not a supervisor chat. Undefined hides it. */
  leadModelChatId?: string | null;
  /** CHAT-2 message actions: the signed-in viewer's OWN plain chat (the page
      passes the same ghostEligibleChatId it passes as leadModelChatId — never
      guests, kids, coding sessions, supervisor chats or someone else's chat).
      Regenerate and Edit and resend render only when this equals the mounted
      chatId (the server is owner-only too). Branch from here needs only a
      signed-in, non-kid viewer of a non-ghost plain chat. */
  ownChatId?: string | null;
  /** Guest sessions (ticket 63bb607f): a REOPENED conversation's browser-local
      transcript — the chatless load branch seeds messages from it instead of
      starting empty. Undefined for a fresh guest chat (starts empty, as
      before). */
  initialTranscript?: CodingMessage[];
  /** Guest sessions (ticket 63bb607f): fired with the updated transcript after
      the user echo and after each complete-append, so the page can mirror it
      into the browser-local guest-session store. Provided for guest mounts;
      read via the messages ref at event time (never a stale closure). */
  onTranscriptChange?: (messages: CodingMessage[]) => void;
  /** C3 blocker 2 (ticket 71b1fec6, design D1): the page-owned Workspace panel
      sections for this plain chat — built by the PAGE through the
      workspace-sections registry (kind:'plain', isKid) because the nodes
      (CanvasPanel/ChatFilesSection/SchedulesSection) close over page state. The view
      mounts them in its in-flow panel (the ONE panel implementation); the
      page-level panel mounts now render only when no unified view is active.
      The open state is NOT here — it is the top-level controlled panelOpen
      prop, shared with coding sessions. */
  panelSections?: WorkspaceSection[];
  /** Depth UX (2026-09-26): the daily deep-research quota — shown on the
      research-rung "Dig deeper" chip (the badge re-keyed from the retired
      Level-3 picker state) and blocks the tap when exhausted. */
  deepResearchQuota?: DepthQuotaView | null;
  /** Depth UX: false hides the Dig-deeper chip entirely (kids; a page-level
      switch). Default true — the server's DIG_DEEPER_DISABLED still governs
      what a tap does. */
  digDeeperEnabled?: boolean;
  /** Guest sessions (2026-09-26): the SERVER-generated title for a chatId-less
      run — fired from the 'chat-title' frame and the `autoTitle` echo on
      complete so the page can retitle the browser-local record (the rail used
      to keep the raw first message forever). Guest-only. */
  onGuestTitle?: (guestSessionId: string, title: string) => void;
  /** Depth UX (audit 2026-09-26): a Dig-deeper tap / council send settled (complete, error or refusal) — the page re-reads the daily deep-research quota so the research chip greys in-session. */
  onDepthRunSettled?: () => void;
}
