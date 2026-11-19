/**
 * Dry-run project bundle MANIFEST — read-only report (goal 7ee40dc6 / todo 16c321e5).
 *
 * Produces the count/manifest report an operator inspects BEFORE exporting
 * anything, so a migration is planned against facts:
 *   - how many rows each table would carry (and which tables are empty),
 *   - whether the project has knowledge-base chunks (⇒ re-embedding on the target),
 *   - which denylisted classes are deliberately NOT carried,
 *   - the store namespaces actually found (proving the settings leg is not 0-by-accident).
 *
 * Read-only by construction: it calls `exportProjectBundle`, whose statements are
 * all SELECTs, and prints a summary. It never writes, never deletes, never imports.
 *
 * USAGE (needs a reachable database — it cannot fabricate counts):
 *   cd backend
 *   npx tsx src/scripts/project-bundle-manifest.ts <projectId> [outDir]
 *
 * Exit codes: 0 = manifest produced · 2 = bad usage · 3 = no database/project.
 * The JSON written to <outDir>/bundle-manifest-<projectId>.json IS the dry-run
 * artefact to attach to a migration record.
 */

import '../config/model-profile-boot'; // FIRST: MODEL_PROFILE must strip vendor keys before any module reads them
import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { exportProjectBundle } from '../modules/crossmodel/migration/project-bundle.service';
import { DENYLIST_REASONS, BUNDLE_TABLES } from '../modules/crossmodel/migration/project-bundle.tables';

interface ManifestLine {
  key: string;
  table: string;
  rows: number;
  status: 'ok' | 'empty' | 'not-carried';
  note: string;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

async function main(): Promise<number> {
  const projectId = process.argv[2];
  if (!projectId) {
    console.error('usage: project-bundle-manifest.ts <projectId> [outDir]');
    return 2;
  }
  const outDir = process.argv[3] || join(process.cwd(), 'tmp');
  mkdirSync(outDir, { recursive: true });

  const bundle = await exportProjectBundle(projectId);

  const lines: ManifestLine[] = BUNDLE_TABLES.map((spec) => {
    const section = bundle.tables[spec.key];
    const rows = section?.count ?? 0;
    return {
      key: spec.key,
      table: spec.table,
      rows,
      status: rows === 0 ? 'empty' : 'ok',
      note: section?.note ?? spec.note,
    };
  });

  console.log(`\nProject bundle manifest — dry run (READ-ONLY, nothing exported)\n`);
  console.log(`project     : ${bundle.source.projectName} (${bundle.source.projectId})`);
  console.log(`generated   : ${bundle.exportedAt}`);
  console.log(`total rows  : ${bundle.manifest.totalRows}\n`);
  console.log(`${pad('TABLE KEY', 18)}${pad('ROWS', 9)}${pad('STATUS', 10)}PHYSICAL TABLE`);
  for (const l of lines) {
    console.log(`${pad(l.key, 18)}${pad(String(l.rows), 9)}${pad(l.status, 10)}${l.table}`);
  }

  console.log(`\nNOT CARRIED (denylisted by design — never portable):`);
  for (const [key, reason] of Object.entries(DENYLIST_REASONS)) {
    console.log(`  ${pad(key, 26)} ${reason}`);
  }

  console.log(`\nStore namespaces found: ${bundle.options.storeNamespaces.length}`);
  for (const ns of bundle.options.storeNamespaces) console.log(`  ${ns}`);

  if (bundle.manifest.warnings.length > 0) {
    console.log(`\nWARNINGS (read before migrating):`);
    for (const w of bundle.manifest.warnings) console.log(`  - ${w}`);
  }

  const outPath = join(outDir, `bundle-manifest-${projectId}.json`);
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        kind: 'digby.project-bundle-manifest',
        generatedAt: bundle.exportedAt,
        project: bundle.source,
        totalRows: bundle.manifest.totalRows,
        tables: lines,
        notCarried: DENYLIST_REASONS,
        storeNamespaces: bundle.options.storeNamespaces,
        requiresReembedding: bundle.manifest.requiresReembedding,
        warnings: bundle.manifest.warnings,
      },
      null,
      2,
    ),
  );
  console.log(`\nManifest written: ${outPath}\n`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    // A missing database is the expected failure here, and it must be loud —
    // a manifest with fabricated counts is worse than no manifest.
    console.error(`\nMANIFEST FAILED: ${err instanceof Error ? err.message : String(err)}`);
    console.error('This tool needs a reachable database and an existing project; it cannot invent counts.');
    process.exit(3);
  });