#!/usr/bin/env npx tsx
/**
 * Portable Self-Host Backup & Restore CLI.
 *
 * Usage (inside backend container or local self-host checkout):
 *   npx tsx src/scripts/backup-restore.ts export --user-id <uuid> --out ./digby-backup.json
 *   npx tsx src/scripts/backup-restore.ts import --user-id <uuid> --in ./digby-backup.json [--dry-run] [--arm-schedules]
 */

import * as fs from 'fs';
import * as path from 'path';
import prisma from '../config/database';
import {
  exportPortableBackup,
  restorePortableBackup,
  validatePortableBackup,
} from '../modules/digby/migration/instance-backup.service';

function parseArgs(argv: string[]): {
  command: 'export' | 'import' | 'verify';
  userId?: string;
  filePath?: string;
  dryRun: boolean;
  armSchedules: boolean;
} {
  const [cmd, ...rest] = argv;
  if (cmd !== 'export' && cmd !== 'import' && cmd !== 'verify') {
    throw new Error('Usage: backup-restore.ts <export|import|verify> --user-id <uuid> --out/--in <file> [--dry-run] [--arm-schedules]');
  }
  let userId: string | undefined;
  let filePath: string | undefined;
  let dryRun = false;
  let armSchedules = false;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--user-id') userId = rest[++i];
    else if (a === '--out' || a === '--in') filePath = rest[++i];
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--arm-schedules') armSchedules = true;
  }
  return { command: cmd, userId, filePath, dryRun, armSchedules };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.filePath) {
    throw new Error('Missing required --out or --in file path.');
  }
  const absPath = path.resolve(args.filePath);

  if (args.command === 'verify') {
    const raw = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    const v = validatePortableBackup(raw);
    if (!v.ok) {
      console.error(`Invalid backup: ${v.error}`);
      process.exit(1);
    }
    console.log(`Valid Digby portable backup v${v.snapshot.version} (${v.snapshot.exportedAt}):`, v.snapshot.counts);
    return;
  }

  if (!args.userId) {
    throw new Error('Missing required --user-id <uuid>.');
  }

  if (args.command === 'export') {
    const snapshot = await exportPortableBackup(args.userId);
    fs.writeFileSync(absPath, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    console.log(`Exported backup to ${absPath} (sha256=${snapshot.checksumSha256.slice(0, 12)}…):`, snapshot.counts);
  } else {
    const raw = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    const result = await restorePortableBackup(args.userId, raw, {
      dryRun: args.dryRun,
      armSchedules: args.armSchedules,
    });
    console.log(args.dryRun ? 'Dry-run restore preview:' : 'Restore complete:', result);
  }
}

main()
  .catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
