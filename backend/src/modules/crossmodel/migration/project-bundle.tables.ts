/**
 * Project-scoped export/import — TABLE REGISTRY (goal 7ee40dc6 / todo 16c321e5).
 *
 * WHY THIS EXISTS
 * ---------------
 * Before this module a project could only leave an installation as part of a
 * WHOLE-DATABASE `pg_dump`. Restoring that into a populated destination is not a
 * migration, it is a production CLONE: it drags in every other project, every
 * user, and the source instance's pairing/credential rows. There was no
 * project-scoped path and no import door at all.
 *
 * The registry below is the ONE place that decides what a bundle may contain.
 * Anything not listed here is never emitted, and {@link DENYLIST_REASONS} names
 * the classes that must never be emitted even if someone adds them by mistake.
 *
 * WHY RAW SQL AND NOT PRISMA MODELS
 * ---------------------------------
 * The export must be exact about *physical* tables (Prisma `@@map` names) so a
 * bundle can be diffed against the database and so `COUNT(*)` verification is
 * meaningful. It also lets `embedding` be excluded at the SQL level instead of
 * hoping a `select` list stays correct as the schema grows.
 */

/** A table that may appear in a bundle. */
export interface BundleTableSpec {
  /** Stable key inside the bundle JSON. */
  key: string;
  /** Physical table name (the Prisma `@@map` value). */
  table: string;
  /**
   * How this table's rows are scoped to the project being exported:
   * - `project`     — `scopeColumn = :projectId`
   * - `chat`        — `scopeColumn IN (chat ids of the project)`
   * - `document`    — `scopeColumn IN (document ids of the project)`
   * - `store`       — the project's `store` namespaces (project id + ancestors)
   * - `goalProject` — `scopeColumn` is a GOAL id; scope via the project's goals
   * - `todoProject` — `scopeColumn` is a TODO id; scope via the project's todos
   *
   * The last two exist because a dependency-edge table's scope column is an
   * endpoint id, NOT a project id. Declaring `project` for them made
   * `scopeClause` emit `WHERE "todoId" = '<projectId>'`, which silently matched
   * ZERO rows — every todo/goal dependency edge disappeared from the bundle
   * while the per-table count still read a happy-looking 0. Found by the
   * scratch-DB restore drill (todoDependencies 0 / goalDependencies 0 against a
   * fixture that seeded one edge of each).
   */
  scope: 'project' | 'chat' | 'document' | 'store' | 'goalProject' | 'todoProject';
  scopeColumn: string;
  /** Columns to select; `*` means every column. */
  columns: '*' | string[];
  /** Human note surfaced in the manifest (why the row set matters). */
  note: string;
}

/**
 * Tables a bundle may contain, in IMPORT ORDER (parents before children) so a
 * restore never violates a foreign key.
 */
