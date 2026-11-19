/**
 * Project bundle CLI — export / import (goal 7ee40dc6 / todo 16c321e5).
 *
 * The operator-facing door for a reversible project migration. It is deliberately
 * THIN: every decision (what is carried, what is denylisted, how ids are remapped,
 * how counts are verified) lives in the service, so the CLI cannot drift from it.
 *
 * USAGE (needs a reachable database — it never fabricates a result):
 *   cd backend
 *   npx tsx src/scripts/project-bundle.ts export <projectId> <outFile>
 *   npx tsx src/scripts/project-bundle.ts import <bundleFile> --owner-user <userId> [--new-ids] [--name <name>]
 *
 * Exit codes: 0 = success · 2 = bad usage · 3 = export failed · 4 = import refused/failed.
 *
 * The IMPORT leg prints the per-table expected/inserted counts that the service
 * verified inside its transaction — "ok" only ever means "the rows are there".
 */

import '../config/model-profile-boot'; // FIRST: MODEL_PROFILE must strip vendor keys before any module reads them
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import {
  exportProjectBundle,
  importProjectBundle,
  type ImportOptions,
} from '../modules/crossmodel/migration/project-bundle.service';

function usage(): void {
  console.error(
    'usage:\n' +
      '  project-bundle.ts export <projectId> <outFile>\n' +
      '  project-bundle.ts import <bundleFile> --owner-user <userId> [--new-ids] [--name <name>]',
  );
}

function parseImportArgs(argv: string[]): { file: string; options: ImportOptions } | null {
  const file = argv[0];
  if (!file) return null;
  let ownerUserId: string | undefined;
  let preserveIds = true;
  let nameOverride: string | undefined;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--owner-user') ownerUserId = argv[++i];
    else if (arg === '--new-ids') preserveIds = false;
    else if (arg === '--name') nameOverride = argv[++i];
    else return null;
  }
  if (!ownerUserId) return null;
  return { file, options: { ownerUserId, preserveIds, nameOverride } };
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);

  if (command === 'export') {
    const [projectId, outFile] = rest;
    if (!projectId || !outFile) {
      usage();
      return 2;
    }
    const bundle = await exportProjectBundle(projectId);
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, JSON.stringify(bundle, null, 2));
    console.log(
      `exported project "${bundle.source.projectName}" (${bundle.source.projectId}): ` +
        `${bundle.manifest.totalRows} rows across ${Object.keys(bundle.tables).length} tables → ${outFile}`,
    );
    console.log(`requiresReembedding: ${bundle.manifest.requiresReembedding}`);
    for (const [key, count] of Object.entries(bundle.manifest.rowCountsByTable)) {
      console.log(`  ${key.padEnd(18)} ${count}`);
    }
    for (const warning of bundle.manifest.warnings) console.log(`WARN ${warning}`);
    return 0;
  }

  if (command === 'import') {
    const parsed = parseImportArgs(rest);
    if (!parsed) {
      usage();
      return 2;
    }
    const bundle = JSON.parse(readFileSync(parsed.file, 'utf8'));
    const report = await importProjectBundle(bundle, parsed.options);
    console.log(`imported project → ${report.projectId}`);
    console.log(`${'TABLE KEY'.padEnd(18)}${'EXPECTED'.padEnd(11)}${'INSERTED'.padEnd(11)}OK`);
    for (const [key, counts] of Object.entries(report.counts)) {
      console.log(`${key.padEnd(18)}${String(counts.expected).padEnd(11)}${String(counts.inserted).padEnd(11)}${counts.ok}`);
    }
    for (const note of report.notes) console.log(`NOTE ${note}`);
    return report.ok ? 0 : 4;
  }

  usage();
  return 2;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    // A refusal is the importer WORKING (denylist, dangling dependency, missing
    // account). It must be loud and non-zero — never swallowed into a success.
    console.error(`\nBUNDLE ${process.argv[2] ?? ''} FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(process.argv[2] === 'import' ? 4 : 3);
  });