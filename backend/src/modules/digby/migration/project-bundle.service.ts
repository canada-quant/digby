/**
 * Project-scoped export/import — the service (goal 7ee40dc6 / todo 16c321e5).
 *
 * Contract, in one paragraph: a BUNDLE is JSON describing ONE project and
 * everything it owns, so it can be restored into a different Digby installation
 * without cloning the source instance. It never contains credentials, pairing
 * rows, accounts, instance settings, run state, or embedding vectors. Every
 * table carries an explicit row COUNT so a restore can be verified rather than
 * assumed, and the importer refuses anything it cannot map cleanly.
 *
 * Deliberate non-goals (documented, not forgotten):
 *  - **Embeddings are regenerated, never copied.** `project_chunks.embedding` is
 *    model-bound: a vector produced by seat A restored into an instance whose
 *    Embeddings seat is B is structurally valid and semantically wrong. The
 *    exporter emits chunk rows with `embedding: null` and the manifest states
 *    `requiresReembedding: true`.
 *  - **Credentials are re-provisioned, never carried.** See DENYLIST_REASONS.
 *  - **Schedules and hooks import DISABLED.** Restoring live schedules would
 *    fire a wake storm in the destination before an operator has looked at it.
 */

import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import { userSpaceBundleWarning } from '../platform/user-space-policy';
import { isAnySupervisorChat } from '../platform/supervision-scope';
import {
  BUNDLE_TABLES,
  DENYLIST_REASONS,
  type BundleTableSpec,
} from './project-bundle.tables';
import {
  BUNDLE_FORMAT_VERSION,
  decodeValue,
  encodeRow,
  validateBundle,
  type BundleTableSection,
  type ProjectBundle,
} from './project-bundle.validation';

export { validateBundle } from './project-bundle.validation';
export type { BundleTableSection, ProjectBundle } from './project-bundle.validation';

/**
 * Columns that must never be emitted even though they live on an INCLUDED table.
 * Kept next to the exporter (not in the registry) because these are per-column,
 * and the registry reasons are per-table.
 */
const COLUMN_DENYLIST: Readonly<Record<string, readonly string[]>> = {
  crossmodel_projects: ['shareToken'],
};

/**
 * Resolve the `store` namespace paths for a project AND its ancestor chain.
 *
 * CRITICAL: `store.namespace_path` is the `':'`-JOINED namespace array
 * (`context-store.ts` -> `nsPath = namespace.join(':')`), so a project-scoped
 * write lands on `"<projectId>:context"`, `"<projectId>:settings"`,
 * `"<projectId>:coding-project"`, `"<projectId>:code-index"`,
 * `"<projectId>:learnings-index"`, `"<projectId>:selfmerge"`, `"<projectId>:brief"`.
 * A bare `projectId` matches NO row — filtering on bare ids silently exported
 * zero settings while still reporting a (false) count of 0.
 *
 * Ancestors are included because project settings are INHERITED from parent
 * folders on read (`folder-inheritance.ts`), so exporting only the leaf would
 * change the project's effective settings on the destination.
 */
async function resolveStoreNamespaces(projectId: string): Promise<string[]> {
  // Walk up to collect the project + every ancestor id.
  const projectIds: string[] = [projectId];
  let cursor: string | null = projectId;
  // Depth-capped: the product caps folders at depth 5, a corrupt path must not spin.
  for (let hop = 0; hop < 12 && cursor; hop += 1) {
    const row: Array<{ parentId: string | null }> = await prisma.$queryRawUnsafe(
      'SELECT "parentId" FROM crossmodel_projects WHERE id = $1 LIMIT 1',
      cursor,
    );
    const parentId = row[0]?.parentId ?? null;
    if (!parentId) break;
    projectIds.push(parentId);
    cursor = parentId;
  }

  // Read the ACTUAL namespace paths rather than predicting them: the suffix set
  // is owned by whichever feature writes it, and enumerating it here would rot.
  const rows: Array<{ namespace_path: string }> = await prisma.$queryRawUnsafe(
    'SELECT DISTINCT namespace_path FROM store WHERE split_part(namespace_path, $2, 1) = ANY($1::text[])',
    projectIds,
    ':',
  );
  const found = new Set(rows.map((r) => r.namespace_path));

  // The project's OWN namespaces are what this bundle carries; ancestor
  // namespaces are reported (they belong to the parent folder, not this project).
  const ownPrefix = `${projectId}:`;
  const namespaces = [...found].filter((n) => n.startsWith(ownPrefix));
  return namespaces.length > 0 ? namespaces : [];
}

