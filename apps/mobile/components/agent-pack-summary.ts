import type { Translator } from '../lib/i18n';
import { packSummaryLines, type AgentPackImportSummary } from '../lib/agent-packs';

/** One plain-text block for an Alert body: the import/clone summary lines, in the agents catalog. */
export function packSummaryText(t: Translator<'agents'>, imported: AgentPackImportSummary, warnings: string[] = []): string {
  return packSummaryLines(imported, warnings)
    .map((line) => t(line.key, line.params))
    .join('\n');
}
