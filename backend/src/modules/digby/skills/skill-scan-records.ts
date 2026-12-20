/**
 * ENG-20 — scan RECORDS: the skill_scans rows, their API shape, and the error a
 * blocked save throws.
 *
 * One row per registry version (written with the version, kept for its life),
 * and the latest per user skill / suggestion (replaced on each save). A row
 * holds the verdict, the findings (rule ids, line refs, masked excerpts —
 * never a secret's value), the scanner version, a hash of what was scanned and
 * — for an admin publish or import over warnings — who overrode them and why.
 */

import type { Response } from 'express';
import { AppError } from '../../../middleware/app-error';
import type { ScanFinding, ScanResult, ScanVerdict } from './skill-scan';

export interface ScanSummaryDto {
  verdict: ScanVerdict;
  counts: { block: number; warn: number };
  findings: ScanFinding[];
  truncated: boolean;
  scannerVersion: string;
  scannedAt: string | null;
  override: { byId: string | null; reason: string; at: string | null } | null;
}

/** The columns a scan read selects. */
export const SCAN_SELECT = {
  verdict: true, findings: true, scannerVersion: true, createdAt: true,
  overriddenById: true, overrideReason: true, overriddenAt: true,
} as const;

export type ScanRow = {
  verdict: string;
  findings: unknown;
  scannerVersion: string;
  createdAt: Date;
  overriddenById?: string | null;
  overrideReason?: string | null;
  overriddenAt?: Date | null;
};

const asFindings = (v: unknown): ScanFinding[] => (Array.isArray(v) ? (v as ScanFinding[]).filter((f) => f && typeof f === 'object') : []);
const asVerdict = (v: string): ScanVerdict => (v === 'block' || v === 'warn' ? v : 'clean');

/** A stored row → the API shape. Pure. */
export function scanRowDto(row: ScanRow | null | undefined): ScanSummaryDto | null {
  if (!row) return null;
  const findings = asFindings(row.findings);
  const block = findings.filter((f) => f.severity === 'block').length;
  return {
    verdict: asVerdict(row.verdict),
    counts: { block, warn: findings.length - block },
    findings,
    truncated: false,
    scannerVersion: row.scannerVersion,
    scannedAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : null,
    override: row.overrideReason
      ? { byId: row.overriddenById ?? null, reason: row.overrideReason, at: row.overriddenAt instanceof Date ? row.overriddenAt.toISOString() : null }
      : null,
  };
}

/** A fresh scan → the API shape (not yet stored). Pure. */
export function scanResultDto(result: ScanResult, override?: { byId: string | null; reason: string } | null): ScanSummaryDto {
  return {
    verdict: result.verdict,
    counts: result.counts,
    findings: result.findings,
    truncated: result.truncated,
    scannerVersion: result.scannerVersion,
    scannedAt: new Date().toISOString(),
    override: override ? { byId: override.byId, reason: override.reason, at: new Date().toISOString() } : null,
  };
}

/** The data of a skill_scans row for a fresh scan (subject columns added by the caller). Pure. */
export function scanRowData(result: ScanResult, override?: { byId: string | null; reason: string } | null) {
  return {
    verdict: result.verdict,
    findings: result.findings as unknown as object,
    scannerVersion: result.scannerVersion,
    contentSha256: result.contentSha256,
    overriddenById: override?.byId ?? null,
    overrideReason: override?.reason ?? null,
    overriddenAt: override ? new Date() : null,
  };
}

/**
 * A save / publish / import the scan refused: 422 with the findings. `needsOverride`
 * marks a warning-only scan an admin may override (never a block).
 */
export class SkillScanError extends AppError {
  constructor(public scan: ScanSummaryDto, message: string, public needsOverride = false) {
    super(422, message);
    Object.setPrototypeOf(this, SkillScanError.prototype);
  }
}

/** The sentence for a blocked scan. Pure. */
export function blockedMessage(result: ScanResult, what = 'This skill'): string {
  const first = result.findings.find((f) => f.severity === 'block');
  const where = first ? ` (${first.field === 'body' ? 'instructions' : first.field}, line ${first.line})` : '';
  return `${what} was not saved: the scan found ${result.counts.block === 1 ? 'a problem that blocks it' : `${result.counts.block} problems that block it`}${where}. ${first?.message ?? ''}`.trim();
}

/** Send a SkillScanError as 422 { error, code, scan, needsOverride }; false when `err` is something else. */
export function sendScanError(res: Response, err: unknown): boolean {
  if (!(err instanceof SkillScanError)) return false;
  res.status(422).json({
    success: false,
    error: err.message,
    code: err.needsOverride ? 'SKILL_SCAN_NEEDS_OVERRIDE' : 'SKILL_SCAN_BLOCKED',
    needsOverride: err.needsOverride,
    scan: err.scan,
  });
  return true;
}