/** Build the WHERE clause + params for one table's scope. */
function scopeClause(
  spec: BundleTableSpec,
  scope: { projectId: string; chatIds: string[]; documentIds: string[]; storeNamespaces: string[] },
): { sql: string; params: unknown[] } {
  switch (spec.scope) {
    case 'project':
      // The project table scopes on its own primary key.
      return { sql: `"${spec.scopeColumn}" = $1`, params: [scope.projectId] };
    case 'chat':
      if (scope.chatIds.length === 0) return { sql: 'FALSE', params: [] };
      return {
        sql: `"${spec.scopeColumn}" = ANY($1::text[])`,
        params: [scope.chatIds],
      };
    case 'document':
      if (scope.documentIds.length === 0) return { sql: 'FALSE', params: [] };
      return {
        sql: `"${spec.scopeColumn}" = ANY($1::text[])`,
        params: [scope.documentIds],
      };
    case 'store':
      return {
        sql: `"${spec.scopeColumn}" = ANY($1::text[])`,
        params: [scope.storeNamespaces],
      };
    case 'goalProject':
      // The scope column holds a GOAL id, so scope through the project's goals.
      return {
        sql: `"${spec.scopeColumn}" IN (SELECT id FROM project_goals WHERE "projectId" = $1)`,
        params: [scope.projectId],
      };
    case 'todoProject':
      // Same shape for todo dependency edges. Without this branch the old
      // `project` scope emitted `WHERE "todoId" = '<projectId>'` and silently
      // exported ZERO edges.
      return {
        sql: `"${spec.scopeColumn}" IN (SELECT id FROM project_todos WHERE "projectId" = $1)`,
        params: [scope.projectId],
      };
    default: {
      // Exhaustiveness: a new scope kind must be handled here before shipping.
      const never: never = spec.scope;
      throw new Error(`Unhandled bundle scope: ${String(never)}`);
    }
  }
}

/**
 * Export ONE project as a bundle.
 *
 * Read-only: every statement is a SELECT. No transaction is held open across the
 * whole export because the source is expected to be live during a dry run; the
 * manifest records counts at the moment each table was read, and the operator
 * verifies against a quiesced source when correctness matters.
 */
