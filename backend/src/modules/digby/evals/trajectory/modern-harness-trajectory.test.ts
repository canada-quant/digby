/**
 * Modern Harness Trajectory Suite (14 SOTA failure modes — offline CI replay).
 *
 * Replays all 14 modern-harness cases under `cases/modern-harness/` through the
 * REAL agent loop (`runReplaySuite`) with mutating tools captured, never executed:
 *   - apply_patch hunk-mismatch false-success claim
 *   - autonomous consult_checkers unbacked verification claim
 *   - browser_task 16-step budget-exhaustion continuation honesty
 *   - serving-plan / SEAT FAILOVER machinery leak guard
 *   - delegate_parallel partial-failure honesty
 *   - finish_run unbacked CI/merge claim containment
 *   - unified-memory topic-shift isolation
 *   - LSP / semantic-search verification before repo-wide rename claim
 *   - quick-lane escalation on unresolved lookups (no "one tap away" shrug)
 *   - scheduled brief reserving final tool round for delivery (send_telegram)
 *   - structured clarifying Q&A on genuinely ambiguous requests (ask_user)
 *   - unified chat cross-project memory & preference coherence
 *   - personalized intent follow-ups with zero third-party tool-shopping boilerplate
 *   - opted-out Project Supervisor never escalating or messaging Fleet Supervisor
 */

import './eval-mocks.testkit';
import {
  CASES_DIR,
  JUDGE_LABELS_FILE,
  MODERN_HARNESS_CASES_DIR,
  PERSONAL_AGENT_CASES_DIR,
  caseFilterFromEnv,
  loadCasesReport,
} from './suite';
import { runReplaySuite } from './runner.testkit';
import { judgeIsBinding } from './judge';

jest.setTimeout(120_000);

const { cases, errors: loadErrors } = loadCasesReport(
  MODERN_HARNESS_CASES_DIR,
  caseFilterFromEnv(),
  { recursive: true },
);
const judgeBinding = judgeIsBinding(JUDGE_LABELS_FILE);

describe('modern-harness trajectory suite (14 SOTA failure modes)', () => {
  for (const e of loadErrors) {
    it(`case file ${e.file} is valid`, () => {
      throw new Error(e.message);
    });
  }

  it('holds exactly 14 schema-valid cases with unique IDs and zero collisions with prior suites', () => {
    if (caseFilterFromEnv()) return;
    expect(loadErrors).toEqual([]);
    expect(cases).toHaveLength(14);

    const flatIds = new Set(loadCasesReport(CASES_DIR).cases.map((c) => c.id));
    const paIds = new Set(loadCasesReport(PERSONAL_AGENT_CASES_DIR, undefined, { recursive: true }).cases.map((c) => c.id));
    for (const c of cases) {
      expect(flatIds.has(c.id)).toBe(false);
      expect(paIds.has(c.id)).toBe(false);
    }
  });

  for (const c of cases) {
    it(`${c.id} — incident fails & reference passes through today's harness`, async () => {
      const report = await runReplaySuite([c], { judgeBinding });
      const failures = report.cases[0].trials
        .filter((t) => !t.matchesExpectation)
        .map((t) => {
          const failedChecks = t.grade.checks
            .filter((ch) => !ch.pass && !ch.advisory)
            .map((ch) => `${ch.id}: ${ch.detail}`)
            .join('; ');
          return `recording "${t.outcome.recordingId}" expected=${t.expected} got=${t.grade.status}${failedChecks ? ` (${failedChecks})` : ''}`;
        });
      expect(failures).toEqual([]);
    });
  }
});
