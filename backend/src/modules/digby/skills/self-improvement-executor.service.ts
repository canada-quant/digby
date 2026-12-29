/**
 * Autonomous Post-Turn Self-Improvement Review Executor.
 *
 * After eligible completed turns (attended adult chats, coding runs, or the
 * owner's own scheduled watch runs that executed real tool work), runs a
 * bounded, preemptible post-turn review inside `runPreemptibleBackgroundReview`
 * (`cancelForLiveTurn(chatId)` aborts immediately when the user sends a new
 * message).
 *
 * Core Invariants:
 *   - PRIVACY & TENANCY (fail-closed): strictly skips `ghostMode`, `isChild`,
 *     `sharedParticipantTurn`, `readsUserMemory === false`, guest/anonymous
 *     runs, and untrusted external webhook/channel origins.
 *   - SINGLE-HOME ROUTING: each durable lesson lands in ONE home
 *     (`user_profile`, `memory`, `procedural_learning`, `skill_created`,
 *     `skill_patched`, or `skill_reference_patched`) — never duplicated across
 *     both procedural skills and flat memory.
 *   - READ-BEFORE-PATCH: pre-loads the full body and attached references of up
 *     to 3 relevant/loaded user skills before invoking the review LLM, and
 *     refuses any `skill_patch` or `skill_patch_reference` targeting a skill
 *     not present in that pre-loaded set.
 *   - FAIL-CLOSED SAFETY: every skill or reference mutation runs `scanSkill`
 *     before persistence (`verdict === 'block'` is rejected) and enforces strict
 *     per-pass caps (max 3 skill mutations + max 3 memory/profile updates).
 *   - METADATA HYGIENE: persists `selfImprovementReviews` (capped at last 8)
 *     onto `CrossModelMessage.metadata` using `sanitizePgJson` — NEVER touching
 *     `crossmodel_chats.updatedAt`.
 */

import crypto from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { utilityChat } from '../../../utils/utility-llm';
import { storeGet, storePut } from '../memory/context-store';
import {
  detectCorrectionProceduralCandidate,
  upsertProceduralLearning,
  type ProceduralScopeType,
} from '../memory/procedural-learnings.service';
import type { applyFlatFactProposal as applyFlatFactProposalFn } from '../langgraph/memory.graph';
import { redactInboundSecrets } from '../platform/secret-scan';
import { publishChatListEvent } from '../platform/chat-events';
import { sanitizePgJson } from '../chat-agent/pg-sanitize';
import {
  runPreemptibleBackgroundReview,
  shouldTriggerBackgroundReview,
  type BackgroundReviewTriggerReason,
} from './background-review.service';
import { foldLine, SKILL_LIMITS, SKILL_NAME_RE } from './skill-md';
import { hasUnsafeAutoApproveFinding, scanSkill } from './skill-scan';
import {
  createUserSkill,
  getUserSkill,
  listUserSkills,
  updateUserSkill,
  type UserSkillDto,
  type UserSkillSummary,
} from './user-skills.service';
import {
  listSkillRevisions,
  recordSkillRevision,
  type SkillRevisionRecord,
} from './skill-ledger.service';
import {
  SKILL_REFERENCE_LIMITS,
  listUserSkillReferences,
  normalizeSkillReferencePath,
  toReferenceMap,
  upsertUserSkillReference,
  type SkillReferenceRecord,
} from './skill-references.service';

export type SelfImprovementActionKind =
  | 'user_profile'
  | 'memory'
  | 'procedural_learning'
  | 'skill_created'
  | 'skill_patched'
  | 'skill_reference_patched';

export interface SelfImprovementActionReceipt {
  kind: SelfImprovementActionKind;
  label: string;
  skillName?: string;
  skillId?: string;
  referencePath?: string;
  revId?: string;
  learningId?: string;
  learningScopeType?: 'user' | 'project';
  learningScopeId?: string;
  reason?: string;
}

export interface SelfImprovementReviewEntry {
  id: string;
  at: string;
  actions: SelfImprovementActionReceipt[];
}

export const SELF_IMPROVEMENT_LIMITS = Object.freeze({
  maxPreloadedSkills: 3,
  maxSkillMutationsPerPass: 3,
  maxMemoryUpdatesPerPass: 3,
  maxReviewsPerMessage: 8,
  maxDigestChars: 10_000,
  maxPreloadedBodyChars: 6_000,
  maxPreloadedRefChars: 2_000,
  maxOutputTokens: 2_400,
  maxInputTokens: 48_000,
  reasonMaxChars: 300,
});

const NON_WORK_TOOLS = new Set<string>([
  'list_tool_groups',
  'load_tools',
  'load_tool_group',
  'load_skill',
  'read_skill_file',
  'propose_skill',
  'update_plan',
  'finish_run',
]);

export interface SelfImprovementReviewInput {
  userId?: string | null;
  chatId?: string | null;
  assistantMessageId?: string | null;
  userMessage: string;
  assistantReply: string;
  toolNames?: ReadonlyArray<string>;
  loadedSkills?: ReadonlyArray<string>;
  ghostMode?: boolean;
  isChild?: boolean;
  sharedParticipantTurn?: boolean;
  readsUserMemory?: boolean;
  untrustedExternalOrigin?: boolean;
  unattended?: boolean;
  ownerWatchTurn?: boolean;
  turnCount?: number;
  userCorrectionDetected?: boolean;
  projectId?: string | null;
  now?: Date;
}

export type SelfImprovementReviewStatus =
  | 'completed'
  | 'skipped'
  | 'aborted'
  | 'error';

export interface SelfImprovementReviewResult {
  status: SelfImprovementReviewStatus;
  triggerReason?: BackgroundReviewTriggerReason | string;
  actions: SelfImprovementActionReceipt[];
  entry?: SelfImprovementReviewEntry;
  error?: string;
}

interface SelfImproveChatState {
  turnCount: number;
  lastReviewedTurn: number;
  lastReviewedAt?: string;
}

interface PreloadedSkill {
  id: string;
  name: string;
  description: string;
  body: string;
  references: SkillReferenceRecord[];
}

type RawOperation =
  | { type: 'user_profile'; key: string; value: string }
  | { type: 'memory'; key: string; value: string }
  | { type: 'procedural_learning'; key?: string; rule: string; trigger?: string; scope?: string; reason?: string }
  | {
      type: 'skill_create';
      name: string;
      description: string;
      body: string;
      reason?: string;
      references?: Record<string, string>;
    }
  | { type: 'skill_patch'; name: string; description?: string; body: string; reason?: string }
  | { type: 'skill_patch_reference'; name: string; path: string; content: string; reason?: string };