export const BUNDLE_TABLES: readonly BundleTableSpec[] = [
  {
    key: 'project',
    table: 'crossmodel_projects',
    scope: 'project',
    scopeColumn: 'id',
    columns: [
      'id', 'userId', 'name', 'description', 'systemPrompt', 'emoji', 'color',
      'isPublic', 'supervised', 'projectSupervisorEnabled', 'autoArchiveIdleDays',
      // isUserSpace is intentionally NOT carried: the destination enforces one
      // user-space project per owner (partial unique index), so importing the
      // flag would collide. The importer reports it instead.
      'repoUrl', 'repoProvider', 'defaultBranch', 'githubLabel',
      // workspaceAt is NOT carried — the worktree lives on the SOURCE disk and
      // the destination must re-provision it (see docs/PROJECT_BUNDLES.md).
      'parentId', 'depth', 'path', 'archivedAt', 'createdAt', 'updatedAt',
    ],
    note: 'The project row + settings columns. shareToken deliberately excluded.',
  },
  {
    key: 'chats',
    table: 'crossmodel_chats',
    scope: 'project',
    scopeColumn: 'projectId',
    columns: '*',
    note: 'Every chat in the project, including supervisor/machine lanes.',
  },
  {
    key: 'messages',
    table: 'crossmodel_messages',
    scope: 'chat',
    scopeColumn: 'chatId',
    columns: '*',
    note: 'Full transcripts. Machine and supervisor turns are ordinary rows.',
  },
  {
    key: 'chatFiles',
    table: 'chat_files',
    scope: 'chat',
    scopeColumn: 'chatId',
    columns: '*',
    note: 'Uploaded attachments — bytes are `data bytea`, encoded to base64.',
  },
  {
    key: 'generatedFiles',
    table: 'generated_files',
    scope: 'chat',
    scopeColumn: 'chatId',
    columns: '*',
    note: 'Assistant-authored downloadable files (chatId is a bare column).',
  },
  {
    key: 'documents',
    table: 'project_documents',
    scope: 'project',
    scopeColumn: 'projectId',
    columns: '*',
    note: 'Knowledge-base documents. Original bytes are NOT retained by the source.',
  },
  {
    key: 'chunks',
    table: 'project_chunks',
    scope: 'document',
    scopeColumn: 'documentId',
    // `embedding` is EXCLUDED at the SQL level: vectors are model-bound, so a
    // copied vector is structurally valid and semantically wrong. The importer
    // leaves it NULL and reports re-embedding as required.
    columns: ['id', 'documentId', 'projectId', 'userId', 'content', 'chunkIndex', 'tokenCount', 'metadata'],
    note: 'Chunk text WITHOUT the embedding vector — re-embed on the target seat.',
  },
  {
    key: 'members',
    table: 'project_members',
    scope: 'project',
    scopeColumn: 'projectId',
    columns: '*',
    note: 'RBAC rows. The importer refuses members whose account is absent.',
  },
  {
    key: 'goals',
    table: 'project_goals',
    scope: 'project',
    scopeColumn: 'projectId',
    columns: '*',
    note: 'Goals (premises JSON rides along; they are plan data, not secrets).',
  },
  {
    key: 'todos',
    table: 'project_todos',
    scope: 'project',
    scopeColumn: 'projectId',
    columns: '*',
    note: 'Todo rows. Dependency EDGES are separate rows in todo_dependencies.',
  },
  {
    key: 'todoDependencies',
    table: 'todo_dependencies',
    scope: 'todoProject',
    scopeColumn: 'todoId',
    columns: ['todoId', 'dependsOnTodoId'],
    note: 'Todo dependency edges (composite PK, no id column to remap).',
  },
  {
    key: 'goalDependencies',
    table: 'goal_dependencies',
    scope: 'goalProject',
    scopeColumn: 'goalId',
    columns: ['goalId', 'dependsOnGoalId'],
    note: 'Goal dependency edges. Both endpoints must be remapped or the FK fails.',
  },
  {
    key: 'schedules',
    table: 'coding_schedules',
    scope: 'chat',
    scopeColumn: 'sessionId',
    columns: '*',
    note: 'Schedules bound to the project chats. Imported DISABLED (see importer).',
  },
  {
    key: 'hooks',
    table: 'event_hooks',
    scope: 'project',
    scopeColumn: 'projectId',
    columns: '*',
    note: 'Project-scope event hooks. Imported DISABLED to avoid a wake storm.',
  },
  {
    key: 'settings',
    table: 'store',
    scope: 'store',
    scopeColumn: 'namespace_path',
    columns: ['namespace_path', 'key', 'value', 'created_at', 'updated_at', 'expires_at'],
    note: 'Project settings + context live in `store`, not columns (and are INHERITED from ancestors).',
  },
] as const;

/**
 * Tables/classes that must NEVER appear in a bundle, with the reason recorded in
 * the code so a future contributor cannot "helpfully" add one.
 *
 * The importer refuses any bundle containing a key listed here, and the export
 * never reads these tables at all — the check is defence in depth for bundles
 * produced by an older/forked exporter.
 */
export const DENYLIST_REASONS: Readonly<Record<string, string>> = {
  coding_credentials:
    'Per-instance encrypted secrets. Rows decrypt only under the SOURCE JWT_SECRET; copying them yields undecryptable garbage. Re-provision instead.',
  model_endpoints:
    'apiKeyEnc is encrypted under a JWT_SECRET-derived key; an endpoint row is meaningless without the source key material.',
  connected_instances:
    'Cloud<->Edge pairing registry. Copying it would make the destination believe it is the source instance (and re-publish the same tunnel identity).',
  cloud_link:
    'Edge-side pairing token (AES-256-GCM). Never portable: the destination must pair itself or stay unlinked.',
  owner_question_secrets:
    'Credential payloads delivered to the owner. Instance-scoped secrets.',
  search_provider_configs:
    'Carries encrypted provider keys under the instance key derivation.',
  users:
    'Accounts are INSTANCE-scoped and carry password hashes + role. Migration invites/adds members explicitly; users are never bulk-copied.',
  user_memory:
    'Cross-project personal memory is an OWNER-level artifact, not project data; moving it would leak other projects into this bundle.',
  user_memory_facts:
    'Same as user_memory — owner-scoped, out of scope for a project bundle.',
  system_setting:
    'Instance configuration (seats, kill switches). Describes the INSTANCE, never a project.',
  chat_share_links:
    'Public capability URLs — minting them on a new host would publish the copied content.',
  chat_webhooks:
    'Inbound tokens (sha256 only, but still live authorisation). Re-mint on the destination.',
  agent_runs:
    'In-flight/runtime state. Restoring a `running` row with a dead lease corrupts the destination; runs are history, not portable config.',
  run_tool_receipts: 'Receipt/journal rows reference run leases and are audit history of THIS instance.',
  run_journal_entries: 'Same as run_tool_receipts.',
};

export function isDenylisted(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(DENYLIST_REASONS, key);
}

/** Keys present in a bundle that must not be there. */
export function findDenylistedKeys(bundle: unknown): string[] {
  if (!bundle || typeof bundle !== 'object') return [];
  const tables = (bundle as { tables?: unknown }).tables;
  if (!tables || typeof tables !== 'object') return [];
  return Object.keys(tables as Record<string, unknown>).filter(isDenylisted);
}