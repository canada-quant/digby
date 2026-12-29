/**
 * `/learn` Chat Slash Command (Wave 1B · B5a).
 *
 * Parses `/learn [optional title or instructions]` sent in a chat, pulls recent
 * turns from the chat when needed, delegates to `captureLearnSkill`
 * (`skill-roi.service.ts` — which scrubs secrets via `redactInboundSecrets` and
 * runs `skill-scan.ts` safety checks), saves the skill draft, and formats a
 * concise, clean human-facing confirmation (never leaking raw UUIDs, internal
 * IDs, or harness narration).
 *
 * Strictly adult-only: guest sessions, child accounts, and ghost chats receive
 * a clear, graceful message without mutating storage.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { PROCEDURAL_LIMITS, sanitizeLearningText } from '../memory/procedural-learnings.service';
import { redactInboundSecrets } from '../platform/secret-scan';
import {
  SKILL_ROI_LIMITS,
  captureLearnSkill,
  type CaptureLearningResult,
} from './skill-roi.service';
import { SkillScanError } from './skill-scan-records';

export interface LearnChatTurn {
  role: string;
  content: string;
}

export interface ParsedLearnSlashCommand {
  rawArgs: string;
}

export interface ExecuteLearnSlashInput {
  userId?: string | null;
  isChild?: boolean;
  ghostMode?: boolean;
  chatId?: string | null;
  chatTitle?: string | null;
  rawMessage: string;
  /** Optional pre-loaded chronological turns (used in tests or callers that already read history). */
  recentTurns?: ReadonlyArray<LearnChatTurn>;
  now?: Date;
}

export interface ExecuteLearnSlashResult {
  ok: boolean;
  reply: string;
  captured?: CaptureLearningResult;
  reason?: 'not_learn' | 'guest' | 'child' | 'ghost' | 'empty_context' | 'scan_blocked' | 'error';
}

const LEARN_SLASH_RE = /^\/learn(?:\s+([\s\S]*))?$/i;
const PLACEHOLDER_TITLES = new Set(['new chat', 'untitled', 'untitled chat', 'chat', 'digby']);
const RECENT_TURNS_LIMIT = 12;

/**
 * Detect whether a user message invokes `/learn` at the start of the message.
 * Never matches `/learning`, `/learn-more`, or `/learn` mid-sentence. Pure.
 */
export function parseLearnSlashCommand(raw: string): ParsedLearnSlashCommand | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const match = LEARN_SLASH_RE.exec(trimmed);
  if (!match) return null;
  return { rawArgs: (match[1] ?? '').trim() };
}