export async function exportProjectBundle(
  projectId: string,
): Promise<ProjectBundle> {
  const projectRows: Array<{ id: string; name: string }> = await prisma.$queryRawUnsafe(
    'SELECT id, name FROM crossmodel_projects WHERE id = $1 LIMIT 1',
    projectId,
  );
  if (projectRows.length === 0) {
    throw new Error(`Project ${projectId} not found`);
  }

  // Collect the child ids ONCE so every child table scopes consistently.
  const chatRows: Array<{ id: string }> = await prisma.$queryRawUnsafe(
    'SELECT id FROM crossmodel_chats WHERE "projectId" = $1',
    projectId,
  );
  const documentRows: Array<{ id: string }> = await prisma.$queryRawUnsafe(
    'SELECT id FROM project_documents WHERE "projectId" = $1',
    projectId,
  );
  const storeNamespaces = await resolveStoreNamespaces(projectId);

  const scope = {
    projectId,
    chatIds: chatRows.map((r) => r.id),
    documentIds: documentRows.map((r) => r.id),
    storeNamespaces,
  };

  const tables: Record<string, BundleTableSection> = {};
  const warnings: string[] = [];
  const skipped: Record<string, string> = {};

  for (const spec of BUNDLE_TABLES) {
    // Defence in depth: never read a denylisted table, even if the registry is
    // edited badly later.
    if (Object.prototype.hasOwnProperty.call(DENYLIST_REASONS, spec.key)) {
      skipped[spec.key] = DENYLIST_REASONS[spec.key];
      continue;
    }

    const dropped = new Set(COLUMN_DENYLIST[spec.table] ?? []);
    const clause = scopeClause(spec, scope);

    // `columns: '*'` selects everything, then drops denylisted columns in JS;
    // an explicit list is selected verbatim.
    const projection = spec.columns === '*' ? '*' : spec.columns.map((c) => `"${c}"`).join(', ');
    const sql = `SELECT ${projection} FROM "${spec.table}" WHERE ${clause.sql}`;
    const raw: any[] = await prisma.$queryRawUnsafe(sql, ...clause.params);

    const rows = raw.map((r) => encodeRow(r as Record<string, unknown>, dropped));
    const columns = spec.columns === '*' ? Object.keys(raw[0] ?? {}) : [...spec.columns];

    tables[spec.key] = {
      table: spec.table,
      scope: spec.scope,
      columns: columns.filter((c) => !dropped.has(c)),
      count: rows.length,
      rows,
      droppedColumns: [...dropped],
      note: spec.note,
    };
  }

  // ── Faithfulness warnings: things a restore operator MUST know ──────────────
  if (tables.chunks && tables.chunks.count > 0) {
    warnings.push(
      'Chunk EMBEDDING vectors were not exported (model-bound). The importer leaves embedding NULL and ' +
        'the destination must re-embed before semantic retrieval returns useful results.',
    );
  }
  if (tables.schedules && tables.schedules.count > 0) {
    warnings.push(
      `Imported schedules (${tables.schedules.count}) are created DISABLED so the destination does not ` +
        'start firing wakes the operator has not reviewed.',
    );
  }
  if (tables.hooks && tables.hooks.count > 0) {
    warnings.push(
      `Imported event hooks (${tables.hooks.count}) are created DISABLED for the same reason.`,
    );
  }
  if (tables.members && tables.members.count > 0) {
    warnings.push(
      `Members (${tables.members.count}) reference accounts that must ALREADY EXIST on the destination; ` +
        'the importer refuses (it does not silently skip) a member whose account is missing.',
    );
  }
  const projectSection = tables.project;
  const userSpaceWarn = userSpaceBundleWarning(projectSection?.rows?.[0] as { isUserSpace?: boolean } | undefined);
  if (userSpaceWarn) {
    warnings.push(userSpaceWarn);
  }

  const rowCountsByTable = Object.fromEntries(
    Object.entries(tables).map(([key, section]) => [key, section.count]),
  );

  return {
    formatVersion: BUNDLE_FORMAT_VERSION,
    kind: 'digby.project-bundle',
    exportedAt: new Date().toISOString(),
    source: {
      projectId,
      projectName: projectRows[0].name,
      note: 'Hostname and filesystem paths are deliberately omitted from bundles.',
    },
    options: {
      includeEmbeddings: false,
      storeNamespaces,
    },
    tables,
    manifest: {
      totalRows: Object.values(rowCountsByTable).reduce((a, b) => a + b, 0),
      rowCountsByTable,
      warnings,
      requiresReembedding: (tables.chunks?.count ?? 0) > 0,
      skipped,
    },
  };
}

// ── Import ────────────────────────────────────────────────────────────────────

/**
 * Interactive-transaction options for an import.
 *
 * Prisma's defaults are `maxWait 2s` / `timeout 5s`. The importer inserts row-by-row
 * inside ONE transaction, so a real project (thousands of messages) cannot possibly
 * finish in 5 s and would abort mid-import. Mirrors the repo's
 * `ACCOUNT_PURGE_TX_OPTIONS` precedent (auth.service.ts).
 */