export interface SelfImprovementDeps {
  isUserChild: (userId: string) => Promise<boolean>;
  canWriteProjectScope?: (userId: string, projectId: string) => Promise<boolean>;
  getChatState: (chatId: string) => Promise<SelfImproveChatState | null>;
  saveChatState: (chatId: string, state: SelfImproveChatState) => Promise<void>;
  listUserSkills: (userId: string) => Promise<UserSkillSummary[]>;
  getUserSkill: (userId: string, id: string) => Promise<UserSkillDto>;
  listUserSkillReferences: (userId: string, skillId: string) => Promise<SkillReferenceRecord[]>;
  createUserSkill: typeof createUserSkill;
  updateUserSkill: typeof updateUserSkill;
  upsertUserSkillReference: typeof upsertUserSkillReference;
  listSkillRevisions: typeof listSkillRevisions;
  recordSkillRevision: typeof recordSkillRevision;
  applyFlatFactProposal: typeof applyFlatFactProposalFn;
  upsertProceduralLearning: typeof upsertProceduralLearning;
  utilityChat: typeof utilityChat;
  runPreemptibleBackgroundReview: typeof runPreemptibleBackgroundReview;
  appendReviewToMessage: (chatId: string, messageId: string, entry: SelfImprovementReviewEntry) => Promise<boolean>;
  publishChatListEvent: typeof publishChatListEvent;
}

/** Pure human-readable receipt label formatter for self-improvement actions. */
export function formatSelfImprovementActionLabel(action: {
  kind: SelfImprovementActionKind;
  skillName?: string;
  referencePath?: string;
}): string {
  switch (action.kind) {
    case 'user_profile':
      return 'User profile updated';
    case 'memory':
      return 'Memory updated';
    case 'procedural_learning':
      return 'Procedural rule updated';
    case 'skill_created':
      return action.skillName ? `Skill '${action.skillName}' created` : 'Skill created';
    case 'skill_patched':
      return action.skillName ? `Skill '${action.skillName}' patched` : 'Skill patched';
    case 'skill_reference_patched':
      return action.skillName && action.referencePath
        ? `Skill '${action.skillName}' patched (${action.referencePath})`
        : action.skillName
          ? `Skill '${action.skillName}' patched`
          : 'Skill reference patched';
  }
}

function stateNamespace(chatId: string): string[] {
  return ['self-improve-state', chatId];
}

async function defaultIsUserChild(userId: string): Promise<boolean> {
  const userDelegate = (prisma as any)?.user;
  if (!userDelegate || typeof userDelegate.findUnique !== 'function') return false;
  try {
    const row = await userDelegate.findUnique({
      where: { id: userId },
      select: { isChild: true },
    });
    if (!row) return true; // fail closed when account does not exist
    return row.isChild === true;
  } catch {
    return true; // fail closed on lookup error
  }
}

async function defaultGetChatState(chatId: string): Promise<SelfImproveChatState | null> {
  const delegate = (prisma as any)?.contextStoreEntry;
  if (!delegate || typeof delegate.findUnique !== 'function') return null;
  try {
    const row = await storeGet<SelfImproveChatState>(stateNamespace(chatId), 'state');
    if (!row || typeof row !== 'object') return null;
    return {
      turnCount: Math.max(0, Math.floor(Number(row.turnCount) || 0)),
      lastReviewedTurn: Math.max(0, Math.floor(Number(row.lastReviewedTurn) || 0)),
      ...(typeof row.lastReviewedAt === 'string' ? { lastReviewedAt: row.lastReviewedAt } : {}),
    };
  } catch {
    return null;
  }
}

async function defaultSaveChatState(chatId: string, state: SelfImproveChatState): Promise<void> {
  const delegate = (prisma as any)?.contextStoreEntry;
  if (!delegate || typeof delegate.upsert !== 'function') return;
  try {
    await storePut(stateNamespace(chatId), 'state', state as unknown as Record<string, unknown>);
  } catch {
    // non-fatal
  }
}

async function defaultAppendReviewToMessage(
  chatId: string,
  messageId: string,
  entry: SelfImprovementReviewEntry,
): Promise<boolean> {
  const sanitizedEntry = sanitizePgJson(entry);
  const maxEntries = SELF_IMPROVEMENT_LIMITS.maxReviewsPerMessage;

  // Atomic Postgres jsonb_set update prevents lost-update races when concurrent
  // writers update CrossModelMessage.metadata, and never touches crossmodel_chats.updatedAt.
  if (typeof (prisma as any)?.$executeRaw === 'function') {
    const entryJson = JSON.stringify(sanitizedEntry);
    const updated = await prisma.$executeRaw`
      UPDATE "crossmodel_messages"
      SET "metadata" = jsonb_set(
        CASE
          WHEN jsonb_typeof("metadata") = 'object' THEN "metadata"
          ELSE '{}'::jsonb
        END,
        '{selfImprovementReviews}',
        (
          SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb)
          FROM (
            SELECT elem, ord
            FROM jsonb_array_elements(
              CASE
                WHEN jsonb_typeof("metadata") = 'object'
                  AND jsonb_typeof("metadata"->'selfImprovementReviews') = 'array'
                THEN "metadata"->'selfImprovementReviews'
                ELSE '[]'::jsonb
              END || jsonb_build_array(${entryJson}::jsonb)
            ) WITH ORDINALITY AS t(elem, ord)
            ORDER BY ord DESC
            LIMIT ${maxEntries}
          ) sub
        ),
        true
      )
      WHERE "id" = ${messageId} AND "chatId" = ${chatId}
    `;
    return Number(updated) > 0;
  }

  // Fallback for partial-mock Prisma unit tests without $executeRaw.
  const msgDelegate = (prisma as any)?.crossModelMessage;
  if (!msgDelegate || typeof msgDelegate.findFirst !== 'function' || typeof msgDelegate.update !== 'function') {
    return false;
  }
  const msg = await msgDelegate.findFirst({
    where: { id: messageId, chatId },
    select: { id: true, metadata: true },
  });
  if (!msg) return false;

  const prevMeta =
    msg.metadata && typeof msg.metadata === 'object' && !Array.isArray(msg.metadata)
      ? (msg.metadata as Record<string, unknown>)
      : {};
  const prevReviews = Array.isArray(prevMeta.selfImprovementReviews)
    ? (prevMeta.selfImprovementReviews as SelfImprovementReviewEntry[])
    : [];
  const nextReviews = [...prevReviews, sanitizedEntry as SelfImprovementReviewEntry].slice(-maxEntries);

  // Updating CrossModelMessage.metadata never touches crossmodel_chats.updatedAt.
  await msgDelegate.update({
    where: { id: msg.id },
    data: {
      metadata: sanitizePgJson({
        ...prevMeta,
        selfImprovementReviews: nextReviews,
      }) as any,
    },
  });
  return true;
}