function deriveShortTitle(text: string, fallback = 'Saved workflow'): string {
  const cleaned = sanitizeLearningText(text, SKILL_ROI_LIMITS.titleMaxChars)
    .replace(/^[-*•#\d.)\s]+/, '')
    .trim();
  if (!cleaned) return fallback;
  // Take the first sentence/clause and bound cleanly to <= 64 chars at a word boundary.
  const firstClause = cleaned.split(/(?:[.!?\n]|(?:\s+[—–-]\s+))/)[0]?.trim() || cleaned;
  const maxLen = 64;
  if (firstClause.length <= maxLen) return firstClause;
  const cut = firstClause.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= 20 ? cut.slice(0, lastSpace) : cut).trim();
}

function isUsefulChatTitle(title: string | null | undefined): boolean {
  const t = String(title ?? '').trim();
  if (t.length < 3) return false;
  return !PLACEHOLDER_TITLES.has(t.toLowerCase());
}

/**
 * Distill recent chronological chat turns into a compact, secret-scrubbed
 * reusable workflow instruction. Pure.
 */
function distillWorkflowFromTurns(
  turns: ReadonlyArray<LearnChatTurn>,
  maxChars: number = PROCEDURAL_LIMITS.ruleMaxChars,
): { summary: string; latestUserGoal: string; secretsRedacted: boolean } | null {
  let secretsRedacted = false;
  const relevant = turns
    .filter((t) => (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string')
    .map((t) => {
      const redacted = redactInboundSecrets(t.content);
      if (redacted !== t.content) secretsRedacted = true;
      return {
        role: t.role,
        content: redacted.trim(),
      };
    })
    .filter((t) => t.content.length >= 4 && !parseLearnSlashCommand(t.content));

  if (!relevant.length) return null;

  const recent = relevant.slice(-6);
  const lastUser = [...recent].reverse().find((t) => t.role === 'user')?.content ?? '';
  const lastAssistant = [...recent].reverse().find((t) => t.role === 'assistant')?.content ?? '';

  const sections: string[] = [];
  if (lastUser) {
    const goal = sanitizeLearningText(lastUser, 400);
    if (goal) sections.push(`When asked to: ${goal}`);
  }
  if (lastAssistant) {
    const steps = sanitizeLearningText(lastAssistant, Math.max(400, maxChars - 500));
    if (steps) sections.push(`Follow this workflow: ${steps}`);
  }
  if (!sections.length) {
    const combined = sanitizeLearningText(recent.map((t) => t.content).join(' '), maxChars);
    if (combined.length < 8) return null;
    return { summary: combined, latestUserGoal: combined, secretsRedacted };
  }

  const summary = sanitizeLearningText(sections.join(' '), maxChars);
  if (summary.length < 8) return null;
  return { summary, latestUserGoal: lastUser || lastAssistant, secretsRedacted };
}

/**
 * Derive `{ title, instruction, triggerHint, secretsRedacted }` from `/learn`
 * arguments + recent conversation turns. Redacts secrets BEFORE title/key
 * derivation. Pure.
 */
export function buildLearnDraftFromTurns(
  rawArgs: string,
  recentTurns: ReadonlyArray<LearnChatTurn>,
  chatTitle?: string | null,
): { title: string; instruction: string; triggerHint: string; secretsRedacted: boolean } | null {
  const rawArgsStr = String(rawArgs ?? '');
  const scrubbedArgsRaw = redactInboundSecrets(rawArgsStr);
  const argsRedacted = scrubbedArgsRaw !== rawArgsStr;
  const scrubbedArgs = scrubbedArgsRaw.trim();
  const distilled = distillWorkflowFromTurns(recentTurns);

  // 1. Explicit "Title: instruction" / "Title — instruction" / multiline "Title\ninstruction"
  if (scrubbedArgs) {
    const multilineIdx = scrubbedArgs.indexOf('\n');
    if (multilineIdx > 0) {
      const firstLine = scrubbedArgs.slice(0, multilineIdx).trim();
      const rest = scrubbedArgs.slice(multilineIdx + 1).trim();
      if (firstLine.length >= 2 && firstLine.length <= 80 && rest.length >= 8) {
        const title = sanitizeLearningText(firstLine, SKILL_ROI_LIMITS.titleMaxChars);
        return {
          title,
          instruction: rest,
          triggerHint: title,
          secretsRedacted: argsRedacted,
        };
      }
    }

    const sepMatch = /^([^:\n—–]{2,80}?)\s*(?::|—|–|\s-\s)\s*([\s\S]{8,})$/.exec(scrubbedArgs);
    if (sepMatch) {
      const title = sanitizeLearningText(sepMatch[1], SKILL_ROI_LIMITS.titleMaxChars);
      const instruction = sepMatch[2].trim();
      if (title && instruction.length >= 8) {
        return {
          title,
          instruction,
          triggerHint: title,
          secretsRedacted: argsRedacted,
        };
      }
    }

    // 2. Long free-form instructions without separator -> derive concise title
    const wordCount = scrubbedArgs.split(/\s+/).filter(Boolean).length;
    if (scrubbedArgs.length >= 60 || wordCount >= 10) {
      const title = deriveShortTitle(
        scrubbedArgs,
        isUsefulChatTitle(chatTitle) ? sanitizeLearningText(chatTitle!, 64) : 'Saved workflow',
      );
      return {
        title,
        instruction: scrubbedArgs,
        triggerHint: title,
        secretsRedacted: argsRedacted,
      };
    }

    // 3. Short title + recent chat turns -> title from args, workflow steps from turns
    if (distilled) {
      const title = sanitizeLearningText(scrubbedArgs, SKILL_ROI_LIMITS.titleMaxChars);
      return {
        title,
        instruction: distilled.summary,
        triggerHint: title,
        secretsRedacted: argsRedacted || distilled.secretsRedacted,
      };
    }

    return null;
  }

  // 4. Bare `/learn` -> derive both title and instructions from recent chat turns
  if (!distilled) return null;
  const rawChatTitle = isUsefulChatTitle(chatTitle) ? String(chatTitle) : '';
  const scrubbedChatTitle = rawChatTitle ? redactInboundSecrets(rawChatTitle) : '';
  const titleRedacted = scrubbedChatTitle !== rawChatTitle;
  const title = scrubbedChatTitle
    ? deriveShortTitle(scrubbedChatTitle)
    : deriveShortTitle(distilled.latestUserGoal);
  return {
    title,
    instruction: distilled.summary,
    triggerHint: title,
    secretsRedacted: titleRedacted || distilled.secretsRedacted,
  };
}

/**
 * Format a clean, concise human-facing confirmation for `/learn`.
 * Never includes raw UUIDs, internal `lrn_` identifiers, or harness logs. Pure.
 */
export function formatLearnConfirmation(captured: CaptureLearningResult): string {
  const isActive = captured.status === 'approved';
  const parts: string[] = [
    isActive
      ? `Saved and activated **${captured.title}**.`
      : `Saved skill draft **${captured.title}**.`,
  ];
  if (captured.secretsRedacted) {
    parts.push('Sensitive credentials were automatically scrubbed before saving.');
  }
  if (captured.scan?.verdict === 'warn') {
    parts.push('The safety scan noted a warning worth double-checking.');
  }
  parts.push(
    isActive
      ? 'Edit, roll back, or turn it off anytime in Account → Skills or Account → Memory → Learnings.'
      : 'Review, edit, or activate it anytime in Account → Skills.',
  );
  return parts.join(' ');
}

/**
 * Execute a `/learn` slash command end-to-end for a chat turn.
 * Never throws; returns a clean human-facing reply for every outcome.
 */
export async function executeLearnSlashCommand(
  input: ExecuteLearnSlashInput,
): Promise<ExecuteLearnSlashResult> {
  const parsed = parseLearnSlashCommand(input.rawMessage);
  if (!parsed) {
    return { ok: false, reason: 'not_learn', reply: '' };
  }

  if (!input.userId) {
    return {
      ok: false,
      reason: 'guest',
      reply:
        "Sign in to save reusable skills with `/learn` — guest sessions don't keep a personal skill library.",
    };
  }

  if (input.isChild) {
    return {
      ok: false,
      reason: 'child',
      reply: '`/learn` is not available on child accounts.',
    };
  }

  if (input.ghostMode) {
    return {
      ok: false,
      reason: 'ghost',
      reply:
        "Ghost chats don't save learnings or skills — switch to a regular chat to capture a workflow with `/learn`.",
    };
  }

  let turns: ReadonlyArray<LearnChatTurn> = input.recentTurns ?? [];
  if (!input.recentTurns && input.chatId && typeof prisma?.crossModelMessage?.findMany === 'function') {
    try {
      const rows = await prisma.crossModelMessage.findMany({
        where: { chatId: input.chatId },
        orderBy: { createdAt: 'desc' },
        take: RECENT_TURNS_LIMIT,
        select: { role: true, content: true },
      });
      turns = rows
        .slice()
        .reverse()
        .map((r) => ({ role: String(r.role), content: String(r.content ?? '') }));
    } catch {
      turns = [];
    }
  }

  const draft = buildLearnDraftFromTurns(parsed.rawArgs, turns, input.chatTitle);
  if (!draft) {
    return {
      ok: false,
      reason: 'empty_context',
      reply:
        'There is no workflow in this chat to save yet. Try `/learn Title: steps to follow` or run `/learn` right after finishing a workflow you want Digby to reuse.',
    };
  }

  try {
    const captured = await captureLearnSkill({
      userId: input.userId,
      title: draft.title,
      instruction: draft.instruction,
      triggerHint: draft.triggerHint,
      sourceChatId: input.chatId ?? null,
      now: input.now,
    });
    const combined: CaptureLearningResult = {
      ...captured,
      secretsRedacted: captured.secretsRedacted || draft.secretsRedacted,
    };

    return {
      ok: true,
      captured: combined,
      reply: formatLearnConfirmation(combined),
    };
  } catch (err: unknown) {
    if (err instanceof SkillScanError) {
      return {
        ok: false,
        reason: 'scan_blocked',
        reply:
          "I couldn't save that as a skill because the safety scan flagged a blocking issue (such as an exposed credential or hidden control characters). Remove any sensitive values and try `/learn` again.",
      };
    }
    if (err instanceof AppError && err.statusCode === 400) {
      return {
        ok: false,
        reason: 'error',
        reply: `Couldn't save that skill draft: ${err.message}`,
      };
    }
    return {
      ok: false,
      reason: 'error',
      reply: "I couldn't save that skill draft right now. Please try `/learn` again in a moment.",
    };
  }
}
