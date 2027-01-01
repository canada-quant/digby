/**
 * True perpetual schedules — post-deploy BACKFILL (owner directive 2026-12-31, P0).
 *
 * Clears ChatSchedule.maxRuns (500 → NULL) ONLY on qualifying legacy perpetual
 * recurring rows: kind='recurring', maxRuns=500, and renewing at exhaustion
 * (renewOnExhaustion true, or derived TRUE for machine/system-authored rows —
 * promptSetBy 'machine'/'system'). Explicit finite caps (50 / 84 / 90 / 180 …),
 * a 500 that STOPS (renewOnExhaustion false, or a user-authored row whose
 * derived renewal is false), one-shot rows and already-NULL rows are NEVER
 * touched (schedule-perpetual.ts is the single predicate; the Web + mobile UI
 * hide the "/500" suffix on the SAME qualifying rows).
 *
 * Idempotent: after --apply, a re-run finds 0 qualifying rows (maxRuns is no
 * longer 500). Auditable: prints before counts per bucket, the qualifying ids,
 * the guarded update count, and after counts — also available as JSON with
 * --json for a receipt.
 *
 * Default is DRY-RUN. Execute with:
 *   npx tsx src/scripts/backfill-perpetual-schedules.ts --apply
 * or compiled:
 *   node dist/scripts/backfill-perpetual-schedules.js --apply
 *
 * Production execution belongs to the dependent post-deploy todo — never to
 * the merge/deploy lane.
 */

import prisma from '../config/database';
import {
  LEGACY_DEFAULT_MAX_RUNS,
  LEGACY_PERPETUAL_WHERE,
  isLegacyDefaultCapRow,
  renewsAtExhaustion,
} from '../modules/digby/coding/schedule-perpetual';

const APPLY = process.argv.includes('--apply');
const JSON_OUT = process.argv.includes('--json');

export interface PerpetualBackfillReport {
  dryRun: boolean;
  before: {
    recurringRows: number;
    recurringNullMaxRuns: number;
    recurringDefault500: number;
    qualifying: number;
    deliberate500Kept: number;
    explicitFiniteOtherKept: number;
    onceRows: number;
  };
  candidateIds: string[];
  deliberate500KeptIds: string[];
  changed: number;
  after?: {
    qualifying: number;
    recurringNullMaxRuns: number;
    recurringDefault500: number;
  };
  rerunQualifying?: number;
}

type Row = {
  id: string;
  kind: string;
  maxRuns: number | null;
  renewOnExhaustion: boolean | null;
  promptSetBy: string | null;
};

const SELECT = { id: true, kind: true, maxRuns: true, renewOnExhaustion: true, promptSetBy: true } as const;

/** Pure classification of every schedule row for the report — exported so the
 *  test can pin bucket math without Prisma. */
export function classifyRows(rows: Row[]): {
  before: PerpetualBackfillReport['before'];
  candidateIds: string[];
  deliberate500KeptIds: string[];
} {
  let recurringRows = 0;
  let recurringNullMaxRuns = 0;
  let recurringDefault500 = 0;
  let qualifying = 0;
  let deliberate500Kept = 0;
  let explicitFiniteOtherKept = 0;
  let onceRows = 0;
  const candidateIds: string[] = [];
  const deliberate500KeptIds: string[] = [];
  for (const r of rows) {
    if (r.kind === 'once') {
      onceRows += 1;
      continue;
    }
    if (r.kind !== 'recurring') continue;
    recurringRows += 1;
    if (r.maxRuns == null) {
      recurringNullMaxRuns += 1;
      continue;
    }
    if (r.maxRuns === LEGACY_DEFAULT_MAX_RUNS) {
      recurringDefault500 += 1;
      if (isLegacyDefaultCapRow(r)) {
        qualifying += 1;
        candidateIds.push(r.id);
      } else {
        deliberate500Kept += 1;
        deliberate500KeptIds.push(r.id);
      }
      continue;
    }
    explicitFiniteOtherKept += 1;
  }
  return {
    before: {
      recurringRows,
      recurringNullMaxRuns,
      recurringDefault500,
      qualifying,
      deliberate500Kept,
      explicitFiniteOtherKept,
      onceRows,
    },
    candidateIds,
    deliberate500KeptIds,
  };
}

export async function runPerpetualScheduleBackfill(
  apply: boolean,
  db: any = prisma,
): Promise<PerpetualBackfillReport> {
  // One read of every schedule's cap + provenance — the buckets, the candidate
  // ids and the guarded update all derive from this single classification.
  const rows: Row[] = await db.chatSchedule.findMany({ select: SELECT });
  const { before, candidateIds, deliberate500KeptIds } = classifyRows(rows);

  const report: PerpetualBackfillReport = {
    dryRun: !apply,
    before,
    candidateIds,
    deliberate500KeptIds,
    changed: 0,
  };

  if (apply && candidateIds.length > 0) {
    // Guarded by BOTH the id list and the live predicate, so a row whose cap or
    // renewal changed between the read and the write is skipped, never clobbered.
    const res = await db.chatSchedule.updateMany({
      where: { id: { in: candidateIds }, ...LEGACY_PERPETUAL_WHERE },
      data: { maxRuns: null },
    });
    report.changed = typeof res?.count === 'number' ? res.count : 0;

    const afterRows: Row[] = await db.chatSchedule.findMany({ select: SELECT });
    const after = classifyRows(afterRows);
    report.after = {
      qualifying: after.before.qualifying,
      recurringNullMaxRuns: after.before.recurringNullMaxRuns,
      recurringDefault500: after.before.recurringDefault500,
    };
    // Re-run proof: the same predicate now matches nothing.
    report.rerunQualifying = after.before.qualifying;
  }

  return report;
}

function printHuman(report: PerpetualBackfillReport): void {
  const b = report.before;
  console.log(
    `backfill-perpetual-schedules: ${report.dryRun ? 'DRY RUN (pass --apply to execute)' : 'APPLY'}` +
      ` — recurring=${b.recurringRows} alreadyPerpetual(null)=${b.recurringNullMaxRuns}` +
      ` legacyDefault500=${b.recurringDefault500} qualifying=${b.qualifying}` +
      ` deliberate500Kept=${b.deliberate500Kept} explicitFiniteOtherKept=${b.explicitFiniteOtherKept}` +
      ` once=${b.onceRows}`,
  );
  if (report.candidateIds.length) {
    console.log(`  qualifying ids (${report.candidateIds.length}): ${report.candidateIds.join(', ')}`);
  }
  if (report.deliberate500KeptIds.length) {
    console.log(`  deliberate 500 kept (${report.deliberate500KeptIds.length}): ${report.deliberate500KeptIds.join(', ')}`);
  }
  if (!report.dryRun) {
    console.log(`  changed: ${report.changed}`);
    if (report.after) {
      console.log(
        `  after: recurringDefault500=${report.after.recurringDefault500} recurringNull=${report.after.recurringNullMaxRuns}` +
          ` qualifying=${report.after.qualifying} (re-run qualifying=${report.rerunQualifying})`,
      );
    }
  }
}

async function main() {
  const report = await runPerpetualScheduleBackfill(APPLY);
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  await prisma.$disconnect();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