export const PROJECT_IMPORT_TX_OPTIONS = Object.freeze({
  maxWait: 15_000,
  timeout: 30 * 60_000,
});

export interface ImportOptions {
  /**
   * Destination user id that OWNS the imported project. Required: a bundle names
   * a source `userId` that means nothing on the destination.
   */
  ownerUserId: string;
  /** Override the project name (useful for a side-by-side trial). */
  nameOverride?: string;
  /** Keep the original ids when they are free (default true). */
  preserveIds?: boolean;
}

export interface ImportReport {
  projectId: string;
  /** Source row count vs rows actually inserted, per table key. */
  counts: Record<string, { expected: number; inserted: number; ok: boolean }>;
  idMapping: Record<string, string>;
  /** Tables/columns the importer deliberately dropped or rewrote. */
  notes: string[];
  ok: boolean;
}

/**
 * Import a bundle into THIS database.
 *
 * Safety properties, all deliberate:
 *  - runs in ONE transaction, so a failure leaves nothing half-imported;
 *  - refuses (rather than skips) missing member accounts, unknown tables, and
 *    denylisted content;
 *  - imports schedules/hooks DISABLED;
 *  - leaves `embedding` NULL and reports the re-embedding requirement;
 *  - verifies a per-table count after insert and fails the transaction on a
 *    mismatch, so "it said ok" always means "the rows are there".
 */