async function defaultCanWriteProjectScope(userId: string, projectId: string): Promise<boolean> {
  const projDelegate = (prisma as any)?.crossModelProject;
  if (!projDelegate || typeof projDelegate.findFirst !== 'function') {
    return false;
  }
  try {
    const owned = await projDelegate.findFirst({
      where: { id: projectId, userId },
      select: { id: true },
    });
    return Boolean(owned);
  } catch {
    return false;
  }
}

const defaultApplyFlatFactProposal: typeof applyFlatFactProposalFn = async (...args) => {
  const { applyFlatFactProposal } = await import('../langgraph/memory.graph');
  return applyFlatFactProposal(...args);
};

function resolveDeps(overrides?: Partial<SelfImprovementDeps>): SelfImprovementDeps {
  return {
    isUserChild: overrides?.isUserChild ?? defaultIsUserChild,
    canWriteProjectScope: overrides?.canWriteProjectScope ?? defaultCanWriteProjectScope,
    getChatState: overrides?.getChatState ?? defaultGetChatState,
    saveChatState: overrides?.saveChatState ?? defaultSaveChatState,
    listUserSkills: overrides?.listUserSkills ?? listUserSkills,
    getUserSkill: overrides?.getUserSkill ?? getUserSkill,
    listUserSkillReferences: overrides?.listUserSkillReferences ?? listUserSkillReferences,
    createUserSkill: overrides?.createUserSkill ?? createUserSkill,
    updateUserSkill: overrides?.updateUserSkill ?? updateUserSkill,
    upsertUserSkillReference: overrides?.upsertUserSkillReference ?? upsertUserSkillReference,
    listSkillRevisions: overrides?.listSkillRevisions ?? listSkillRevisions,
    recordSkillRevision: overrides?.recordSkillRevision ?? recordSkillRevision,
    applyFlatFactProposal: overrides?.applyFlatFactProposal ?? defaultApplyFlatFactProposal,
    upsertProceduralLearning: overrides?.upsertProceduralLearning ?? upsertProceduralLearning,
    utilityChat: overrides?.utilityChat ?? utilityChat,
    runPreemptibleBackgroundReview: overrides?.runPreemptibleBackgroundReview ?? runPreemptibleBackgroundReview,
    appendReviewToMessage: overrides?.appendReviewToMessage ?? defaultAppendReviewToMessage,
    publishChatListEvent: overrides?.publishChatListEvent ?? publishChatListEvent,
  };
}

function safeRedact(text: string): string {
  try {
    return redactInboundSecrets(String(text ?? ''));
  } catch {
    return String(text ?? '');
  }
}

function containsSecret(text: string): boolean {
  if (!text) return false;
  try {
    return redactInboundSecrets(text) !== text;
  } catch {
    return false;
  }
}

function sanitizeReason(reason: unknown): string | undefined {
  if (typeof reason !== 'string') return undefined;
  const cleaned = safeRedact(reason)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, SELF_IMPROVEMENT_LIMITS.reasonMaxChars);
  return cleaned || undefined;
}

function tokenizeForRelevance(text: string): Set<string> {
  const matches = String(text ?? '').toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  return new Set(matches);
}

function selectSkillsToPreload(
  allSkills: ReadonlyArray<UserSkillSummary>,
  loadedSkills: ReadonlyArray<string>,
  turnCorpus: string,
): UserSkillSummary[] {
  if (allSkills.length === 0) return [];
  const selected: UserSkillSummary[] = [];
  const seen = new Set<string>();
  const byName = new Map(allSkills.map((s) => [s.name.toLowerCase(), s]));

  // 1. Loaded skills in this turn always get priority.
  for (const rawName of loadedSkills) {
    const name = String(rawName ?? '').trim().toLowerCase();
    const hit = byName.get(name);
    if (hit && !seen.has(hit.id)) {
      selected.push(hit);
      seen.add(hit.id);
      if (selected.length >= SELF_IMPROVEMENT_LIMITS.maxPreloadedSkills) return selected;
    }
  }

  // 2. Fill remaining slots with token-relevant existing user skills.
  const corpusTokens = tokenizeForRelevance(turnCorpus);
  if (corpusTokens.size === 0) return selected;

  const scored: Array<{ skill: UserSkillSummary; score: number }> = [];
  for (const skill of allSkills) {
    if (seen.has(skill.id)) continue;
    const skillTokens = tokenizeForRelevance(`${skill.name} ${skill.description}`);
    let overlap = 0;
    for (const tok of skillTokens) {
      if (corpusTokens.has(tok)) overlap += 1;
    }
    if (overlap > 0) {
      scored.push({ skill, score: overlap });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));

  for (const item of scored) {
    selected.push(item.skill);
    seen.add(item.skill.id);
    if (selected.length >= SELF_IMPROVEMENT_LIMITS.maxPreloadedSkills) break;
  }

  return selected;
}

