/**
 * AGT-8 × ENG-17 — synced work content never reaches a training trajectory.
 *
 * Notes (CHAT-15) redact their tool steps and keep the run. Synced work files
 * are other people's documents under THEIR organisation's sharing rules, so a
 * redaction is not enough: the answer itself quotes them. A run whose steps —
 * its own or the history it carried — include a search_work_files call or
 * result is left out of the export ENTIRELY (exclusion reason `work_files`).
 *
 * Pure leaf: no imports. trajectory-builder.ts applies it before a line is built.
 */

export const WORK_FILES_TOOL_NAMES_FOR_EXPORT: ReadonlySet<string> = new Set(['search_work_files']);

interface StepLike {
  type: string;
  name?: string;
  toolCalls?: Array<{ name?: string }>;
}

/** Does any step (history included) touch synced work files? */
export function runTouchesWorkFiles(steps: readonly StepLike[]): boolean {
  for (const s of steps) {
    if (s.type === 'tool_result' && s.name && WORK_FILES_TOOL_NAMES_FOR_EXPORT.has(s.name)) return true;
    if (s.type === 'assistant' && Array.isArray(s.toolCalls) && s.toolCalls.some((tc) => !!tc?.name && WORK_FILES_TOOL_NAMES_FOR_EXPORT.has(tc.name))) return true;
  }
  return false;
}