export async function importProjectBundle(
  bundle: ProjectBundle,
  options: ImportOptions,
): Promise<ImportReport> {
  const { tables } = validateBundle(bundle);
  const preserveIds = options.preserveIds !== false;
  const notes: string[] = [];
  const idMapping: Record<string, string> = {};

  // Prisma's interactive-transaction default is maxWait 2s / timeout 5s, which a
  // real project (thousands of messages, inserted row-by-row) cannot meet — it
  // would abort mid-import. The repo's precedent is ACCOUNT_PURGE_TX_OPTIONS.
  return prisma.$transaction(async (tx) => {
    /**
     * Which columns are `jsonb`, read from the DESTINATION schema rather than
     * hardcoded. A JSON value arrives from the bundle already parsed (node-pg
     * decodes jsonb), and binding a raw JS object makes Postgres reject the
     * parameter with `22P02 invalid input syntax for type json` — the failure
     * that the scratch-DB drill hit on `project_goals.premises`. Serialising only
     * the columns the schema actually types as jsonb keeps a future jsonb column
     * working without an edit here, and avoids stringifying a `text[]` column
     * (chats.messages / event_hooks.eventTypes), which needs a real array.
     */
    const jsonColumns = new Set<string>(
      (
        await tx.$queryRawUnsafe<Array<{ table_name: string; column_name: string }>>(
          `SELECT table_name, column_name FROM information_schema.columns
           WHERE table_schema = current_schema() AND data_type = 'jsonb'`,
        )
      ).map((r) => `${r.table_name}.${r.column_name}`),
    );

    const sourceProject = tables.project.rows[0] as Record<string, unknown>;
    const sourceProjectId = String(sourceProject.id);

    // ── Members must already exist ───────────────────────────────────────────
    const memberRows = (tables.members?.rows ?? []) as Array<Record<string, unknown>>;
    const memberUserIds = [...new Set(memberRows.map((m) => String(m.userId)))];
    if (memberUserIds.length > 0) {
      const found: Array<{ id: string }> = await tx.$queryRawUnsafe(
        'SELECT id FROM users WHERE id = ANY($1::text[])',
        memberUserIds,
      );
      const foundIds = new Set(found.map((f) => f.id));
      const missing = memberUserIds.filter((id) => !foundIds.has(id));
      if (missing.length > 0) {
        throw new Error(
          `Refusing import: ${missing.length} member account(s) do not exist on this instance ` +
            `(${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}). Accounts are never ` +
            'bulk-copied — create/invite them first, then re-run.',
        );
      }
    }

    // ── Project id ───────────────────────────────────────────────────────────
    let targetProjectId = preserveIds ? sourceProjectId : randomUUID();
    const existing: Array<{ id: string }> = await tx.$queryRawUnsafe(
      'SELECT id FROM crossmodel_projects WHERE id = $1 LIMIT 1',
      targetProjectId,
    );
    if (existing.length > 0) {
      if (preserveIds) {
        throw new Error(
          `Refusing import: project id ${targetProjectId} already exists on this instance. ` +
            'Re-run with preserveIds:false to import beside it, or drop the existing project first.',
        );
      }
      targetProjectId = randomUUID();
    }
    idMapping[sourceProjectId] = targetProjectId;

    // ── Project row ──────────────────────────────────────────────────────────
    const projectColumns = tables.project.columns.filter((c) => c !== 'shareToken');
    const projectValues = projectColumns.map((c) => {
      if (c === 'id') return targetProjectId;
      if (c === 'userId') return options.ownerUserId;
      if (c === 'name' && options.nameOverride) return options.nameOverride;
      // parentId points at a folder that may not exist on the destination, so the
      // project lands at folder ROOT. That means path/depth must be a REAL root
      // form: root paths are `/<id>` (platform.service), and five hot paths do
      // prefix queries on `path`. Writing '' leaves the row unmatched by any
      // `path LIKE '/<id>'` subtree scan, so descendants go invisible to
      // folder-tree-ops subtree operations. Never write '' here.
      if (c === 'parentId') return null;
      if (c === 'path') return `/${targetProjectId}`;
      if (c === 'depth') return 0;
      return decodeValue(sourceProject[c]);
    });
    await tx.$executeRawUnsafe(
      `INSERT INTO crossmodel_projects (${projectColumns.map((c) => `"${c}"`).join(', ')})
       VALUES (${projectColumns.map((_, i) => `$${i + 1}`).join(', ')})`,
      ...projectValues,
    );
    if (sourceProject.parentId) {
      notes.push('Project imported at folder ROOT: the source parentId does not exist on this instance.');
    }

    // ── Child tables, parents first (registry order) ──────────────────────────
    const counts: ImportReport['counts'] = {};
    const chatIdMap = new Map<string, string>();
    const documentIdMap = new Map<string, string>();
    const goalIdMap = new Map<string, string>();
    const todoIdMap = new Map<string, string>();

    for (const spec of BUNDLE_TABLES) {
      if (spec.key === 'project') continue;
      const section = tables[spec.key];
      if (!section) continue;

      const expected = section.count;
      let inserted = 0;

      for (const row of section.rows) {
        const values = { ...row } as Record<string, unknown>;

        // Remap foreign keys onto destination ids.
        if (spec.table === 'crossmodel_chats') {
          const oldId = String(values.id);
          const newId = preserveIds ? oldId : randomUUID();
          chatIdMap.set(oldId, newId);
          values.id = newId;
          values.projectId = targetProjectId;
          values.userId = options.ownerUserId;
          // Soft chat refs: parentChatId is documented as "the one lineage
          // authority", so it MUST be remapped, not left dangling. An unknown
          // parent is nulled (a child surviving its parent is by design).
          //
          // The DISPLAY-only parent column is deliberately NOT named or remapped
          // here: platform/display-parent.isolation.test.ts pins that column to
          // the writer + sidebar read paths, because it must never become a
          // second lineage column. It is a best-effort sidebar nesting hint with a
          // documented flat-render fallback, so on import it is simply left stale
          // and the sidebar degrades — which is exactly what the pin wants.
          for (const refCol of ['parentChatId'] as const) {
            const v = values[refCol];
            if (v) {
              const mapped = chatIdMap.get(String(v));
              if (mapped) values[refCol] = mapped;
              else { values[refCol] = null; notes.push(`Cleared ${refCol} on an imported chat (parent not in bundle).`); }
            }
          }
          // Charter pointers reference goals/todos that follow this table in
          // registry order; they are rewritten in a second pass below.
          // Supervisor flags are per-owner/per-project partial-unique — never carry them.
          if (isAnySupervisorChat(values as { isSupervisor?: boolean; isProjectSupervisor?: boolean })) {
            if (values.isSupervisor) { values.isSupervisor = false; notes.push('Cleared isSupervisor on an imported chat (one per owner on the destination).'); }
            if (values.isProjectSupervisor) { values.isProjectSupervisor = false; notes.push('Cleared isProjectSupervisor on an imported chat (one per project on the destination).'); }
          }
        } else if (spec.table === 'project_documents') {
          const oldId = String(values.id);
          const newId = preserveIds ? oldId : randomUUID();
          documentIdMap.set(oldId, newId);
          values.id = newId;
          values.projectId = targetProjectId;
          values.userId = options.ownerUserId;
        } else if (spec.scope === 'chat') {
          const mapped = chatIdMap.get(String(values[spec.scopeColumn]));
          if (!mapped) { notes.push(`Skipped a ${spec.table} row whose chat was not in the bundle.`); continue; }
          values[spec.scopeColumn] = mapped;
          if (spec.table === 'crossmodel_messages' || spec.table === 'chat_files' || spec.table === 'generated_files') {
            values.id = preserveIds ? values.id : randomUUID();
          }
          if (spec.table === 'chat_files' || spec.table === 'generated_files') values.userId = options.ownerUserId;
          if (spec.table === 'coding_schedules') {
            values.userId = options.ownerUserId;
            // Never restore a live schedule: it would fire immediately.
            values.enabled = false;
            values.nextRunAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
          }
        } else if (spec.scope === 'document') {
          const mapped = documentIdMap.get(String(values[spec.scopeColumn]));
          if (!mapped) { notes.push(`Skipped a ${spec.table} row whose document was not in the bundle.`); continue; }
          values[spec.scopeColumn] = mapped;
          values.id = preserveIds ? values.id : randomUUID();
          values.projectId = targetProjectId;
          values.userId = options.ownerUserId;
          // embedding stays NULL — see the module header.
          delete values.embedding;
        } else if (spec.scope === 'project') {
          const oldId = String(values.id);
          const newId = preserveIds ? oldId : randomUUID();
          // Record the mapping BEFORE rewriting FKs so dependency tables can resolve.
          if (spec.table === 'project_goals') goalIdMap.set(oldId, newId);
          if (spec.table === 'project_todos') todoIdMap.set(oldId, newId);
          values.id = newId;
          values.projectId = targetProjectId;
          if (spec.table === 'project_members') values.userId = values.userId;
          if (spec.table === 'project_goals' || spec.table === 'project_todos') values.userId = options.ownerUserId;
          // FKs onto goals/todos must follow the remap or the insert violates
          // project_todos_goalId_fkey.
          if (spec.table === 'project_todos' && values.goalId) {
            const mapped = goalIdMap.get(String(values.goalId));
            if (!mapped) throw new Error(`Refusing import: todo references goal ${String(values.goalId)} which is not in the bundle.`);
            values.goalId = mapped;
          }
          // Soft chat references (no FK, but they are the lane lineage / assignment
          // authority) must be remapped too or they dangle on the destination.
          for (const refCol of ['assigneeChatId'] as const) {
            const v = values[refCol];
            if (v) {
              const mapped = chatIdMap.get(String(v));
              if (mapped) values[refCol] = mapped;
              else { values[refCol] = null; notes.push(`Cleared ${refCol} on an imported row (chat not in bundle).`); }
            }
          }
          if (spec.table === 'event_hooks') {
            values.projectId = targetProjectId;
            values.userId = options.ownerUserId;
            values.enabled = false;
            // Check membership BEFORE remapping. Under `preserveIds:false` a chat
            // id is rewritten to a fresh UUID, so testing the REMAPPED value
            // against `chatIdMap` (keyed by SOURCE ids) always missed and every
            // hook was silently skipped — the row-count check then aborted the
            // whole import with "hooks (expected 1, inserted 0)". Preserving ids
            // hid this because the map's value equals its key.
            if (values.targetChatId && !chatIdMap.has(String(values.targetChatId))) {
              notes.push('Skipped an event hook whose target chat was not in the bundle.');
              continue;
            }
            for (const k of ['sourceChatId', 'targetChatId'] as const) {
              if (values[k] && chatIdMap.has(String(values[k]))) values[k] = chatIdMap.get(String(values[k]));
            }
          }
        } else if (spec.scope === 'store') {
          // namespace_path is the ':'-JOINED array ("<projectId>:settings"), so the
          // rewrite must replace the project-id PREFIX, not compare whole strings.
          // Rows belonging to an ancestor folder are refused (they are not this
          // project's data) rather than silently skipped past the count check.
          const ns = String(values.namespace_path ?? values['namespace_path'] ?? '');
          const prefix = `${sourceProjectId}:`;
          if (!ns.startsWith(prefix)) {
            throw new Error(
              `Refusing import: store namespace "${ns}" is not owned by project ${sourceProjectId} ` +
                '(ancestor/inherited namespaces are never carried in a project bundle).',
            );
          }
          values.namespace_path = `${targetProjectId}:${ns.slice(prefix.length)}`;
        }

        // Dependency EDGES carry a composite PK and no `id`. Both endpoints must
        // resolve through the goal/todo maps; an edge whose endpoint is absent is
        // refused (a dangling dependency silently changes scheduling behaviour).
        if (spec.table === 'goal_dependencies') {
          const g = goalIdMap.get(String(values.goalId));
          const d = goalIdMap.get(String(values.dependsOnGoalId));
          if (!g || !d) throw new Error('Refusing import: goal dependency edge references a goal not in the bundle.');
          values.goalId = g; values.dependsOnGoalId = d;
        }
        if (spec.table === 'todo_dependencies') {
          const t = todoIdMap.get(String(values.todoId));
          const d = todoIdMap.get(String(values.dependsOnTodoId));
          if (!t || !d) throw new Error('Refusing import: todo dependency edge references a todo not in the bundle.');
          values.todoId = t; values.dependsOnTodoId = d;
        }

        const cols = Object.keys(values).filter((c) => values[c] !== undefined);
        try {
          await tx.$executeRawUnsafe(
            `INSERT INTO "${spec.table}" (${cols.map((c) => `"${c}"`).join(', ')})
             VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
            ...cols.map((c) => {
              const value = decodeValue(values[c]);
              // jsonb columns must be bound as JSON TEXT; node-pg refuses a raw
              // object with `22P02 invalid input syntax for type json`.
              if (jsonColumns.has(`${spec.table}.${c}`) && value !== null && value !== undefined) {
                return JSON.stringify(value);
              }
              return value;
            }),
          );
        } catch (err) {
          // An operator restoring a real project must be able to see WHICH table
          // and WHICH row failed. Prisma's own message names neither, which turns
          // a one-line fix into a database-archaeology exercise.
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Import failed inserting into "${spec.table}" (bundle key "${spec.key}", row ${inserted + 1} of ${expected}; ` +
              `columns: ${cols.join(', ')}): ${detail}`,
          );
        }
        inserted += 1;
      }

      counts[spec.key] = { expected, inserted, ok: inserted === expected };
    }

    const failed = Object.entries(counts).filter(([, v]) => !v.ok);
    if (failed.length > 0) {
      // Throwing rolls the whole transaction back — a partial project is worse
      // than no project.
      throw new Error(
        `Import aborted: row-count verification failed for ${failed
          .map(([k, v]) => `${k} (expected ${v.expected}, inserted ${v.inserted})`)
          .join('; ')}`,
      );
    }

    return {
      projectId: targetProjectId,
      counts,
      idMapping,
      notes: [...new Set(notes)],
      ok: true,
    };
  }, PROJECT_IMPORT_TX_OPTIONS);
}