const REVIEW_SYSTEM_PROMPT = [
  'You are Digby\'s autonomous post-turn self-improvement reviewer.',
  'Inspect the completed turn and decide whether any DURABLE, REUSABLE improvement should be saved.',
  'Return ONLY a single JSON object with the exact shape: {"operations":[...]}.',
  'If nothing truly durable emerged, return {"operations":[]}.',
  '',
  '## Strict Single-Home Routing (ONE lesson = ONE home — NEVER duplicate across stores)',
  '1. "user_profile": {"type":"user_profile","key":"<snake_case_key>","value":"<concise value>"}',
  '   — ONLY for explicit standing user persona/preference facts (e.g. timezone, preferred currency, role). Never duplicate into skills or memory.',
  '2. "memory": {"type":"memory","key":"<snake_case_key>","value":"<concise value>"}',
  '   — ONLY for standing cross-task environment/project facts (ports, conventions, paths). Never duplicate into skills or user_profile.',
  '3. "procedural_learning": {"type":"procedural_learning","key":"<optional_snake_case_key>","rule":"<standing rule >= 8 chars>","trigger":"<when to apply>","scope":"user|project","reason":"<why>"}',
  '   — For concise cross-task workflow/style/formatting rules NOT governed by an existing skill. Rules activate immediately (and can be edited or undone anytime).',
  '4. "skill_create": {"type":"skill_create","name":"<lowercase-hyphen-slug>","description":"<one line>","body":"<markdown instructions>","reason":"<why>","references":{"references/<slug>.md":"<optional markdown>"}}',
  '   — ONLY when a genuinely reusable multi-step procedure emerged and no existing skill covers it.',
  '5. "skill_patch": {"type":"skill_patch","name":"<existing-preloaded-skill-name>","description":"<optional updated one-line description>","body":"<complete updated markdown body>","reason":"<why>"}',
  '   — ONLY for a skill whose FULL body was provided under <preloaded_skills>. Fix misleading instructions in place rather than appending footnotes.',
  '6. "skill_patch_reference": {"type":"skill_patch_reference","name":"<existing-preloaded-skill-name>","path":"references/<slug>.md","content":"<markdown>","reason":"<why>"}',
  '   — ONLY for a skill in <preloaded_skills> when adding or updating a topical supporting reference file.',
  '',
  '## Hard Safety & Restraint Rules',
  '- NEVER save secrets, API keys, tokens, passwords, private URLs, or one-off task chatter.',
  '- NEVER patch a skill that is NOT listed inside <preloaded_skills>.',
  '- At most 3 skill operations and at most 3 memory/profile/procedural operations.',
  '- Return {"operations":[]} for ordinary Q&A, transient errors, or unverified guesses.',
].join('\n');

function buildReviewUserPrompt(opts: {
  userMessage: string;
  assistantReply: string;
  toolNames: ReadonlyArray<string>;
  loadedSkills: ReadonlyArray<string>;
  allSkills: ReadonlyArray<UserSkillSummary>;
  preloadedSkills: ReadonlyArray<PreloadedSkill>;
  ownerWatchTurn: boolean;
}): string {
  const userText = safeRedact(opts.userMessage).replace(/\s+/g, ' ').trim().slice(0, 3_500);
  const assistantText = safeRedact(opts.assistantReply).replace(/\s+/g, ' ').trim().slice(0, 4_500);
  const preloadedNames = new Set(opts.preloadedSkills.map((s) => s.name.toLowerCase()));
  const otherSkills = opts.allSkills.filter((s) => !preloadedNames.has(s.name.toLowerCase()));

  const preloadedBlocks = opts.preloadedSkills.map((s) => {
    const refBlocks = s.references.map(
      (r) =>
        `  <reference path="${r.path}">\n${r.content.slice(0, SELF_IMPROVEMENT_LIMITS.maxPreloadedRefChars)}\n  </reference>`,
    );
    return [
      `<skill name="${s.name}" description="${s.description.replace(/"/g, "'")}">`,
      s.body.slice(0, SELF_IMPROVEMENT_LIMITS.maxPreloadedBodyChars),
      ...(refBlocks.length ? ['<references>', ...refBlocks, '</references>'] : []),
      '</skill>',
    ].join('\n');
  });

  return [
    opts.ownerWatchTurn
      ? 'Context: Completed owner-configured scheduled watch run with tool execution. Focus ONLY on durable workflow/skill/environment lessons — do NOT infer personal user_profile facts from scheduled prompts.'
      : 'Context: Completed interactive adult user turn.',
    opts.toolNames.length ? `Tools executed: ${opts.toolNames.slice(0, 40).join(', ')}` : 'Tools executed: none',
    opts.loadedSkills.length ? `Skills loaded this turn: ${opts.loadedSkills.join(', ')}` : 'Skills loaded this turn: none',
    '',
    '<preloaded_skills>',
    preloadedBlocks.length ? preloadedBlocks.join('\n\n') : '(none)',
    '</preloaded_skills>',
    '',
    '<other_existing_skills_index_only_do_not_patch>',
    otherSkills.length
      ? otherSkills.slice(0, 40).map((s) => `- ${s.name}: ${s.description}`).join('\n')
      : '(none)',
    '</other_existing_skills_index_only_do_not_patch>',
    '',
    '<completed_turn>',
    `USER: ${userText || '(empty)'}`,
    `ASSISTANT: ${assistantText || '(empty)'}`,
    '</completed_turn>',
  ].join('\n');
}

function parseOperationsFromLlmOutput(raw: string): RawOperation[] {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return [];

  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    const list = Array.isArray(parsed?.operations) ? parsed.operations : [];
    const out: RawOperation[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || typeof item.type !== 'string') continue;
      switch (item.type) {
        case 'user_profile':
        case 'memory':
          if (typeof item.key === 'string' && typeof item.value === 'string') {
            out.push({ type: item.type, key: item.key.trim(), value: item.value.trim() });
          }
          break;
        case 'procedural_learning':
          if (typeof item.rule === 'string') {
            out.push({
              type: 'procedural_learning',
              ...(typeof item.key === 'string' && item.key.trim() ? { key: item.key.trim() } : {}),
              rule: item.rule.trim(),
              trigger: typeof item.trigger === 'string' ? item.trigger.trim() : undefined,
              scope: typeof item.scope === 'string' ? item.scope.trim().toLowerCase() : undefined,
              reason: typeof item.reason === 'string' ? item.reason.trim() : undefined,
            });
          }
          break;
        case 'skill_create':
          if (typeof item.name === 'string' && typeof item.description === 'string' && typeof item.body === 'string') {
            const refs =
              item.references && typeof item.references === 'object' && !Array.isArray(item.references)
                ? (item.references as Record<string, string>)
                : undefined;
            out.push({
              type: 'skill_create',
              name: item.name,
              description: item.description,
              body: item.body,
              reason: typeof item.reason === 'string' ? item.reason : undefined,
              ...(refs ? { references: refs } : {}),
            });
          }
          break;
        case 'skill_patch':
          if (typeof item.name === 'string' && typeof item.body === 'string') {
            out.push({
              type: 'skill_patch',
              name: item.name,
              description: typeof item.description === 'string' ? item.description : undefined,
              body: item.body,
              reason: typeof item.reason === 'string' ? item.reason : undefined,
            });
          }
          break;
        case 'skill_patch_reference':
          if (typeof item.name === 'string' && typeof item.path === 'string' && typeof item.content === 'string') {
            out.push({
              type: 'skill_patch_reference',
              name: item.name,
              path: item.path,
              content: item.content,
              reason: typeof item.reason === 'string' ? item.reason : undefined,
            });
          }
          break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

function opFingerprint(op: RawOperation): string {
  const raw =
    op.type === 'user_profile' || op.type === 'memory'
      ? `${op.key} ${op.value}`
      : op.type === 'procedural_learning'
        ? op.rule
        : op.type === 'skill_create' || op.type === 'skill_patch'
          ? `${op.name} ${op.body.slice(0, 140)}`
          : `${op.name} ${op.path} ${op.content.slice(0, 140)}`;
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 140);
}

/**
 * Enforce single-home routing across parsed operations: if a memory/profile
 * update duplicates a procedural/skill lesson, keep the procedural/skill op.
 */
function deduplicateSingleHomeOps(ops: ReadonlyArray<RawOperation>): RawOperation[] {
  const proceduralFingerprints = new Set<string>();
  for (const op of ops) {
    if (
      op.type === 'skill_create' ||
      op.type === 'skill_patch' ||
      op.type === 'skill_patch_reference' ||
      op.type === 'procedural_learning'
    ) {
      const fp = opFingerprint(op);
      if (fp) proceduralFingerprints.add(fp);
      if (op.type === 'procedural_learning') {
        const ruleOnly = op.rule.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 140);
        if (ruleOnly) proceduralFingerprints.add(ruleOnly);
      }
    }
  }

  const out: RawOperation[] = [];
  for (const op of ops) {
    if (op.type === 'memory' || op.type === 'user_profile') {
      const fp = opFingerprint(op);
      const valFp = op.value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 140);
      if (proceduralFingerprints.has(fp) || (valFp && proceduralFingerprints.has(valFp))) {
        continue;
      }
    }
    out.push(op);
  }
  return out;
}

function validateAndScanReferencesInput(
  skillName: string,
  refs: Record<string, string> | undefined,
): { ok: true; entries: Array<{ path: string; content: string }>; map: Record<string, string> | null } | { ok: false } {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) {
    return { ok: true, entries: [], map: null };
  }
  const rawEntries = Object.entries(refs);
  if (rawEntries.length === 0) return { ok: true, entries: [], map: null };
  if (rawEntries.length > SKILL_REFERENCE_LIMITS.maxPerSkill) return { ok: false };

  const entries: Array<{ path: string; content: string }> = [];
  const map: Record<string, string> = {};
  const seen = new Set<string>();

  for (const [rawPath, rawContent] of rawEntries) {
    let normalizedPath: string;
    try {
      normalizedPath = normalizeSkillReferencePath(rawPath);
    } catch {
      return { ok: false };
    }
    if (seen.has(normalizedPath)) continue;
    if (typeof rawContent !== 'string' || rawContent.includes('\u0000')) return { ok: false };
    const normalizedContent = rawContent.replace(/\r\n?/g, '\n');
    if (!normalizedContent.trim()) return { ok: false };
    if (Buffer.byteLength(normalizedContent, 'utf8') > SKILL_REFERENCE_LIMITS.maxBytesPerFile) return { ok: false };
    const scan = scanSkill({ name: skillName, description: normalizedPath, body: normalizedContent });
    if (scan.verdict === 'block' || hasUnsafeAutoApproveFinding(scan)) return { ok: false };
    seen.add(normalizedPath);
    entries.push({ path: normalizedPath, content: normalizedContent });
    map[normalizedPath] = normalizedContent;
  }

  return { ok: true, entries, map: entries.length ? map : null };
}

async function latestRevIdForSkill(
  deps: SelfImprovementDeps,
  userId: string,
  skillName: string,
): Promise<string | undefined> {
  try {
    const list: SkillRevisionRecord[] = await deps.listSkillRevisions(userId, { skillName, limit: 1 });
    return list[0]?.revId;
  } catch {
    return undefined;
  }
}

function raceWithAbortSignal<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.resolve({ aborted: true });
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<{ aborted: true }>((resolve) => {
    onAbort = () => resolve({ aborted: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([
    work.then((value) => ({ aborted: false as const, value })),
    abortPromise,
  ]).then(
    (res) => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      if (res.aborted) work.catch(() => {});
      return res;
    },
    (err) => {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      throw err;
    },
  );
}

/**
 * Execute one bounded, preemptible autonomous self-improvement review pass.
 * Never throws (fail-open).
 */
export async function runSelfImprovementReview(
  input: SelfImprovementReviewInput,
  depOverrides?: Partial<SelfImprovementDeps>,
): Promise<SelfImprovementReviewResult> {
  const deps = resolveDeps(depOverrides);

  // ── 1. Strict Privacy & Tenancy Gates (fail-closed) ──────────────────────
  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
  const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
  if (!userId || !chatId) {
    return { status: 'skipped', triggerReason: 'missing_identity', actions: [] };
  }
  if (userId === 'anonymous' || chatId.startsWith('anon-')) {
    return { status: 'skipped', triggerReason: 'anonymous', actions: [] };
  }
  if (input.ghostMode === true) {
    return { status: 'skipped', triggerReason: 'ghost_chat', actions: [] };
  }
  if (input.isChild === true) {
    return { status: 'skipped', triggerReason: 'child_account', actions: [] };
  }
  if (input.sharedParticipantTurn === true) {
    return { status: 'skipped', triggerReason: 'shared_participant', actions: [] };
  }
  if (input.readsUserMemory === false) {
    return { status: 'skipped', triggerReason: 'memory_restricted', actions: [] };
  }
  if (input.untrustedExternalOrigin === true) {
    return { status: 'skipped', triggerReason: 'untrusted_external', actions: [] };
  }

  try {
    if (input.isChild !== false && (await deps.isUserChild(userId))) {
      return { status: 'skipped', triggerReason: 'child_account', actions: [] };
    }

    // ── 2. Per-chat turn state & trigger gate ──────────────────────────────
    const state = await deps.getChatState(chatId);
    const prevTurns = state?.turnCount ?? 0;
    const lastReviewedTurn = state?.lastReviewedTurn ?? 0;
    const currentTurnCount =
      typeof input.turnCount === 'number' && Number.isFinite(input.turnCount) && input.turnCount > 0
        ? Math.floor(input.turnCount)
        : prevTurns + 1;

    const rawToolNames = (input.toolNames ?? []).map((t) => String(t ?? '').trim()).filter(Boolean);
    const workToolCount = rawToolNames.filter((t) => !NON_WORK_TOOLS.has(t)).length;
    const userCorrectionDetected =
      typeof input.userCorrectionDetected === 'boolean'
        ? input.userCorrectionDetected
        : !input.unattended && detectCorrectionProceduralCandidate(input.userMessage) !== null;

    const triggerDecision = shouldTriggerBackgroundReview({
      ghostMode: input.ghostMode,
      isChild: input.isChild,
      unattended: input.unattended,
      ownerWatchTurn: input.ownerWatchTurn,
      turnCount: currentTurnCount,
      lastReviewedTurn,
      toolCallsInTurn: workToolCount,
      userCorrectionDetected,
    });

    if (!triggerDecision.trigger) {
      if (currentTurnCount > prevTurns) {
        await deps.saveChatState(chatId, {
          turnCount: currentTurnCount,
          lastReviewedTurn,
          ...(state?.lastReviewedAt ? { lastReviewedAt: state.lastReviewedAt } : {}),
        });
      }
      return { status: 'skipped', triggerReason: triggerDecision.reason, actions: [] };
    }

    // ── 3. Read-before-patch pre-loading (up to 3 relevant/loaded skills) ──
    const allSkills = await deps.listUserSkills(userId).catch(() => [] as UserSkillSummary[]);
    const existingByName = new Map<string, UserSkillSummary>(
      allSkills.map((s) => [s.name.toLowerCase(), s]),
    );
    const loadedSkills = [...new Set((input.loadedSkills ?? []).map((s) => String(s ?? '').trim().toLowerCase()).filter(Boolean))];
    const turnCorpus = `${input.userMessage}\n${input.assistantReply}\n${rawToolNames.join(' ')}`;
    const toPreload = selectSkillsToPreload(allSkills, loadedSkills, turnCorpus);

    const readSkillMap = new Map<string, PreloadedSkill>();
    const preloadedResults = await Promise.all(
      toPreload.map(async (summary): Promise<PreloadedSkill | null> => {
        try {
          const [full, refs] = await Promise.all([
            deps.getUserSkill(userId, summary.id),
            deps.listUserSkillReferences(userId, summary.id).catch(() => [] as SkillReferenceRecord[]),
          ]);
          return {
            id: full.id,
            name: full.name,
            description: full.description,
            body: full.body,
            references: refs,
          };
        } catch {
          // Skill may have been deleted concurrently; skip from read set.
          return null;
        }
      }),
    );
    for (const item of preloadedResults) {
      if (item) readSkillMap.set(item.name.toLowerCase(), item);
    }

    const userPrompt = buildReviewUserPrompt({
      userMessage: input.userMessage,
      assistantReply: input.assistantReply,
      toolNames: rawToolNames,
      loadedSkills,
      allSkills,
      preloadedSkills: [...readSkillMap.values()],
      ownerWatchTurn: input.ownerWatchTurn === true && input.unattended === true,
    });

    // ── 4 & 5. Preemptible bounded LLM review + validated mutations ────────
    // Running Step 5 inside the preemptible review slot keeps `signal` live
    // across every mutation so `cancelForLiveTurn(chatId)` can abort promptly
    // during both the LLM wait and any subsequent skill/memory write.
    let aborted = false;
    const now = input.now ?? new Date();
    const actions: SelfImprovementActionReceipt[] = [];

    const bgRun = await deps.runPreemptibleBackgroundReview({
      chatId,
      prompt: userPrompt,
      maxIterations: 1,
      maxInputTokens: SELF_IMPROVEMENT_LIMITS.maxInputTokens,
      maxOutputTokens: SELF_IMPROVEMENT_LIMITS.maxOutputTokens,
      executeStep: async ({ prompt, signal, remainingOutputTokens }) => {
        if (signal.aborted) {
          aborted = true;
          return { done: true, inputTokens: 0, outputTokens: 0, actions: [] };
        }
        const replyRace = await raceWithAbortSignal(
          deps.utilityChat(
            [
              { role: 'system', content: REVIEW_SYSTEM_PROMPT },
              { role: 'user', content: prompt },
            ],
            {
              maxTokens: Math.max(128, Math.min(SELF_IMPROVEMENT_LIMITS.maxOutputTokens, remainingOutputTokens)),
              temperature: 0.1,
              timeout: 25_000,
            },
          ),
          signal,
        );
        if (replyRace.aborted || signal.aborted) {
          aborted = true;
          return { done: true, inputTokens: Math.ceil(prompt.length / 4), outputTokens: 0, actions: [] };
        }
        const reply = replyRace.value;
        const proposedOps = deduplicateSingleHomeOps(parseOperationsFromLlmOutput(reply));

        // ── 5. Apply validated operations under strict caps ────────────────
        let skillMutations = 0;
        let memoryUpdates = 0;
        let hasUserProfileReceipt = false;
        let hasMemoryReceipt = false;

        for (const op of proposedOps) {
          if (signal.aborted) {
            aborted = true;
            return {
              done: true,
              inputTokens: Math.ceil((REVIEW_SYSTEM_PROMPT.length + prompt.length) / 4),
              outputTokens: Math.ceil(reply.length / 4),
              actions: [],
            };
          }
          try {
            if (op.type === 'user_profile') {
              if (memoryUpdates >= SELF_IMPROVEMENT_LIMITS.maxMemoryUpdatesPerPass) continue;
              if (input.unattended === true) continue; // never infer user profile facts from unattended watch prompts
              const key = op.key.trim().slice(0, 64);
              const value = op.value.trim().slice(0, 300);
              if (!key || !value || containsSecret(`${key} ${value}`)) continue;
              const outcome = await deps.applyFlatFactProposal(
                userId,
                { add: { [key]: value }, remove: [], reject: [], llmMs: 0, budgetTokens: 0 },
                input.userMessage,
                'turn',
                chatId,
              );
              if (outcome === 'changed') {
                memoryUpdates += 1;
                if (!hasUserProfileReceipt) {
                  hasUserProfileReceipt = true;
                  actions.push({
                    kind: 'user_profile',
                    label: formatSelfImprovementActionLabel({ kind: 'user_profile' }),
                  });
                }
              }
              continue;
            }

            if (op.type === 'memory') {
              if (memoryUpdates >= SELF_IMPROVEMENT_LIMITS.maxMemoryUpdatesPerPass) continue;
              if (input.unattended === true) continue; // never write unattended scheduled-watch observations directly into personal UserMemory
              const key = op.key.trim().slice(0, 64);
              const value = op.value.trim().slice(0, 300);
              if (!key || !value || containsSecret(`${key} ${value}`)) continue;
              const outcome = await deps.applyFlatFactProposal(
                userId,
                { add: { [key]: value }, remove: [], reject: [], llmMs: 0, budgetTokens: 0 },
                input.userMessage,
                'turn',
                chatId,
              );
              if (outcome === 'changed') {
                memoryUpdates += 1;
                if (!hasMemoryReceipt) {
                  hasMemoryReceipt = true;
                  actions.push({
                    kind: 'memory',
                    label: formatSelfImprovementActionLabel({ kind: 'memory' }),
                  });
                }
              }
              continue;
            }

            if (op.type === 'procedural_learning') {
              if (memoryUpdates >= SELF_IMPROVEMENT_LIMITS.maxMemoryUpdatesPerPass) continue;
              const rule = op.rule.trim();
              const triggerText = op.trigger?.trim() || 'workflow convention';
              if (rule.length < 8 || containsSecret(`${triggerText} ${rule}`)) continue;
              const procScan = scanSkill({
                name: op.key?.trim() || 'procedural-learning',
                description: triggerText,
                body: rule,
              });
              if (procScan.verdict === 'block' || hasUnsafeAutoApproveFinding(procScan)) continue;
              // Scope containment + project ownership verification (prevents writing
              // project rules a non-owner member cannot Undo via Memory Studio):
              let scopeType: ProceduralScopeType =
                op.scope === 'project' && input.projectId ? 'project' : 'user';
              if (scopeType === 'project' && input.projectId) {
                const canWriteProj = await (deps.canWriteProjectScope ?? defaultCanWriteProjectScope)(
                  userId,
                  input.projectId,
                ).catch(() => false);
                if (!canWriteProj) {
                  if (input.unattended === true) continue;
                  scopeType = 'user';
                }
              }
              const scopeId = scopeType === 'project' ? input.projectId! : userId;
              // Interactive human turns auto-approve immediately; unattended scheduled
              // watch runs degrade to propose-only (matching memory-tools invariant).
              const autoApprove = input.unattended !== true;
              const res = await deps.upsertProceduralLearning({
                scopeType,
                scopeId,
                ...(op.key ? { key: op.key } : {}),
                trigger: triggerText,
                rule,
                source: 'correction_auto',
                sourceChatId: chatId,
                actorUserId: userId,
                autoApprove,
              });
              if (res.ok && !res.deduplicated) {
                memoryUpdates += 1;
                const reason = sanitizeReason(op.reason);
                actions.push({
                  kind: 'procedural_learning',
                  label: formatSelfImprovementActionLabel({ kind: 'procedural_learning' }),
                  ...(res.learning.status === 'approved'
                    ? {
                        learningId: res.learning.id,
                        learningScopeType: scopeType,
                        learningScopeId: scopeId,
                      }
                    : {}),
                  ...(reason ? { reason } : {}),
                });
              }
              continue;
            }

            if (op.type === 'skill_create') {
              if (skillMutations >= SELF_IMPROVEMENT_LIMITS.maxSkillMutationsPerPass) continue;
              const name = String(op.name ?? '').trim().toLowerCase().replace(/\s+/g, '-');
              const description = foldLine(String(op.description ?? ''));
              const body = String(op.body ?? '').replace(/\r\n?/g, '\n').trim();
              if (!SKILL_NAME_RE.test(name)) continue;
              if (!description || description.length > SKILL_LIMITS.descriptionMax || description.includes('\u0000')) continue;
              if (!body || body.includes('\u0000') || Buffer.byteLength(body, 'utf8') > SKILL_LIMITS.fileMaxBytes) continue;
              if (existingByName.has(name)) continue; // never overwrite via create

              // Strict fail-closed scan on main skill body
              const scan = scanSkill({ name, description, body });
              if (scan.verdict === 'block' || hasUnsafeAutoApproveFinding(scan)) continue;

              // Validate & scan optional attached references fail-closed
              const validatedRefs = validateAndScanReferencesInput(name, op.references);
              if (!validatedRefs.ok) continue;

              const reason = sanitizeReason(op.reason) ?? 'Created by post-turn review';
              const created = await deps.createUserSkill(
                userId,
                { name, description, body },
                { source: 'background_review', reason, references: validatedRefs.map },
              );

              const savedRefs: SkillReferenceRecord[] = [];
              for (const ref of validatedRefs.entries) {
                if (signal.aborted) break;
                const savedRef = await deps.upsertUserSkillReference(
                  userId,
                  created.id,
                  created.name,
                  ref.path,
                  ref.content,
                );
                savedRefs.push(savedRef);
              }

              const revId = await latestRevIdForSkill(deps, userId, created.name);
              existingByName.set(created.name.toLowerCase(), created);
              readSkillMap.set(created.name.toLowerCase(), {
                id: created.id,
                name: created.name,
                description: created.description,
                body: created.body,
                references: savedRefs,
              });
              skillMutations += 1;
              actions.push({
                kind: 'skill_created',
                label: formatSelfImprovementActionLabel({ kind: 'skill_created', skillName: created.name }),
                skillName: created.name,
                skillId: created.id,
                ...(revId ? { revId } : {}),
                reason,
              });
              continue;
            }

            if (op.type === 'skill_patch') {
              if (skillMutations >= SELF_IMPROVEMENT_LIMITS.maxSkillMutationsPerPass) continue;
              const name = String(op.name ?? '').trim().toLowerCase();
              // Strict read-before-patch invariant: skill MUST have been pre-loaded in full.
              const existing = readSkillMap.get(name);
              if (!existing) continue;

              const nextBody = String(op.body ?? '').replace(/\r\n?/g, '\n').trim();
              const nextDescription =
                typeof op.description === 'string' && op.description.trim()
                  ? foldLine(op.description)
                  : undefined;
              if (!nextBody || nextBody.includes('\u0000') || Buffer.byteLength(nextBody, 'utf8') > SKILL_LIMITS.fileMaxBytes) continue;
              if (nextDescription && (nextDescription.length > SKILL_LIMITS.descriptionMax || nextDescription.includes('\u0000'))) continue;
              if (nextBody === existing.body && (!nextDescription || nextDescription === existing.description)) continue;

              // Strict fail-closed scan on patched body
              const scan = scanSkill({
                name: existing.name,
                description: nextDescription ?? existing.description,
                body: nextBody,
              });
              if (scan.verdict === 'block' || hasUnsafeAutoApproveFinding(scan)) continue;

              const reason = sanitizeReason(op.reason) ?? 'Patched by post-turn review';
              const updated = await deps.updateUserSkill(
                userId,
                existing.id,
                {
                  body: nextBody,
                  ...(nextDescription && nextDescription !== existing.description ? { description: nextDescription } : {}),
                },
                { source: 'background_review', reason },
              );

              const revId = await latestRevIdForSkill(deps, userId, updated.name);
              existing.body = updated.body;
              existing.description = updated.description;
              skillMutations += 1;
              actions.push({
                kind: 'skill_patched',
                label: formatSelfImprovementActionLabel({ kind: 'skill_patched', skillName: updated.name }),
                skillName: updated.name,
                skillId: updated.id,
                ...(revId ? { revId } : {}),
                reason,
              });
              continue;
            }

            if (op.type === 'skill_patch_reference') {
              if (skillMutations >= SELF_IMPROVEMENT_LIMITS.maxSkillMutationsPerPass) continue;
              const name = String(op.name ?? '').trim().toLowerCase();
              // Strict read-before-patch invariant: skill MUST exist and have been pre-loaded.
              const existing = readSkillMap.get(name);
              if (!existing) continue;

              let normalizedPath: string;
              try {
                normalizedPath = normalizeSkillReferencePath(op.path);
              } catch {
                continue;
              }
              const nextContent = String(op.content ?? '').replace(/\r\n?/g, '\n');
              if (
                !nextContent.trim() ||
                nextContent.includes('\u0000') ||
                Buffer.byteLength(nextContent, 'utf8') > SKILL_REFERENCE_LIMITS.maxBytesPerFile
              ) {
                continue;
              }

              // Strict fail-closed scan on reference content
              const scan = scanSkill({ name: existing.name, description: normalizedPath, body: nextContent });
              if (scan.verdict === 'block' || hasUnsafeAutoApproveFinding(scan)) continue;

              const previousRefs = toReferenceMap(existing.references);
              if (previousRefs?.[normalizedPath] === nextContent) continue;

              const savedRef = await deps.upsertUserSkillReference(
                userId,
                existing.id,
                existing.name,
                normalizedPath,
                nextContent,
              );
              const nextRefsList = [
                ...existing.references.filter((r) => r.path !== normalizedPath),
                savedRef,
              ].sort((a, b) => a.path.localeCompare(b.path));
              const nextRefs = toReferenceMap(nextRefsList);

              const reason = sanitizeReason(op.reason) ?? `Updated reference ${normalizedPath}`;
              const rev = await deps.recordSkillRevision({
                userId,
                skillName: existing.name,
                skillId: existing.id,
                previousDescription: existing.description,
                nextDescription: existing.description,
                previousBody: existing.body,
                nextBody: existing.body,
                previousReferences: previousRefs,
                references: nextRefs,
                reason,
                source: 'background_review',
                now,
              });

              existing.references = nextRefsList;
              skillMutations += 1;
              actions.push({
                kind: 'skill_reference_patched',
                label: formatSelfImprovementActionLabel({
                  kind: 'skill_reference_patched',
                  skillName: existing.name,
                  referencePath: normalizedPath,
                }),
                skillName: existing.name,
                skillId: existing.id,
                referencePath: normalizedPath,
                revId: rev.revId,
                reason,
              });
            }
          } catch (opErr: any) {
            logger.warn(`self-improvement: skipped ${op.type} op (non-fatal): ${opErr?.message ?? opErr}`);
          }
        }

        return {
          done: true,
          inputTokens: Math.ceil((REVIEW_SYSTEM_PROMPT.length + prompt.length) / 4),
          outputTokens: Math.ceil(reply.length / 4),
          actions: [],
        };
      },
    });

    if (aborted || bgRun.status === 'aborted') {
      return { status: 'aborted', triggerReason: bgRun.reason ?? 'aborted', actions: [] };
    }
    if (bgRun.status === 'skipped') {
      return { status: 'skipped', triggerReason: bgRun.reason ?? 'already_running', actions: [] };
    }
    if (bgRun.status === 'error') {
      return { status: 'error', error: bgRun.error, actions: [] };
    }

    // Always advance per-chat review watermark once a review pass finishes.
    await deps.saveChatState(chatId, {
      turnCount: Math.max(prevTurns, currentTurnCount),
      lastReviewedTurn: currentTurnCount,
      lastReviewedAt: now.toISOString(),
    });

    // Skip message persistence & notifications completely when nothing changed.
    if (actions.length === 0) {
      return { status: 'completed', triggerReason: triggerDecision.reason, actions: [] };
    }

    const entry: SelfImprovementReviewEntry = {
      id: `sir_${crypto.randomBytes(6).toString('hex')}`,
      at: now.toISOString(),
      actions,
    };

    if (input.assistantMessageId) {
      try {
        await deps.appendReviewToMessage(chatId, input.assistantMessageId, entry);
      } catch (persistErr: any) {
        logger.warn(`self-improvement: failed to attach review receipts to message ${input.assistantMessageId} (non-fatal): ${persistErr?.message ?? persistErr}`);
      }
    }

    try {
      deps.publishChatListEvent(userId, { kind: 'chat.message', chatId });
    } catch {
      // best-effort notice
    }

    return {
      status: 'completed',
      triggerReason: triggerDecision.reason,
      actions,
      entry,
    };
  } catch (err: any) {
    logger.warn(`self-improvement: review failed for chat ${chatId} (fail-open): ${err?.message ?? err}`);
    return { status: 'error', actions: [], error: String(err?.message ?? err).slice(0, 200) };
  }
}

/**
 * Fire-and-forget post-turn scheduler: never throws and never stalls foreground turns.
 */
export function scheduleSelfImprovementReview(
  input: SelfImprovementReviewInput,
  depOverrides?: Partial<SelfImprovementDeps>,
): void {
  void runSelfImprovementReview(input, depOverrides).catch((err: any) => {
    logger.warn(`self-improvement: scheduled review error (fail-open): ${err?.message ?? err}`);
  });
}
